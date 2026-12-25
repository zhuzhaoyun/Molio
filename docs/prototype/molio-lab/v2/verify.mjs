import {mkdtempSync,readFileSync,writeFileSync,mkdirSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import assert from 'node:assert/strict'
import {openDatabase} from '../../../../apps/daemon/dist/src/core/db.js'
import {searchVaultFiles,ensureVaultIndexed} from '../../../../apps/daemon/dist/src/core/vault-search.js'
import {TransformersEmbedder,vecBuildVault,createVecSide} from '../../../../apps/daemon/dist/src/core/vault-vec.js'
import {isVecModelPresent,vecModelsRoot} from '../../../../apps/daemon/dist/src/core/vec-preload.js'
import {loadCorpus} from '../corpus.mjs'
import {prompts,grams,selectPassages,digest} from '../grounding.mjs'
import {references} from '../grounding-grade.mjs'
import {holdout,libraries} from './fixtures.mjs'
import {createSearch} from './engine.mjs'

const {blob,texts}=loadCorpus(process.argv[2])
const development=references(texts).map(({vol,line,answer},i)=>[prompts[i].split('？')[0],vol,line,answer])
const previous=JSON.parse(readFileSync(new URL('../grounding-context.json',import.meta.url)))
assert.ok(isVecModelPresent())
const embedder=new TransformersEmbedder()
const model=embedder.modelId
const modelSHA=digest(readFileSync(join(vecModelsRoot(),model,'onnx/model_quantized.onnx')))
assert.equal(modelSHA,previous.modelSHA)
const hash=file=>digest(readFileSync(new URL(file,import.meta.url)))
const plan={blob,model,modelSHA,engine:hash('engine.mjs'),fixtures:hash('fixtures.mjs'),script:hash('verify.mjs'),baseline:hash('../grounding.mjs')}
console.log(plan)
const report={plan,started:new Date().toISOString(),groups:[]}
async function evaluate(id,files,groups){
 for(const [,tasks] of groups)for(const [query,vol,line,answer] of tasks)assert.ok(files[vol-1][line-1].includes(answer),query)
 const root=mkdtempSync(join(tmpdir(),'molio-offline-check-'))
 const vault=join(root,'books')
 mkdirSync(vault)
 files.forEach((lines,i)=>writeFileSync(join(vault,'卷'+String(i+1).padStart(3,'0')+'.md'),lines.join('\n')))
 const db=openDatabase(root)
 try{
  db.prepare('INSERT INTO vaults (id,name,path,created_at) VALUES (?,?,?,?)').run(id,id,vault,Date.now())
  await ensureVaultIndexed(db,id,vault)
  const built=await vecBuildVault(db,id,vault,embedder)
  assert.equal(built.indexed,files.length)
  const vec=createVecSide(db,id,vault,embedder)
  const lookup=async(q,n,vector)=>{
   let ready=false
   const checked={async search(query,limit){const result=await vec.search(query,limit);ready=result.available;return result}}
   const {results}=await searchVaultFiles(db,id,vault,q,n,vector?{vec:checked}:{})
   if(vector)assert.ok(ready)
   return results.map(r=>Number(r.fileName.slice(1,4)))
  }
  const indexStart=performance.now(),search=createSearch(files),indexMs=Math.round(performance.now()-indexStart)
  for(const [name,tasks] of groups){
   const rows=[]
   for(const [query,vol,line,answer] of tasks){
    const whole=await lookup(query,5,true)
    const volumes=new Set(whole)
    for(const key of grams(query,2))for(const v of await lookup(key,100,false))volumes.add(v)
    const arms=[whole,[...volumes]].map(candidates=>({candidates,passages:selectPassages(files,candidates,query)}))
    arms.push(search(query))
    if(name==='dev')for(const [k,arm] of arms.slice(0,2).entries())assert.deepEqual(arm.passages,previous.rows[rows.length].passages[k+1])
    const metrics=arms.map(({candidates,passages})=>{
     const rank=passages.findIndex(p=>p.vol===vol&&p.line===line&&p.text.includes(answer))+1
     return {count:candidates.length,inPool:candidates.includes(vol),rank,top:passages.map(p=>[p.vol,p.line,p.start])}
    })
    rows.push({query,vol,line,answer,metrics})
   }
   console.log(name,rows.map(r=>r.metrics.map(m=>m.rank)),indexMs)
   report.groups.push({name,docs:files.length,indexMs,rows})
  }
 }finally{
  db.close()
  rmSync(root,{recursive:true,force:true})
 }
}
try{
 await evaluate('history',texts,[['dev',development],['new',holdout]])
 for(const lib of libraries)await evaluate(lib.id,lib.docs.map(([,text])=>[text]),[[lib.id,lib.tasks.map(([q,n,a])=>[q,n,1,a])]])
}finally{await embedder.dispose()}
report.finished=new Date().toISOString()
const target=new URL('verification.json',import.meta.url)
if(process.argv.includes('--check')){
 const recorded=JSON.parse(readFileSync(target))
 assert.deepEqual(recorded.plan,plan)
 assert.deepEqual(report.groups.map(g=>g.rows),recorded.groups.map(g=>g.rows))
}else writeFileSync(target,JSON.stringify(report,null,2)+'\n')
