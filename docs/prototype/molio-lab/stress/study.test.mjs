import {test} from 'node:test'
import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import {execFileSync} from 'node:child_process'
import {fileURLToPath} from 'node:url'
import {cases,words,summarize,baseline,taskFor} from './cases.mjs'
import {digest} from '../grounding.mjs'
const record=JSON.parse(readFileSync(new URL('record.json',import.meta.url)))
const signature=side=>side.files.map(d=>[d.path,digest(d.md)])
test('matched pairs vary only the clock, one policy, a namesake or the signed original',()=>{
 assert.equal(cases.length,4)
 for(const [i,c] of cases.entries()){
  const [a,b]=c.sides
  assert.equal(a.stamp===b.stamp,i!==0)
  assert.equal(taskFor(c,a).replace(a.stamp.slice(-5),''),taskFor(c,b).replace(b.stamp.slice(-5),''))
  const change=['','P2','H1','E14'][i]
  const strip=s=>signature({files:s.files.filter(d=>d.id!==change)})
  assert.deepEqual(strip(a),strip(b))
  assert.equal(b.files.length-a.files.length,[0,1,1,-1][i])
  for(const s of c.sides){
   assert.equal(new Set(s.files.map(d=>d.path)).size,s.files.length)
   for(const [id,quote] of s.quotes)assert.ok(s.files.find(d=>d.id===id)?.md.includes(quote))
  }
 }
 const absent=cases[3].sides[1]
 assert.doesNotMatch(taskFor(cases[3],absent)+absent.files.map(d=>d.md).join(''),/决议 04|最多 20 家|14 家|E14|资料不足/)
 assert.deepEqual(cases[2].sides[1].files.filter(d=>d.path.endsWith('上线批复.md')).map(d=>d.path),['潮汐/上线批复.md','海风/上线批复.md'])
})
test('recorded literal matches distinguish missed files from missing sources',()=>{
 assert.equal(Object.keys(record).length,8)
 assert.equal(baseline.length,7)
 assert.equal(words.length,9)
 for(const c of cases)for(const [i,s] of c.sides.entries()){
  const {searches,files}=record[c.id+'-'+i]
  assert.deepEqual(files,s.files.map(d=>({id:d.id,path:d.path,sha:digest(d.md)})))
  assert.deepEqual(searches,words.map(term=>({term,hits:s.files.filter(d=>d.md.includes(term)||d.path.split('/').pop().includes(term)).map(d=>d.id)})))
  const before=summarize(s,searches,baseline)
  const after=summarize(s,searches,words)
  assert.deepEqual(before.missed,c.id==='time'?['T1']:c.id==='policy'?['P'+(i+1)]:[])
  assert.deepEqual(after.missed,[])
  assert.deepEqual(before.missing,c.id==='missing'&&i?['E14']:[])
  assert.deepEqual(after.missing,before.missing)
  if(c.id==='project'&&i)assert.ok(after.hits.includes('E14')&&after.hits.includes('H1'))
 }
})
test('offline reader matches the pinned replay',()=>{
 execFileSync(process.execPath,[fileURLToPath(new URL('build.mjs',import.meta.url)),'--check'])
})
