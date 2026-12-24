import {mkdtempSync,mkdirSync,writeFileSync,readFileSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import assert from 'node:assert/strict'
import {offlineReadFile,offlineSearch,offlineWriteFile} from '../../../../apps/cli/dist/src/local-fallback.js'
import {digest} from '../grounding.mjs'
import {cases,words,baseline,summarize} from './cases.mjs'

const dir=mkdtempSync(join(tmpdir(),'molio-stress-'))
try{
 process.env.MOLIO_DATA_DIR=dir
 const vaults=cases.flatMap(c=>c.sides.map((_,i)=>{
  const id=c.id+'-'+i,path=join(dir,id)
  mkdirSync(path)
  return {id,path,name:id}
 }))
 writeFileSync(join(dir,'vaults.json'),JSON.stringify({vaults,activeVaultId:vaults[0].id}))
 const record={}
 for(const c of cases)for(const [i,side] of c.sides.entries()){
  const id=c.id+'-'+i
  const files=[],searches=[]
  for(const d of side.files){
   await offlineWriteFile(id,d.path,d.md)
   const {content}=await offlineReadFile(id,d.path)
   assert.equal(content,d.md)
   files.push({id:d.id,path:d.path,sha:digest(content)})
  }
  for(const term of words){
   const {results,truncated}=await offlineSearch(id,term,100)
   assert.equal(truncated,false)
   const hits=side.files.filter(d=>results.some(r=>r.filePath===d.path)).map(d=>d.id)
   assert.equal(hits.length,results.length)
   searches.push({term,hits})
  }
  record[id]={files,searches}
  const brief=terms=>{const r=summarize(side,searches,terms);return [r.hits.length,r.missed,r.missing]}
  console.log(id,brief(baseline),brief(words))
 }
 const result=JSON.stringify(record,null,2)+'\n'
 const url=new URL('record.json',import.meta.url)
 if(process.argv.includes('--check'))assert.ok(result===readFileSync(url,'utf8'),'CLI replay differs')
 else writeFileSync(url,result)
}finally{rmSync(dir,{recursive:true,force:true})}
