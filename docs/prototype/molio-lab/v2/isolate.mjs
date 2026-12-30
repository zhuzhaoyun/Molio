// Post-hoc diagnostic. Fixed candidate set, only swap the passage ranker.
import {readFileSync,writeFileSync} from 'node:fs'
import assert from 'node:assert/strict'
import {loadCorpus} from '../corpus.mjs'
import {createSearch} from './engine.mjs'
import {selectPassages,digest} from '../grounding.mjs'
import {libraries} from './fixtures.mjs'
const {texts}=loadCorpus(process.argv[2])
const raw=readFileSync(new URL('verification.json',import.meta.url))
const {groups}=JSON.parse(raw)
const history=createSearch(texts)
const result={base:digest(raw),groups:{}}
for(const g of groups){
 const sample=libraries.find(l=>l.id===g.name)
 const corpus=sample?sample.docs.map(([,text])=>[text]):texts
 const search=sample?createSearch(corpus):history
 result.groups[g.name]=g.rows.map(({query,vol,line,answer,metrics})=>{
  const {candidates,passages}=search(query)
  assert.deepEqual(passages.map(p=>[p.vol,p.line,p.start]),metrics[2].top)
  const fixed=selectPassages(corpus,candidates,query)
  return {rank:fixed.findIndex(p=>p.vol===vol&&p.line===line&&p.text.includes(answer))+1,top:fixed.map(p=>[p.vol,p.line,p.start])}
 })
 console.log(g.name,result.groups[g.name].map(m=>m.rank))
}
const out=new URL('control.json',import.meta.url)
if(process.argv.includes('--check'))assert.deepEqual(result,JSON.parse(readFileSync(out)))
else writeFileSync(out,JSON.stringify(result,null,2)+'\n')
