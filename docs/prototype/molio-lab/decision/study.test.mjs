import {test} from 'node:test'
import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import {fileURLToPath} from 'node:url'
import {execFileSync} from 'node:child_process'
import {digest} from '../grounding.mjs'
import {docs,steps,pathFor,queries,memo} from './case.mjs'
const trace=JSON.parse(readFileSync(new URL('record.json',import.meta.url)))
test('each time slice only sees then-available files and keeps all previous handoffs',()=>{
 assert.equal(trace.length,4)
 assert.deepEqual(steps.map(s=>s.count),[5,9,13,14])
 let count=0
 for(const [i,r] of trace.entries()){
  const s=steps[i]
  const snapshot=docs.slice(0,s.count)
  assert.deepEqual(r.added,snapshot.slice(count).map(d=>({id:d.id,sha:digest(d.md)})))
  count=s.count
  assert.ok(snapshot.every(d=>d.day<=Number(s.time.slice(-2))))
  const ids=[...new Set(s.facts.flatMap(f=>f.slice(2)))]
  assert.ok(ids.includes(s.focus))
  assert.deepEqual(r.cited,ids.map(id=>({id,sha:digest(snapshot.find(d=>d.id===id).md)})))
  for(const id of ids)assert.ok(r.searches.some(q=>q.sources.includes(id)))
  assert.deepEqual(r.before,steps.slice(0,i).map(pathFor))
  assert.deepEqual(r.after,steps.slice(0,i+1).map(x=>({path:pathFor(x),sha:digest(memo(x))})))
  for(const d of snapshot.filter(d=>ids.includes(d.id)))for(const l of d.lines)assert.ok(memo(s).includes(l))
 }
 assert.doesNotMatch(memo(steps[2]),/决议 04|新增 14 家|E14|15:30/)
 assert.match(memo(steps[3]),/20 减 6 等于 14/)
 assert.match(memo(steps[1]),/海风/)
 assert.doesNotMatch(JSON.stringify(trace),/\/Users\/|api_key|authorization/i)
})
test('literal results distinguish matching file names, signed originals, and notes that merely quote them',()=>{
 for(const [i,{searches}] of trace.entries()){
  assert.deepEqual(searches,queries.map(term=>({
   term,
   sources:docs.slice(0,steps[i].count).filter(d=>d.path.split('/').pop().includes(term)||d.md.includes(term)).map(d=>d.id),
   excluded:steps.slice(0,i).filter(s=>memo(s).includes(term)||pathFor(s).includes(term)).map(pathFor)
  })))
 }
 assert.equal(trace[3].searches[0].excluded.length,3)
 assert.deepEqual(trace[3].searches[0].sources,['E1','E6','E8','E9','E14'])
})
test('published page can be rebuilt without access to a vault or API',()=>{
 execFileSync(process.execPath,[fileURLToPath(new URL('build.mjs',import.meta.url)),'--check'])
 const html=readFileSync(new URL('../../../../apps/landing-page/lab/decision.html',import.meta.url),'utf8')
 assert.doesNotMatch(html,/fetch\(|\/Users\/|localStorage|sessionStorage|XMLHttpRequest|indexedDB/)
})
