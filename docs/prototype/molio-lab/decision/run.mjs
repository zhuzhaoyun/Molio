// Replay against the CLI's real local file implementation. No running daemon or model.
import assert from 'node:assert/strict'
import {mkdtempSync,mkdirSync,writeFileSync,readFileSync,rmSync} from 'node:fs'
import {join} from 'node:path'
import {tmpdir} from 'node:os'
import {fileURLToPath} from 'node:url'
import {execFileSync} from 'node:child_process'
import {digest} from '../grounding.mjs'
import {docs,steps,pathFor,memo,queries} from './case.mjs'
import {offlineSearch,offlineReadFile,offlineWriteFile} from '../../../../apps/cli/dist/src/local-fallback.js'

const id='decision'
const read=async path=>(await offlineReadFile(id,path)).content
const save=async (path,md)=>{
 await offlineWriteFile(id,path,md)
 assert.equal(await read(path),md)
}
const find=async term=>{
 const {results,truncated}=await offlineSearch(id,term,100)
 assert.equal(truncated,false)
 return results.map(r=>r.filePath).sort()
}
async function replay(){
 const results=[]
 let cursor=0
 for(const [i,s] of steps.entries()){
  const added=[]
  for(const d of docs.slice(cursor,s.count)){
   await save(d.path,d.md)
   added.push({id:d.id,sha:digest(d.md)})
  }
  cursor=s.count
  const searches=[]
  for(const term of queries){
   const hits=await find(term)
   const sources=docs.slice(0,cursor).filter(d=>hits.includes(d.path)).map(d=>d.id)
   const excluded=hits.filter(p=>p.startsWith('工作记录/'))
   assert.equal(hits.length,sources.length+excluded.length)
   searches.push({term,sources,excluded})
  }
  const cited=[]
  for(const ref of new Set(s.facts.flatMap(f=>f.slice(2)))){
   const doc=docs.slice(0,cursor).find(d=>d.id===ref)
   assert.ok(doc&&searches.some(r=>r.sources.includes(ref)),ref)
   const text=await read(doc.path)
   assert.equal(text,doc.md)
   cited.push({id:ref,sha:digest(text)})
  }
  const before=await find('潮汐交接单')
  assert.equal(before.length,i)
  const md=memo(s)
  await save(pathFor(s),md)
  // Fresh process, same vault. Verify all earlier versions still open unchanged.
  const after=JSON.parse(execFileSync(process.execPath,[fileURLToPath(import.meta.url),'--reopen'],{encoding:'utf8'}))
  assert.deepEqual(after,steps.slice(0,i+1).map(step=>({path:pathFor(step),sha:digest(memo(step))})))
  results.push({added,searches,cited,before,after})
  console.log(s.name,cursor+' 份材料',cited.length+' 份引用',after.length+' 版交接单')
 }
 return results
}
if(process.argv.includes('--reopen')){
 assert.ok(process.env.MOLIO_DATA_DIR)
 const hits=await find('潮汐交接单')
 console.log(JSON.stringify(await Promise.all(hits.map(async path=>({path,sha:digest(await read(path))})))))
}else{
 const dir=mkdtempSync(join(tmpdir(),'molio-decision-'))
 try{
  const path=join(dir,'青屿软件')
  mkdirSync(path)
  process.env.MOLIO_DATA_DIR=dir
  writeFileSync(join(dir,'vaults.json'),JSON.stringify({vaults:[{id,path,name:'青屿软件'}],activeVaultId:id}))
  const result=JSON.stringify(await replay(),null,2)+'\n'
  const url=new URL('record.json',import.meta.url)
  if(process.argv.includes('--check'))assert.equal(result,readFileSync(url,'utf8'))
  else writeFileSync(url,result)
 }finally{rmSync(dir,{recursive:true,force:true})}
}
