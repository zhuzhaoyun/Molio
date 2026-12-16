import {test} from 'node:test'
import {readFileSync} from 'node:fs'
import assert from 'node:assert/strict'
import {digest} from '../grounding.mjs'
import {cards,notes,standalone} from './story.mjs'
const trace=JSON.parse(readFileSync(new URL('./record.json',import.meta.url)))
const md=notes(trace.evidence,trace.blob)

test('selected statements trace to literal paragraphs and preserve differing readings',()=>{
 assert.deepEqual(trace.evidence.map(({text,...card})=>card),cards)
 assert.equal(trace.volumes,294)
 assert.equal(trace.evidence.length,7)
 for(const {text,quote} of trace.evidence)assert.ok(text.includes(quote))
 const fall=trace.evidence.find(c=>c.id==='fall')
 assert.ok(fall.text.includes('尚玉')&&fall.variant.includes('尚主'))
 assert.ok(trace.evidence.find(c=>c.id==='warn').quote.includes('上不听'))
 assert.equal(trace.search.find(r=>r.term==='魏徵').volumes.length,22)
 assert.deepEqual(trace.followHits,['卷197.md'])
})
test('saved reports and backlinks account for every new match and resolve inside the portable notebook',()=>{
 assert.equal(Object.keys(md).length,9)
 for(const {name,sha} of trace.saved){
  assert.equal(digest(md[name]),sha)
  for(const [,target] of md[name].matchAll(/\[\[(.*?)\]\]/g))assert.ok(md[target+'.md'])
 }
 for(const {term,before,after,sha,opened} of trace.reuse){
  assert.deepEqual(before,[])
  const hits=Object.keys(md).filter(name=>name.includes(term)||md[name].includes(term))
  assert.deepEqual(hits.map(name=>'研究/'+name).sort(),after)
  assert.ok(hits.includes(opened))
  assert.equal(digest(md[opened]),sha)
 }
 assert.deepEqual(trace.initial,['研究/推碑与复碑.md'])
 assert.doesNotMatch(standalone(md),/\[\[/)
 assert.ok(standalone(md).includes('朕寻悔之'))
})
