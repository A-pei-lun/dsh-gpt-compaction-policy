// Run with the source checkout's node --import tsx/esm. No writes or remote calls.
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { controller } from './index.js'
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
