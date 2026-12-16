import {test} from 'node:test'
import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import {questions,sources,paperSHA,rubricSHA,prompt,scoreSheet} from './evidence.mjs'

const load=file=>JSON.parse(readFileSync(new URL(file,import.meta.url)))
const counts=(raw)=>['valid','answer','cited','pass'].map(field=>scoreSheet(raw,questions).filter(r=>r[field]).length)
test('public paper and references match captured runs, including the truncated run',()=>{
 const rounds=load('answers.json')
 for(const r of rounds.flat()){
  assert.equal(r.paperSHA,paperSHA)
  assert.equal(r.rubricSHA,rubricSHA)
  assert.equal(r.model,r.reported)
 }
 for(const q of questions){
  assert.ok(prompt.includes(q.text)&&!prompt.includes(q.why))
  assert.ok(q.refs.every(id=>sources.find(s=>s.id===id)))
 }
 assert.deepEqual(rounds.flat().map(r=>counts(r.raw)),[[10,10,10,10],[0,0,0,0],[10,9,10,9],[10,10,10,10],[10,10,9,9]])
 assert.equal(rounds[0][1].stop,'max_tokens')
 assert.equal(rounds[0][1].raw,'01')
 assert.ok(rounds[1].every(r=>r.max_tokens===16384&&r.stop==='end_turn'))
})
test('reject duplicate answers, unknown lines, malformed IDs and excess evidence',()=>{
 const grade=raw=>scoreSheet(raw,questions)[0]
 assert.equal(grade('01 C S08').pass,true)
 for(const raw of ['01 C S08 S08','01 C S08\n01 C S08','01 C S08\n11 A S05','01 C S11','01 C S08\n</textarea>','01',''])assert.equal(grade(raw).valid,false)
 assert.equal(grade('01 C S08 S09').reason,'引文不符')
 assert.equal(grade('01 B S08').reason,'判断有误')
 assert.equal(scoreSheet('04 A S04 S01',questions)[3].pass,true)
})
test('retrieval runs share targets, distinguish right volume from right file',()=>{
 const whole=load('retrieval-run.json'),split=load('retrieval-split.json')
 assert.equal(whole.rows.length,20)
 assert.equal(split.rows.length,20)
 for(const [i,r] of split.rows.entries()){
  for(const k of ['idx','kind','target','query'])assert.equal(whole.rows[i][k],r[k])
  for(const mode of ['fts','hybrid']){
   assert.ok(r[mode].length<=5)
   const rank=r[mode+'Evidence']
   if(rank)assert.equal(r[mode][rank-1],r.target)
  }
 }
 const natural=split.rows.filter(r=>r.kind)
 assert.deepEqual(natural.filter(r=>r.hybrid.includes(r.target)).map(r=>r.idx),[3,8])
 assert.deepEqual(natural.filter(r=>r.hybridEvidence).map(r=>r.idx),[8])
 assert.deepEqual(whole.rows.filter(r=>r.kind&&r.hybrid.includes(r.target)).map(r=>r.idx),[9])
 for(const run of [whole,split]){
  assert.equal(run.rows.filter(r=>!r.kind&&r.hybrid[0]===r.target).length,10)
  assert.ok(run.rows.filter(r=>r.kind).every(r=>r.fts.length===0))
 }
})
