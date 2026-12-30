import {test} from 'node:test'
import assert from 'node:assert/strict'
import {mkdtempSync,readFileSync,rmSync,writeFileSync,existsSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {spawnSync} from 'node:child_process'
import {fileURLToPath} from 'node:url'
import {makePlan,evaluate,compare,replay,stability,promptFor} from './protocol.mjs'
import {execute,prepare,readGroup,confirmation} from './runner.mjs'
import {emit} from './report.mjs'
import {stage} from './stage.mjs'

function temp(t) {
  const dir=mkdtempSync(join(tmpdir(),'molio-lab-'))
  t.after(()=>rmSync(dir,{recursive:true,force:true}))
  return dir
}
const models=['deepseek:deepseek-flash','glm:glm-5.4']
const env={DEEPSEEK_API_KEY:'test-key-1',GLM_API_KEY:'test-key-2'}
const raw=replay()[0].results[0].raw
const response=(model,overrides={})=>Response.json({
  model,stop_reason:'end_turn',content:[{type:'thinking',thinking:'PRIVATE'},{type:'text',text:raw}],
  usage:{input_tokens:50,output_tokens:42},...overrides
})

test('replay regrades eleven original requests, excluding truncation and isolating budgets',()=>{
  const groups=replay()
  const all=groups.map(evaluate)
  assert.deepEqual(all.map(rows=>rows.map(r=>r.totals?.pass??null)),[[10,null],[9,10,9],[null,null,6],[3,4,7]])
  assert.deepEqual(all[3][2].rows[7].via,[3])
  assert.deepEqual([all[3][2].totals.direct,all[3][2].totals.found],[6,7])
  assert.deepEqual(compare(all[0]),[])
  assert.deepEqual(compare(all[2]),[])
  const delta=compare(all[3]).at(-1)
  assert.deepEqual(delta.gain,[1,6,7,8,9,10])
  assert.deepEqual(delta.loss,[4,5])
  const equal=compare(all[1]).find(p=>p.from.startsWith('deepseek')&&p.to.startsWith('glm-5.4'))
  const versions=compare(all[1]).find(p=>p.from.startsWith('glm-5.3')&&p.to.startsWith('glm-5.4'))
  assert.deepEqual(versions.loss,[6])
  assert.deepEqual([equal.gain,equal.loss],[[2],[6]])
})

test('repeat order, valid denominators, multiple rounds and redacted transport',async t=>{
  const dir=temp(t)
  const plan=makePlan({models,rounds:3,suite:'evidence',thinking:'disabled',maxTokens:2048})
  assert.deepEqual(plan.jobs.map(j=>j.target),[models[0],models[1],models[1],models[0],models[0],models[1]])
  prepare(dir,plan)
  const calls=[]
  const send=async(url,init)=>{
    const req=JSON.parse(init.body)
    assert.equal(init.redirect,'error')
    assert.ok(url.startsWith(req.model==='glm-5.4'?'https://open.bigmodel.cn/api/anthropic/':'https://api.deepseek.com/anthropic/'))
    assert.equal(init.headers.authorization,'Bearer '+(req.model==='glm-5.4'?env.GLM_API_KEY:env.DEEPSEEK_API_KEY))
    assert.equal(init.signal.aborted,false)
    assert.deepEqual(req,{model:req.model,max_tokens:2048,thinking:{type:'disabled'},messages:[{role:'user',content:promptFor('evidence')}]})
    assert.equal(readGroup(dir).results[calls.length].error,'interrupted')
    calls.push(req)
    return response(req.model,calls.length===2?{stop_reason:'max_tokens'}:{})
  }
  const group=await execute(dir,confirmation(plan),{send,env})
  const runs=evaluate(group)
  assert.equal(calls.length,6)
  assert.deepEqual(group,readGroup(dir))
  assert.equal(runs[1].status,'输出截断')
  assert.ok(compare(runs).every(p=>p.from.startsWith('deepseek')&&p.to.startsWith('glm-5.4')))
  const stable=stability(runs,3)
  assert.equal(stable[0].always,10)
  assert.equal(stable[1].always,null)
  assert.equal(stable[1].complete,2)
  emit(dir,[group])
  for(const name of ['responses.json','report.json','report.html'])assert.doesNotMatch(readFileSync(join(dir,name),'utf8'),/test-key|PRIVATE|Bearer/)
  await assert.rejects(execute(dir,confirmation(plan),{send,env}),/已执行/)
  assert.equal(calls.length,6)
})

test('reject a revised prompt, invalid settings, missing key or stale confirmation before any send',async t=>{
  const plan=makePlan({models})
  assert.equal(plan.jobs.length,8)
  const dir=temp(t)
  prepare(dir,plan)
  let calls=0
  const send=()=>{calls++}
  await assert.rejects(execute(dir,'bad',{send,env}))
  await assert.rejects(execute(dir,confirmation(plan),{send,env:{GLM_API_KEY:'only-one'}}))
  assert.throws(()=>makePlan({models,rounds:4}))
  assert.throws(()=>makePlan({models:['custom:other']}))
  plan.jobs[0].paperSHA='other'
  writeFileSync(join(dir,'plan.json'),JSON.stringify(plan))
  await assert.rejects(execute(dir,confirmation(plan),{send,env}),/冻结/)
  assert.equal(calls,0)
})

test('timeout, rate limit, transport errors and wrong models stop the queue without automatic retries',async t=>{
  const tests=[
    [()=>{throw new DOMException('timeout','TimeoutError')},'超时'],
    [()=>new Response('test-key-1',{status:429}),'请求失败'],
    [()=>{throw Error('test-key-1')},'请求失败'],
    [()=>response('different'),'返回模型不符']
  ]
  for(const [reply,status] of tests){
    const dir=temp(t)
    const plan=makePlan({models,suite:'history'})
    prepare(dir,plan)
    let calls=0
    const group=await execute(dir,confirmation(plan),{env,send:()=>{calls++;return reply()}})
    assert.deepEqual(evaluate(group).map(r=>r.status),[status,...Array(5).fill('未发出')])
    assert.equal(calls,1)
    assert.doesNotMatch(JSON.stringify(group),/test-key/)
  }
})

test('staging regrades records, escapes model text and never overwrites a changed snapshot',t=>{
  const dir=temp(t),dest=join(dir,'site')
  const groups=replay()
  const result=groups[1].results[0]
  result.raw='<script>alert(1)</script>'
  const analysis=emit(dir,groups)
  assert.equal(analysis[1].runs[0].status,'格式无效')
  assert.equal(analysis[1].runs[0].totals,null)
  const id='2026-12-15-test'
  assert.throws(()=>stage(dir,'../test',dest))
  const path=stage(dir,id,dest)
  const html=readFileSync(path,'utf8')
  assert.doesNotMatch(html,/<script>/)
  assert.match(html,/&lt;script&gt;/)
  assert.equal(stage(dir,id,dest),path)
  result.raw=raw
  emit(dir,groups)
  assert.throws(()=>stage(dir,id,dest),/已有不同内容/)
  const file=join(dir,'report.json')
  const record=JSON.parse(readFileSync(file))
  const changed=structuredClone(record)
  changed.groups[0].results[0].ms+=1
  writeFileSync(file,JSON.stringify(changed))
  assert.throws(()=>stage(dir,'2026-12-16-test',dest),/重算/)
  record.analysis[0].runs[0].totals.pass=100
  writeFileSync(file,JSON.stringify(record))
  assert.throws(()=>stage(dir,'2026-12-16-test',dest),/重算/)
  assert.equal(readFileSync(path,'utf8'),html)
})

test('command line plan performs no calls and report displays all unissued jobs',t=>{
  const dir=temp(t)
  const cli=fileURLToPath(new URL('../lab.mjs',import.meta.url))
  const run=(cmd,...args)=>spawnSync(process.execPath,[cli,cmd,'--out',dir,...args],{encoding:'utf8',env:{}})
  assert.equal(run('plan','--models',models.join(','),'--rounds','3').status,0)
  assert.equal(readGroup(dir).results.length,24)
  assert.equal(run('report').status,2)
  assert.equal(existsSync(join(dir,'responses.json')),false)
  assert.equal(existsSync(join(dir,'started')),false)
})
