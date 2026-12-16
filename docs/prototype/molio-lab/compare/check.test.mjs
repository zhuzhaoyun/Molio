import {test} from 'node:test'
import assert from 'node:assert/strict'
import {readFileSync,rmSync,mkdtempSync,writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {plan,arms,hash,prompt,confirm} from './protocol.mjs'
import {inspectGroup,inspect} from './check.mjs'
import {prepare,run} from './run.mjs'
const archive=JSON.parse(readFileSync(new URL('responses.json',import.meta.url)))
test('fixed pre-meeting packets, same authorship rules, no later approval or earlier output',()=>{
 assert.equal(plan.jobs.length,4)
 assert.equal(arms.all.length,13)
 assert.deepEqual(arms.all.filter(d=>!arms.selected.includes(d)).map(d=>d.id),['E3','E4'])
 for(const job of plan.jobs){
  assert.doesNotMatch(prompt(job.arm),/E14|决议 04|工作记录|最多 20 家|最多再加/)
  assert.ok(job.files.includes('E6')&&job.files.includes('E8')&&job.files.includes('E12'))
 }
 assert.equal(plan.jobs[0].promptSHA,plan.jobs[3].promptSHA)
 assert.equal(plan.jobs[1].promptSHA,plan.jobs[2].promptSHA)
})
test('raw JSON stays untouched, one invalid record is readable but cannot count as structured success',()=>{
 const copy=structuredClone(archive)
 const records=inspectGroup(copy)
 assert.deepEqual(records.map(r=>r.valid),[true,true,true,false])
 assert.deepEqual(records.map(r=>r.exact),[17,10,11,13])
 assert.deepEqual(records[1].missing,['E12'])
 assert.equal(records[1].quotes.find(q=>q.id==='E12').verdict,'仅空白差异')
 assert.throws(()=>JSON.parse(copy.results[3].raw))
 assert.deepEqual(copy,archive)
 const bad={...copy.results[3],raw:'{"quote": "oops'}
 assert.equal(inspect(bad,plan.jobs[3]).state,'解析失败')
 const fake={brief:'[E3]',sales:'draft',evidence:[{id:'E3',quote:'潮汐本期预算上限 60 万元'}]}
 assert.equal(inspect({...copy.results[1],raw:JSON.stringify(fake)},plan.jobs[1]).quotes[0].verdict,'未提供该文件')
 copy.results.reverse()
 assert.throws(()=>inspectGroup(copy))
})
test('prepare offline, cap at four, reject changes and never resend interrupted jobs',async t=>{
 const dir=mkdtempSync(join(tmpdir(),'handoff-test-'))
 t.after(()=>rmSync(dir,{recursive:true,force:true}))
 prepare(dir)
 const keys={GLM_API_KEY:'glm-unit',DEEPSEEK_API_KEY:'deepseek-unit'}
 let calls=0
 const mock=async(url,req)=>{
  const i=calls++,data=JSON.parse(req.body)
  assert.equal(data.messages[0].content,prompt(plan.jobs[i].arm))
  assert.equal(data.max_tokens,2048)
  assert.equal(data.thinking.type,'disabled')
  const checkpoint=JSON.parse(readFileSync(join(dir,'responses.json')))
  assert.equal(checkpoint.results[i].error,'interrupted')
  if(i===2)throw Error('timeout')
  return Response.json({model:data.model,content:[{type:'text',text:'demo'}],stop_reason:'end_turn'})
 }
 await assert.rejects(run(dir,'stale',keys,mock))
 await assert.rejects(run(dir,confirm,{},mock))
 writeFileSync(join(dir,'selected.txt'),'changed')
 await assert.rejects(run(dir,confirm,keys,mock))
 assert.equal(calls,0)
 writeFileSync(join(dir,'selected.txt'),prompt('selected'))
 const results=await run(dir,confirm,keys,mock)
 assert.equal(results[2].error,'transport')
 assert.equal(results[3],null)
 assert.equal(results[0].jobSHA,hash(plan.jobs[0]))
 await assert.rejects(run(dir,confirm,keys,mock))
 assert.equal(calls,3)
 assert.doesNotMatch(JSON.stringify(results),/glm-unit|deepseek-unit/)
})
