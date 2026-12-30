import assert from 'node:assert/strict'
import {mkdtempSync,mkdirSync,readFileSync,writeFileSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {fileURLToPath} from 'node:url'
import {execFileSync} from 'node:child_process'
import {digest} from '../grounding.mjs'
import {sections,outputs,draft,idea} from './story.mjs'
import {library} from './library.mjs'
import {save,find,read} from './vault.mjs'

const source=library(process.argv.find(arg=>arg.endsWith('.zip')))
const dir=mkdtempSync(join(tmpdir(),'molio-writing-'))
try{
 process.env.MOLIO_DATA_DIR=dir
 const path=join(dir,'写作库')
 mkdirSync(path)
 writeFileSync(join(dir,'vaults.json'),JSON.stringify({vaults:[{id:'writing',path,name:'写作库'}],activeVaultId:'writing'}))
 const inputs=[]
 for(const [name,{md}] of Object.entries(source)){
  await save(name,md)
  inputs.push({name,sha:digest(md)})
 }
 const search=[]
 for(const term of ['当初为什么收藏','剪藏','不存在的信息','并排放','魏徵若在','两次后悔']){
  search.push({term,hits:await find(term)})
 }
 console.log(search.map(({term,hits})=>[term,hits.length]))
 if(process.argv.includes('--inspect')){
  for(const {term,hits} of search.slice(1)){
   for(const name of hits.filter(n=>/web-clipper|green-paper|hongloumeng|两次后悔|推碑与复碑/.test(n))){
    const lines=(await read(name)).split('\n')
    console.log(term,name,lines.flatMap((s,i)=>s.includes(term)?[i+1+' '+s.slice(0,100)]:[]).slice(0,3))
   }
  }
 }
 const cards=[]
 for(const {id,key,file,lines,label,quote,change} of sections){
  assert.ok(search.find(s=>s.term===key).hits.includes(file))
  const {title,url,date}=source[file]
  const rows=(await read(file)).split('\n')
  const excerpts=lines.map(i=>rows[i-1])
  assert.ok(excerpts.every(Boolean)&&excerpts.some(text=>text.includes(quote)))
  cards.push({id,key,file,title,date,url,label,quote,change,lines,excerpts})
 }
 const saved=outputs(cards)
 const reuse=[]
 for(const [name,term] of [[draft,'同一条黄线'],[idea,'找得到就够了']]){
  const before=await find(term)
  assert.deepEqual(before,[])
  reuse.push({name,term,before})
 }
 for(const [name,text] of Object.entries(saved))await save(name,text)
 for(const step of reuse){
  const result=JSON.parse(execFileSync(process.execPath,[fileURLToPath(new URL('./reopen.mjs',import.meta.url)),step.term,step.name],{encoding:'utf8'}))
  assert.ok(result.hits.includes(step.name))
  assert.equal(result.sha,digest(saved[step.name]))
  Object.assign(step,result)
 }
 const json=JSON.stringify({inputs,search,cards,reuse},null,2)+'\n'
 const record=new URL('./record.json',import.meta.url)
 if(process.argv.includes('--check'))assert.equal(json,readFileSync(record,'utf8'))
 else writeFileSync(record,json)
 console.log(reuse.map(r=>[r.term,r.hits]))
}finally{rmSync(dir,{recursive:true,force:true})}
