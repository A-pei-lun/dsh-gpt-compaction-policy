import { existsSync, readFileSync, writeFileSync, renameSync } from 'node:fs'
import { isDeepStrictEqual as equal } from 'node:util'
import { NAME, PRESET, ENGINE, backend, compose, inspectHost, routesFor, requireContract, Incompatible } from './policy.js'
import { registerDiagnostics } from './diagnostics.js'

export const inject = ['loader', 'profileContext']
const checkout=existsSync(new URL('./.git',import.meta.url))
const reportFile=new URL(checkout?'./SELF-CHECK.local.md':'./README.md',import.meta.url)
const heading='# GPT 自动压缩策略 · 最近一次自检'
const marker='<!-- dsh-gpt-compaction-policy:overview -->'
const builtins = new Set(['ptc','standard','minimal','chat'])
const clean = s=>String(s).replace(/[^a-zA-Z0-9 _./%：、（）；。，\-→()\u4e00-\u9fff@]/g,' ').slice(0,650)

// Keep the repository README immutable in developer mode. The installed copy
// uses its generated preamble for the native DSH Overview tab.
function publish(data) {
  const text = [heading,'',`**${clean(data.state)}**`, '',
    `- 时间：${new Date().toLocaleString('zh-CN',{hour12:false,timeZone:'Asia/Shanghai'})}（北京时间）`, `- DSH：${clean(data.version)}（仅记录，不参与判断）`,
    `- ${clean(data.detail)}`, `- ${clean(data.action)}`,
    '', '只对已配置的 GPT 模型应用 85% 自动压缩阈值，保留可用消息预算的 16% 作为原始消息。手动压缩、溢出恢复不保留这段原文。',
    '', '启动、启用和模型配置更新时检查压缩引擎、关键源码、策略字段和预设接口。新开会话即可使用当前策略，已启动的 Agent 继续使用原来的设置。',
    '', '如因兼容性停用，请先核对报告中列出的变化，再更新并启用本插件。不要直接接受未经核对的新指纹。此报告是最近一次检查的记录，当前开关以插件列表为准。',''].join('\n')
  let appendix=''
  try {
    const prior=readFileSync(reportFile,'utf8')
    const at=prior.indexOf(marker)
    if (at>=0) appendix='\n'+prior.slice(at)
    else if(!prior.startsWith(heading)) throw new Error('README is user owned')
  }
  catch (e) { if (e.code!=='ENOENT') throw e }
  const temp=new URL(`./.report-${process.pid}-${Date.now()}.tmp`,import.meta.url)
  writeFileSync(temp,text+appendix,{flag:'wx'})
  renameSync(temp,reportFile)
}

// Only touch the declaration fibers. Their registry retains prior revisions for running agents.
// update(..., true) applies a non-persistent candidate. Never edit the Loader's raw entry tree.
export function controller(ctx, write=publish, inspect=inspectHost) {
  const version=ctx.profileContext.runtimeVersion??'unknown'
  const owned=new Map()
  let ended=false, halted=false
  const live=()=>!ended && ctx.fiber.isLive && !ctx.fiber.isDisposed
  function report(state,detail,action) {
    try { write({version,state,detail,action}) } catch { ctx.logger.warn('GPT 压缩自检报告写入失败，请检查本地插件目录权限。') }
    if (live()) ctx.logger[state==='自检通过'?'info':'warn'](`GPT 压缩策略：${state}；${detail}；${action}`)
  }
  async function restore() {
    const failed=[]
    for (const [fiber,rec] of [...owned].reverse()) {
      try {
        // Never undo another plugin's update, or restart a disposed host during shutdown.
        if (!fiber.isDisposed && fiber.rawConfig===rec.applied && fiber.parent?.fiber?.isLive!==false) {
          await fiber.update(rec.base,true)
          if (!fiber.isDisposed && fiber.rawConfig===rec.applied) throw new Error('restore rejected')
        }
        owned.delete(fiber)
      } catch { failed.push(rec.base.id) }
    }
    return failed
  }
  async function check() {
    if (!live() || halted) return
    const {schema,parse,files}=inspect(ctx.profileContext.installAnchor)
    const registry=ctx.get('agentPresets')
    requireContract(typeof ctx.loader.entries==='function' && typeof registry?.compositionInventory==='function' && typeof registry.readDocument==='function','Loader 或 agentPresets 的预设读取接口变化')
    const entries=[...ctx.loader.entries()]
    const source=entries.find(e=>e.options.id==='llm-pi-ai'&&e.options.name==='@deepseek-ai/dsh-llm-pi-ai')
    if (source && (source.disabled || source.fiber?.isReady===false)) throw new Error('adapter not ready')
    const catalog=source?.fiber?.effectiveConfig?.providers
    requireContract(typeof catalog?.get==='function','pi-ai 模型目录接口 providers.get 变化')
    const routes=routesFor(catalog.get())
    const plans=[]
    const inventory=await registry.compositionInventory()
    if (!live()) return
    requireContract(Array.isArray(inventory),'预设清单接口返回值变化')
    for (const e of entries) {
      if (e.options.name!==PRESET || e.disabled) continue
      const f=e.fiber?.ctx?.fiber
      const id=e.options.config?.id
      if (!builtins.has(id) && !e.options.config?.plugins?.some(g=>g.id==='compaction' &&
          g.isolate?.compaction && Array.isArray(g.config) && g.config.some(r=>r.name===ENGINE))) continue
      if (!f || !f.isReady || f.isDisposed || inventory.find(p=>p.id===id)?.broken) throw new Error('preset not ready')
      requireContract(typeof f.update==='function' && typeof f.resolveConfig==='function' && f.rawConfig?.id===id,`预设 ${id} 的配置更新接口变化`)
      const prior=owned.get(f)
      const before=f.rawConfig
      const base=prior?.applied===before ? prior.base : before
      if (prior && prior.applied!==before) owned.delete(f)
      requireContract(backend(base.plugins),`预设 ${id} 缺少原生压缩分组`)
      const candidate=compose(base,routes,schema)
      if (candidate===base && !prior) continue
      const resolved=f.resolveConfig(candidate)
      requireContract(equal(backend(resolved.plugins)?.config,backend(candidate.plugins)?.config),`预设 ${id} 不再接受原生压缩策略`)
      plans.push({id,f,base,before,candidate})
    }
    requireContract(entries.some(e=>e.options.name===PRESET && e.options.config?.id==='ptc'),'内置 ptc 预设接口已移除或改名')
    for (const {id,f,base,before,candidate} of plans) {
      if (!live()) return
      if (!f.isReady || f.isDisposed || f.rawConfig!==before) throw new Error('preset changed concurrently')
      if (equal(before,candidate)) continue
      owned.set(f,{base,applied:candidate})
      await f.update(candidate,true)
      if (candidate===base) owned.delete(f)
      if (f.rawConfig!==candidate) throw new Incompatible(`预设 ${id} 的临时配置未被接受`)
    }
    if (!live()) return
    const after=await registry.compositionInventory()
    const verified=[]
    for (const {id,candidate} of plans) {
      if (!live()) return
      const mounted=after.find(p=>p.id===id)
      if (!mounted || mounted.broken || !mounted.rows.some(r=>r.moduleName===ENGINE && r.enabled===true && r.fiberState===2)) throw new Error('checking mounted preset failed')
      const {content}=await registry.readDocument(id)
      requireContract(equal(backend(parse(content))?.config,backend(candidate.plugins)?.config),`预设 ${id} 的策略回读不一致`)
      verified.push(id)
    }
    if (!live()) return
    report('自检通过',`已核对 ${files.length} 个压缩文件和策略接口；匹配 ${routes.length} 条 GPT 路由。`,
      !routes.length?'没有 GPT 路由，未应用覆盖。':verified.length?`已回读 ${verified.length} 个预设：${verified.join('、')}。`:'当前没有需要覆盖的可用预设。')
  }
  async function run() {
    if (!live() || halted) return
    try { await check() } catch (err) {
      if (!live()) return
      const permanent=err instanceof Incompatible
      halted=permanent
      const failed=await restore()
      if (!live()) return
      const detail=permanent?err.message:`自检未完成（${clean(err.code??err.name)}）。未判定为官方不兼容，请在宿主就绪后重试。`
      const action=failed.length?`需手动复核：${failed.join('、')} 回退失败。`:'未保留本插件的临时覆盖。'
      report(permanent?'兼容性检查未通过，策略已暂停':'本次未应用',detail,action)
      if (!permanent) return
      // Only an identified compatibility change may persistently turn off this bundle.
      // Never wait for our own unload from inside a loader activation/disposal task.
      const manager=ctx.get('pluginManager')
      if (typeof manager?.setBundleEnabled!=='function') {
        report('策略已暂停',detail,action+' 无法调用插件管理器，请手动关闭开关。');return
      }
      return {disable:async()=>{
        if (!live()) return
        let result
        try { result=await manager.setBundleEnabled(NAME,false) } catch { /* report below */ }
        const off=result?.application==='applied' && result.enabled===false
        report(off?'不兼容，已自动停用':'策略已暂停',detail,action+(off?' 已关闭本配置包。':' 请在插件管理器确认开关。'))
      }}
    }
  }
  return {run, async close(){ ended=true; return restore() }}
}

export function apply(ctx) {
  const guard=controller(ctx)
  registerDiagnostics(ctx)
  let queued, busy, closed=false, again=false
  function request() {
    if (closed || queued) return
    if (busy) { again=true; return }
    // Calls which audit presets may await Loader settlement: never await them inside apply.
    queued=setImmediate(async()=>{
      try {
        if (typeof ctx.loader.await==='function') await ctx.loader.await()
        queued=null
        if (closed || busy) return
        busy=guard.run()
        const outcome=await busy
        busy=null
        if (!closed && outcome?.disable) await outcome.disable()
      } catch { if (!closed) ctx.logger.warn('GPT 压缩策略自检任务未完成。') }
      finally { queued=null; busy=null; if (again && !closed) { again=false; request() } }
    })
  }
  ctx.effect(()=>{
    request()
    return async()=>{
      closed=true
      if (queued) clearImmediate(queued)
      // Unload can be part of the same loader operation as the audit. Don't wait on the loader here.
      const failed=await guard.close()
      if (failed.length) ctx.logger.warn(`GPT 压缩策略：未能恢复 ${failed.join('、')}`)
    }
  })
  ctx.on('llm/models-updated',request)
  ctx.on('llm/adapters-updated',request)
}
