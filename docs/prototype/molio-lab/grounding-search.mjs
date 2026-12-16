// Run only on the verified public book. No model API calls.
import {mkdtempSync,readFileSync,writeFileSync,mkdirSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import assert from 'node:assert/strict'
import {openDatabase} from '../../../apps/daemon/dist/src/core/db.js'
import {searchVaultFiles,ensureVaultIndexed} from '../../../apps/daemon/dist/src/core/vault-search.js'
import {TransformersEmbedder,vecBuildVault,createVecSide} from '../../../apps/daemon/dist/src/core/vault-vec.js'
import {isVecModelPresent,vecModelsRoot} from '../../../apps/daemon/dist/src/core/vec-preload.js'
import {loadCorpus} from './corpus.mjs'
import {prompts,makePrompt,grams,selectPassages,protocolSHA,digest} from './grounding.mjs'

const {blob,texts}=loadCorpus(process.argv[2])
const root=mkdtempSync(join(tmpdir(),'lab-grounding-'))
const vault=join(root,'volumes')
mkdirSync(vault)
texts.forEach((lines,i)=>writeFileSync(join(vault,'卷'+String(i+1).padStart(3,'0')+'.md'),lines.join('\n')))
assert.ok(isVecModelPresent())
const id='grounding'
const db=openDatabase(root)
const embedder=new TransformersEmbedder()
const model=embedder.modelId
const modelSHA=digest(readFileSync(join(vecModelsRoot(),model,'onnx/model_quantized.onnx')))
const started=new Date().toISOString()
try{
 db.prepare('INSERT INTO vaults (id,name,path,created_at) VALUES (?,?,?,?)').run(id,'通鉴',vault,Date.now())
 await ensureVaultIndexed(db,id,vault)
 const built=await vecBuildVault(db,id,vault,embedder)
 assert.equal(built.indexed,294)
 const vec=createVecSide(db,id,vault,embedder)
 const search=async(q,limit,hybrid=false)=>{
  const checked={async search(query,n){const v=await vec.search(query,n);assert.ok(v.available);return v}}
  const {results}=await searchVaultFiles(db,id,vault,q,limit,hybrid?{vec:checked}:{})
  if(hybrid)assert.ok(results.some(r=>r.source==='vec'||r.source==='hybrid'))
  return results.map(r=>Number(r.fileName.slice(1,4)))
 }
 const cache=new Map()
 const rows=[]
 for(const prompt of prompts){
  const query=prompt.split('？')[0]
  const whole=await search(query,5,true)
  const keys=grams(query,2)
  for(const term of keys)if(!cache.has(term))cache.set(term,await search(term,100))
  const terms=keys.filter(k=>cache.get(k).length)
  const expanded=[...new Set([...whole,...terms.flatMap(k=>cache.get(k))])]
  const candidates=[[],whole,expanded]
  const passages=candidates.map(vols=>selectPassages(texts,vols,query))
  rows.push({query,whole,expanded:expanded.length,terms,passages})
  console.log(query,whole,expanded.length,passages.map(list=>list.map(p=>[p.vol,p.line])))
 }
 const packets=[0,1,2].map(k=>{
  const selected=new Map()
  for(const row of rows)for(const p of row.passages[k])selected.set([p.vol,p.line,p.start].join('-'),p)
  const materials=[...selected.values()].sort((a,b)=>a.vol-b.vol||a.line-b.line||a.start-b.start)
  const prompt=makePrompt(materials)
  return {materials,sha:digest(prompt),length:prompt.length}
 })
 const output={blob,model,modelSHA,protocolSHA,started,finished:new Date().toISOString(),rows,packets}
 const url=new URL('grounding-context.json',import.meta.url)
 if(process.argv.includes('--check')){
  const recorded=JSON.parse(readFileSync(url))
  for(const k of ['blob','model','modelSHA','protocolSHA','rows','packets'])assert.deepEqual(output[k],recorded[k])
 }else writeFileSync(url,JSON.stringify(output,null,2)+'\n')
 console.log(packets.map(({sha,length})=>[sha,length]))
}finally{
 db.close()
 await embedder.dispose()
}
