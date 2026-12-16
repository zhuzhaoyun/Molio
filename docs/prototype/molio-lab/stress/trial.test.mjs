import {test} from 'node:test'
import assert from 'node:assert/strict'
import {mkdtempSync,readFileSync,rmSync} from 'node:fs'
import {join} from 'node:path'
import {tmpdir} from 'node:os'
import {sha} from '../automation/protocol.mjs'
import {makeTrial,packets,targets} from './trial.mjs'
import {cases} from './cases.mjs'

test('each pair shares the same inputs across providers and changes only the intended condition',()=>{
 const {jobs}=makeTrial().plan
 assert.equal(jobs.length,16)
 assert.equal(new Set(jobs.map(j=>j.target+j.arm)).size,16)
 for(const [n,c] of cases.entries()){
  const [a,b]=c.sides.map((s,i)=>{
   const key=c.id+'-'+i
   const p=packets[key]
   assert.ok(!p.content.includes(s.answer)&&!p.content.includes(s.reason))
   assert.doesNotMatch(p.content,/Codex|交接单正文|E3 预算批复|E4 支出台账|复核标准|参考答案|\/Users\//)
   const pair=jobs.filter(j=>j.arm===key)
   assert.deepEqual(pair.map(j=>j.target),targets)
   assert.equal(pair[0].promptSHA,pair[1].promptSHA)
   return p
  })
  if(!n)assert.equal(a.content.replace('17:59','18:01'),b.content)
  const trim=p=>p.docs.filter(d=>d.id!==['','P2','H1','E14'][n])
  assert.deepEqual(trim(a),trim(b))
 }
 assert.doesNotMatch(packets['missing-1'].content,/E14|最多 20 家|14 家|原件缺失/)
 assert.match(packets['project-1'].content,/潮汐\/上线批复\.md[\s\S]*海风\/上线批复\.md/)
})
test('scope, prompt and token budget are fixed, no retry even on timeout',async t=>{
 for(const scope of ['all','project-missing']){
  const dir=mkdtempSync(join(tmpdir(),'molio-trial-'))
  t.after(()=>rmSync(dir,{recursive:true,force:true}))
  const {plan,prepare,run}=makeTrial(scope)
  prepare(dir)
  const keys={DEEPSEEK_API_KEY:'test-deepseek',GLM_API_KEY:'test-glm'}
  let calls=0
  const send=async(url,req)=>{
   const i=calls++,body=JSON.parse(req.body)
   assert.equal(JSON.parse(readFileSync(join(dir,'responses.json'))).results[i].error,'interrupted')
   assert.equal(body.messages.length,1)
   assert.equal(body.messages[0].content,packets[plan.jobs[i].arm].content)
   assert.equal(body.max_tokens,1024)
   assert.equal(body.thinking.type,'disabled')
   if(scope!=='all'&&i===2)throw new DOMException('timeout','TimeoutError')
   return Response.json({model:body.model,stop_reason:'end_turn',content:[{type:'text',text:'ok'}]})
  }
  assert.equal(plan.jobs.length,scope==='all'?16:8)
  if(scope!=='all')assert.ok(plan.jobs.every(j=>/^(project|missing)-/.test(j.arm)))
  const token=sha(plan).slice(0,16)
  await assert.rejects(run(dir,'stale',keys,send))
  assert.equal(calls,0)
  const results=await run(dir,token,keys,send)
  await assert.rejects(run(dir,token,keys,send))
  assert.equal(calls,scope==='all'?16:3)
  if(scope==='all')assert.ok(results.every(r=>r.raw==='ok'))
  else assert.equal(results[2].error,'timeout')
 }
})
