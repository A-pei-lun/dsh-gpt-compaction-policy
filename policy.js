import { createHash } from 'node:crypto'
import { createRequire } from 'node:module'
import { readFileSync } from 'node:fs'
import { dirname, join, relative } from 'node:path'
import { isDeepStrictEqual as equal } from 'node:util'

export const NAME = 'dsh-gpt-compaction-policy'
export const PRESET = '@deepseek-ai/dsh-agent-preset'
export const ENGINE = '@deepseek-ai/dsh-compaction-basic'
export const SETTINGS = Object.freeze({ thresholdRatio: 0.85, retainTail: true, retainRatio: 0.16 })

// Reviewed dsh-compaction-basic baseline. Never regenerate it at startup.
const reviewed = {
  'lib/index.js': '76e2a59b017081e42011a4a874a7c51e8e36d479db529fda1869b4edd05b49ae',
  'src/config.ts': '819c4e12cea4ac838951873d8c1840fa4dfd30d8cf1bffad99410add4c1e302e',
  'src/index.ts': '7c2dbc8cb09398135911441a8544a11c8b06f45e9d751f94958cdfa15eb657c4',
  'src/region.ts': '735ef46a1d822827d204b4be61ba61fbc52234d02cd43db95d51a2a4fffa5f4e',
  'src/types.ts': '8077562293aabdd4475473fd973e376cb03c700350485c509669991b62ce6f95',
}
export class Incompatible extends Error {}
export function requireContract(test, message) {
  if (!test) throw new Incompatible(message)
}

export function checkFiles(dir, read = readFileSync) {
  const changed = []
  for (const [file, expected] of Object.entries(reviewed)) {
    try {
      const text = read(join(dir,file),'utf8').replace(/\r\n/g,'\n')
      const hash = createHash('sha256').update(text).digest('hex')
      if (hash !== expected) changed.push(`${file} (${expected.slice(0,10)} → ${hash.slice(0,10)})`)
    } catch (e) {
      if (e.code !== 'ENOENT') throw e
      changed.push(`${file} 缺失`)
    }
  }
  requireContract(!changed.length, `原生压缩模块 ${ENGINE} 发生变化：${changed.join('、')}`)
  return Object.keys(reviewed)
}

export function inspectHost(anchor, read) {
  requireContract(typeof anchor === 'string','找不到 DSH 的安装入口 profileContext.installAnchor')
  const cli = createRequire(anchor)
  try {
    const web = createRequire(cli.resolve('@deepseek-ai/dsh-web-app/package.json'))
    const dir = dirname(web.resolve(`${ENGINE}/package.json`))
    requireContract(relative(dir,web.resolve(ENGINE)).replaceAll('\\','/') === 'lib/index.js','原生压缩引擎的加载入口已变化')
    const files = checkFiles(dir, read)
    const schema = web(ENGINE).BasicCompactionEngine?.Config
    const parse = cli('@deepseek-ai/cordis-plugin-include').parseEntryYaml
    requireContract(typeof schema === 'function' && typeof parse === 'function','压缩配置校验器或预设解析接口已变化')
    const probe = {provider:'local', model:'gpt-probe',...SETTINGS}
    let accepted
    try { accepted = schema({modelPolicies:[probe]})?.modelPolicies?.[0] } catch { /* checked below */ }
    requireContract(Object.entries(probe).every(([k,v])=>accepted?.[k] === v),'压缩引擎不再接受 modelPolicies 或 85% / 16% 字段')
    return {files, parse, schema}
  } catch(e) {
    if (['MODULE_NOT_FOUND','ERR_PACKAGE_PATH_NOT_EXPORTED','ERR_REQUIRE_ESM'].includes(e.code)) {
      throw new Incompatible('DSH Web、压缩模块或 YAML 解析器的包入口已变更：'+e.code)
    }
    throw e
  }
}

// Keep only identifiers, never provider credentials, request contents or session data.
export function routesFor(providers) {
  requireContract(providers && typeof providers==='object' && !Array.isArray(providers),'模型目录 providers 的格式发生变化')
  const found=[]
  for (const [provider, p] of Object.entries(providers)) {
    if (!p) continue
    requireContract(p.models == null || Array.isArray(p.models), '模型目录 models 不再是列表')
    const ids = new Set([...(p.models??[]).map(m=>m?.id),...Object.keys(p.modelOverrides??{})])
    for (const model of ids) {
      if (typeof model==='string' && /^gpt-\d/i.test(model)) found.push({provider,model})
    }
  }
  return found
}

export function backend(plugins) {
  requireContract(Array.isArray(plugins),'预设缺少 plugins 列表')
  const group = plugins.find(r=>r.id==='compaction')
  if (!group) return undefined
  requireContract(group.group && group.isolate?.compaction && Array.isArray(group.config),'压缩分组或隔离方式变化')
  const match=group.config.filter(r=>r.name===ENGINE && r.id==='compaction-basic')
  requireContract(match.length===1,'压缩引擎的预设注册方式变化')
  return match[0]
}

export function compose(base, routes, schema) {
  const item = backend(base.plugins)
  if (!item || item.disabled || item.config?.auto===false || !routes.length) return base
  const conf=item.config??{}
  requireContract(!conf.__jsExpr && Array.isArray(conf.modelPolicies??[]),'无法安全合并该预设的动态压缩配置')
  const pending=new Map(routes.map(t=>[JSON.stringify([t.provider,t.model]), t]))
  const rules=(conf.modelPolicies??[]).map(rule=>{
    const k=JSON.stringify([rule.provider,rule.model])
    if (!pending.delete(k)) return rule
    const {retainTokens,...kept}=rule
    return {...kept,...SETTINGS}
  })
  for (const route of pending.values()) rules.push({...route,...SETTINGS})
  const next = {...conf, modelPolicies:rules}
  if (equal(next,conf)) return base
  schema(structuredClone(next))
  const plugins = base.plugins.map(g=>g.id!=='compaction'?g:{...g,config:g.config.map(c=>c===item?{...c,config:next}:c)})
  return {...base,plugins}
}
