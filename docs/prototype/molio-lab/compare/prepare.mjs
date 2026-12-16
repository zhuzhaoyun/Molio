// Extract only the raw 11:00 documents. No handoffs, reference answers or post-meeting minutes.
import assert from 'node:assert/strict'
import {mkdirSync,writeFileSync,mkdtempSync,rmSync,readFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {docs,steps} from '../decision/case.mjs'
import {digest} from '../grounding.mjs'
import {offlineReadFile,offlineSearch,offlineWriteFile} from '../../../../apps/cli/dist/src/local-fallback.js'

const id='comparison'
const dir=mkdtempSync(join(tmpdir(),'molio-comparison-'))
try{
 const path=join(dir,'资料')
 mkdirSync(path)
 process.env.MOLIO_DATA_DIR=dir
 writeFileSync(join(dir,'vaults.json'),JSON.stringify({vaults:[{id,name:'资料',path}],activeVaultId:id}))
 const inputs=docs.slice(0,steps[2].count)
 assert.equal(inputs.length,13)
 for(const d of inputs)await offlineWriteFile(id,d.path,d.md)
 const searches=[]
 for(const term of ['签字决议','全量','验收','复测','白名单','签约客户','扩围']){
  const {results,truncated}=await offlineSearch(id,term,100)
  assert.equal(truncated,false)
  const hits=inputs.filter(d=>results.some(r=>r.filePath===d.path)).map(d=>d.id)
  assert.equal(hits.length,results.length)
  searches.push({term,hits})
 }
 const files=[]
 for(const d of inputs){
  const {content}=await offlineReadFile(id,d.path)
  assert.equal(content,d.md)
  files.push({id:d.id,sha:digest(content)})
 }
 const payload=JSON.stringify({files,searches},null,2)+'\n'
 const file=new URL('retrieval.json',import.meta.url)
 if(process.argv.includes('--check'))assert.equal(readFileSync(file,'utf8'),payload)
 else writeFileSync(file,payload)
 console.log(searches)
}finally{rmSync(dir,{recursive:true,force:true})}
