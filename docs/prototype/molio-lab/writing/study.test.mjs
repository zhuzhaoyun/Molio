import {test} from 'node:test'
import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import {digest} from '../grounding.mjs'
import {library} from './library.mjs'
import {sections,outputs} from './story.mjs'
const catalog=library()
test('each pull quote belongs to one of its cited lines, including secondary lines',()=>{
 for(const s of sections){
  const rows=catalog[s.file].md.split('\n')
  const excerpts=s.lines.map(i=>rows[i-1])
  assert.ok(excerpts.every(Boolean)&&excerpts.some(text=>text.includes(s.quote)),s.id)
 }
})

const trace=JSON.parse(readFileSync(new URL('./record.json',import.meta.url)))
test('all inputs and exact search results match the pinned material, including the zero-hit query',()=>{
 assert.equal(trace.inputs.length,28)
 assert.deepEqual(trace.inputs,Object.entries(catalog).map(([name,{md}])=>({name,sha:digest(md)})))
 const match=(docs,term)=>Object.keys(docs).filter(name=>name.includes(term)||docs[name].includes(term)).sort()
 const inputs=Object.fromEntries(Object.entries(catalog).map(([n,{md}])=>[n,md]))
 assert.equal(trace.search.length,6)
 assert.deepEqual(trace.search[0].hits,[])
 for(const {term,hits} of trace.search)assert.deepEqual(hits,match(inputs,term))
 assert.equal(trace.cards.length,4)
 for(const [i,c] of trace.cards.entries()){
  const {body,...meta}=sections[i]
  const {md,...source}=catalog[c.file]
  assert.deepEqual(c,{...meta,...source,excerpts:c.lines.map(n=>md.split('\n')[n-1])})
  assert.ok(trace.search.find(r=>r.term===c.key).hits.includes(c.file))
 }
 const docs=outputs(trace.cards)
 assert.equal(trace.reuse.length,2)
 for(const {name,term,before,hits,sha} of trace.reuse){
  assert.deepEqual(before,match(inputs,term))
  assert.deepEqual(hits,match({...inputs,...docs},term))
  assert.ok(hits.includes(name))
  assert.equal(digest(docs[name]),sha)
 }
 assert.doesNotMatch(JSON.stringify(trace),/\/Users\/|Authorization|api_key/i)
})
test('the standalone reader matches the checked-in sources and embedded content hashes',async()=>{
 const {execFileSync}=await import('node:child_process')
 const {fileURLToPath}=await import('node:url')
 execFileSync(process.execPath,[fileURLToPath(new URL('./build.mjs',import.meta.url)),'--check'])
 const html=readFileSync(new URL('../../../../apps/landing-page/lab/writing.html',import.meta.url),'utf8')
 const {createHash}=await import('node:crypto')
 for(const tag of ['style','script']){
  const body=html.split('<'+tag+'>')[1].split('</'+tag+'>')[0]
  assert.ok(html.includes(tag+"-src 'sha256-"+createHash('sha256').update(body).digest('base64')+"'"))
 }
 assert.doesNotMatch(html,/fetch\(|localStorage|sessionStorage|XMLHttpRequest|indexedDB/)
})
