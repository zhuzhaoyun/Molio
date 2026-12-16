import {test} from 'node:test'
import assert from 'node:assert/strict'
import {inspect,audit} from './audit.mjs'
import {makeTrial} from './trial.mjs'
import {sha} from '../automation/protocol.mjs'
const {plan}=makeTrial()
const job=arm=>plan.jobs.find(j=>j.arm===arm)
const answer=(j,raw)=>({jobSHA:sha(j),reported:'deepseek-flash',stop:'end_turn',raw})
test('paths and literal excerpts are checked only against the chosen arm, separately',()=>{
 const raw='海风/上线批复.md “不得对全体客户发上线通知。” 「这一句根本不存在」'
 const both=job('project-1')
 const record=inspect(both,answer(both,raw))
 assert.deepEqual(record.paths,['海风/上线批复.md'])
 assert.deepEqual(record.quotes[0].files,['潮汐/上线批复.md'])
 assert.deepEqual(record.quotes[1].files,[])
 const absent=job('missing-1')
 const missing=inspect(absent,answer(absent,raw))
 assert.deepEqual(missing.paths,[])
 assert.deepEqual(missing.quotes[0].files,[])
 assert.throws(()=>inspect(absent,answer(both,raw)))
})
test('empty, interrupted, truncated or mismatched replies stay distinct from completed replies',()=>{
 const j=job('time-1')
 const r=answer(j,'')
 assert.equal(inspect(j,null).state,'未请求')
 assert.equal(inspect(j,r).state,'空答复')
 assert.equal(inspect(j,{...r,error:'timeout'}).state,'调用异常')
 assert.equal(inspect(j,{...r,raw:'未完',stop:'max_tokens'}).state,'未正常结束')
 assert.equal(inspect(j,{...r,reported:'other'}).state,'模型标识不符')
 assert.throws(()=>audit({planSHA:'changed',results:[]}))
 assert.throws(()=>audit({planSHA:sha(plan),results:[]}))
})
