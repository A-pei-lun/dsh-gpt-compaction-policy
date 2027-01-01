// Run with the source checkout's node --import tsx/esm. No writes or remote calls.
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { controller } from './index.js'
import { definition, resolveBudget } from './diagnostics.js'
import { NAME, PRESET, ENGINE, SETTINGS, backend, compose, inspectHost, routesFor } from './policy.js'

const {DSH_INSTALL_DIR:install,DSH_PROFILE_DIR:profile,DSH_HOME:home}=process.env
const anchor=join(install,'package.json'), cli=createRequire(anchor)
const boot=cli('@deepseek-ai/dsh-app-boot')
const yaml=cli('@deepseek-ai/cordis-plugin-include')
const native=await import(pathToFileURL(resolve(install,'../../packages/compaction/compaction-basic/src/config.ts')))
const {schema,parse}=inspectHost(anchor)
const pkg=JSON.parse(readFileSync(new URL('./package.json',import.meta.url)))
assert.equal(pkg.engines?.dsh,undefined)
assert.equal(pkg.name,NAME)
assert.equal(pkg.exports['./client'], './client.js')
assert.equal(pkg.dsh.client.platform, 'web')
for (const name of ['index.js','policy.js','client.js','diagnostics.js','cordis.patch.yml','icon.svg','locale/*.json']) assert.ok(pkg.files.includes(name))
assert.deepEqual(parse(readFileSync(new URL('./cordis.patch.yml',import.meta.url),'utf8')),[{insert:[{id:NAME,name:NAME}]}])
for(const lang of ['zh','en']) assert.ok(JSON.parse(readFileSync(new URL(`./locale/${lang}.json`,import.meta.url))).meta.description.includes('85%'))
const names=boot.readProfileManifest('dsh',profile).dsh.profile.bundles
const layers=names.filter(n=>n!==NAME).map(n=>{
  const dir=boot.resolveBundleDir('dsh',n,anchor,profile)
  return boot.bundlePatchPaths(dir,boot.readProfileManifest('dsh',dir).dsh.bundle).flatMap(p=>boot.loadOverlayPatches('dsh',p))
})
const all=boot.composeEntries([...layers,...[profile,home].map(dir=>boot.loadOptionalPatches('dsh',join(dir,'cordis.patch.yml'))??[])])
const presets=all.filter(r=>r.name===PRESET).map(r=>r.config)
const providers=all.find(r=>r.id==='llm-pi-ai').config.providers
const gpt=routesFor(providers)
const others=Object.entries(providers).flatMap(([provider,p])=>(p.models??[]).filter(m=>!/^gpt-/i.test(m.id)).map(m=>({provider,model:m.id})))
assert.ok(gpt.length && others.length && presets.length)
const defaults=native.resolveConfig({})
for(const orig of presets){
  const next=compose(orig,gpt,schema)
  const cfg=native.resolveConfig(backend(next.plugins).config)
  const copy=structuredClone(next)
  delete backend(copy.plugins).config
  assert.deepEqual(copy,orig)
  for(const target of gpt){
    const policy=native.resolveTargetPolicy(cfg,target)
    assert.deepEqual(policy,{...native.resolveTargetPolicy(defaults,target),...SETTINGS})
    for(const [out,tail] of [[0,80000],[32768,74757],[128000,59520]]){
      const spec=native.resolveCompactSpec(policy,500000,out)
      assert.deepEqual([spec.thresholdTokens,spec.retainTokens,spec.quoteTokens],[425000,tail,0])
      const live=resolveBudget(cfg,{...target,window:500000,output:out})
      assert.deepEqual([live.threshold,live.retained],[spec.thresholdTokens,spec.retainTokens])
    }
  }
  for(const t of others)assert.deepEqual(native.resolveTargetPolicy(cfg,t),native.resolveTargetPolicy(defaults,t))
}
console.log('native tests:',{presets:presets.length, GPT:gpt.length, other:others.length,defaultRatio:defaults.thresholdRatio,headroom:defaults.headroomTokens,selected:names.includes(NAME)})

// Exercise the controller on a mock registry with the actual DSH declarations and schema.
function setup(){
  const logs=[],calls=[]
  let changes=0, edits, injectFailure=false, routes={local:{models:[{id:'gpt-6.3-astra'},{id:'deepseek'}]}}
  const rows=presets.map(orig=>{
    const f={isReady:true,isLive:true,rawConfig:orig,resolveConfig(v){return v},async update(v,nosave){assert.equal(nosave,true);if(injectFailure&&changes===2){injectFailure=false;throw Error('simulated')}; this.rawConfig=v; changes++}}
    f.ctx={fiber:f}
    return {options:{name:PRESET,config:orig},fiber:f}
  })
  const registry={async compositionInventory(){return rows.map(r=>({id:r.fiber.rawConfig.id,rows:[{moduleName:ENGINE,enabled:true,fiberState:2}]}))},async readDocument(id){return {content:yaml.stringifyEntryYaml(rows.find(e=>e.options.config.id===id).fiber.rawConfig.plugins)}}}
  const scope={agentPresets:registry,pluginManager:{async setBundleEnabled(name,v){calls.push([name,v]);return {application:'applied',enabled:v}}}}
  const source={options:{id:'llm-pi-ai',name:'@deepseek-ai/dsh-llm-pi-ai'},fiber:{isReady:true,effectiveConfig:{providers:{get:()=>routes}}}}
  const ctx={profileContext:{runtimeVersion:'99.40.7-preview.1',installAnchor:anchor},get:k=>scope[k],logger:{warn(){},info(){}},fiber:{isLive:true},loader:{entries:()=>[...rows,source]}}
  const guard=controller(ctx,d=>logs.push(d),a=>inspectHost(a,edits))
  return {rows,source,scope,calls,logs,guard,changes:()=>changes,failUpdate:()=>injectFailure=true,models:v=>routes=v,edit:fn=>edits=fn,restored(){for(const row of rows)assert.equal(row.fiber.rawConfig,row.options.config)}}
}
{
  const s=setup();await s.guard.run();assert.equal(s.logs.at(-1).state,'自检通过');assert.equal(s.changes(),presets.length)
  await s.guard.run();assert.equal(s.changes(),presets.length)
  s.models({newroute:{models:[{id:'gpt-7.1'},{id:'other'}]}});await s.guard.run()
  assert.deepEqual(backend(s.rows[0].fiber.rawConfig.plugins).config.modelPolicies,[{provider:'newroute',model:'gpt-7.1',...SETTINGS}])
  s.models({});await s.guard.run();s.restored();assert.equal(s.calls.length,0)
  await s.guard.close()
}
{
  const s=setup();await s.guard.run();s.edit((p,enc)=>readFileSync(p,enc)+(p.endsWith('config.ts')?'\n// official change':''))
  const r=await s.guard.run();s.restored();await r.disable();assert.deepEqual(s.calls,[[NAME,false]]);assert.match(s.logs.at(-1).detail,/config.ts/)
  await s.guard.run();assert.equal(s.calls.length,1)
}
{
  const s=setup();delete s.scope.agentPresets.readDocument;const r=await s.guard.run();assert.equal(s.changes(),0);await r.disable();assert.deepEqual(s.calls,[[NAME,false]])
}
{
  const s=setup();s.failUpdate();await s.guard.run();s.restored();assert.equal(s.logs.at(-1).state,'本次未应用');assert.equal(s.calls.length,0)
}
{
  const s=setup();await s.guard.run();s.source.disabled=true;assert.equal(await s.guard.run(),undefined);s.restored();assert.equal(s.calls.length,0)
  s.source.disabled=false;await s.guard.run();assert.equal(s.logs.at(-1).state,'自检通过');await s.guard.close();s.restored()
}
{
  const s=setup();await s.guard.run();delete s.scope.pluginManager;s.edit(()=>{throw Object.assign(new Error(),{code:'ENOENT'})})
  assert.equal(await s.guard.run(),undefined);s.restored();assert.match(s.logs.at(-1).action,/请手动关闭/)
}
{
  const s=setup();await s.guard.run();const changed={...s.rows[0].options.config,name:'User changes'};s.rows[0].fiber.rawConfig=changed;await s.guard.close();assert.equal(s.rows[0].fiber.rawConfig,changed)
}
console.log('OK: unrelated version, native rule math, no duplication, route refresh, removal, code change, API change, rollback, disposal, concurrent edits')

// A live old revision must never inherit the new agent's reading, even on
// exactly the same provider and model. The view must not expose request bodies.
{
  const {z}=createRequire(cli.resolve('@deepseek-ai/dsh-web-app/package.json'))('zod')
  const route={provider:'example',model:'gpt-7'}
  const config=native.resolveConfig({modelPolicies:[{...route,...SETTINGS}]})
  const entries=new Map(['old','new'].map(id=>[id,{ctx:{id},engine:{config:id==='old'?defaults:config,compactIfNeeded(){}}}]))
  const services={agents:{get:id=>entries.get(id)},agentPresets:{serviceFor(agent,key){assert.equal(key,'compaction');return agent.engine},composedPreset:ctx=>ctx.id}}
  const d=definition({get:key=>services[key]},z)
  const head={type:'request/header',data:{header:{config:{...route,maxTokens:32768},tools:[{name:'not-exposed'}]}}}
  const context={type:'request/context',data:{...route,contextWindow:500000}}
  const start=id=>d.apply(d.init({id}),head)
  const state=id=>d.apply(start(id),context)
  const read=d.wire.view
  const current=state('new'), old=state('old')
  assert.equal(read(start('new')).status,'pending')
  assert.equal(read(state('offline')).status,'unbound')
  assert.deepEqual(d.stateSchema.parse(current),current)
  assert.equal(read(current).status,'bound')
  assert.equal(read(current).preset,'new')
  assert.equal(read(current).threshold,425000)
  assert.equal(read(current).retained,74757)
  assert.equal(read(old).threshold,450000)
  assert.equal(read(old).policy.retainTail,false)
  assert.equal(read(current),read(current))
  assert.equal(d.apply(current,{type:'assistant/message'}),current)
  assert.ok(!JSON.stringify([current,read(current)]).includes('not-exposed'))
  assert.equal(read(d.apply(current,{type:'request/header',data:{header:{config:{...route,model:'other'}}}})),null)
  assert.equal(read(d.apply(current,{type:'request/context',data:{...route,provider:'elsewhere'}})),null)
  assert.equal(resolveBudget(config,{...current,provider:'elsewhere'}).threshold,450000)
  const limited=native.resolveConfig({retainTail:true,retainTokens:100,thresholdRatio:0.9,headroomTokens:100000})
  const capped=resolveBudget(limited,current)
  const expected=native.resolveCompactSpec(native.resolveTargetPolicy(limited,route),current.window,current.output)
  assert.deepEqual([capped.threshold,capped.retained],[expected.thresholdTokens,expected.retainTokens])
  assert.equal(resolveBudget(config,{...current,window:12000}),null)
  assert.equal(resolveBudget(config,{...current,output:500000}),null)
  assert.equal(resolveBudget(native.resolveConfig({auto:false}),current).policy.autoEnabled,false)
  entries.get('new').engine.config=defaults
  assert.equal(read(current).threshold,450000)
  entries.get('new').engine=null
  assert.equal(read(current).status,'unavailable')
  entries.delete('new')
  assert.equal(read(current).status,'unbound')
  console.log('OK: isolated old/new engine, resume, missing agent, route changes, output reservation, safety margin, direct retention, opt-out')
}
