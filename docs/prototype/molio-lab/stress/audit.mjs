import assert from 'node:assert/strict'
import {sha} from '../automation/protocol.mjs'
import {makeTrial,packets} from './trial.mjs'

// Report literal text occurrences separately from editorial interpretation.
export function inspect(job,outcome){
 const {docs}=packets[job.arm]
 if(!outcome)return {state:'未请求'}
 assert.equal(outcome.jobSHA,sha(job),'答复未对应到原输入')
 if(outcome.error)return {state:'调用异常',error:outcome.error}
 if(outcome.reported!==job.target.split(':')[1])return {state:'模型标识不符'}
 const {raw}=outcome
 assert.equal(typeof raw,'string')
 const paths=docs.filter(d=>raw.includes(d.path)).map(d=>d.path)
 const snippets=[...raw.matchAll(/“([^”\n]{6,})”|「([^」\n]{6,})」|"([^"\n]{6,})"/gu)]
 const quotes=snippets.map(match=>{
  const text=match[1]||match[2]||match[3]
  return {text,files:docs.filter(d=>d.md.includes(text)).map(d=>d.path)}
 })
 const state=outcome.stop!=='end_turn'?'未正常结束':raw.trim()?'已返回':'空答复'
 return {state,paths,quotes}
}
export function audit(group,scope='all'){
 const {plan}=makeTrial(scope)
 assert.equal(group.planSHA,sha(plan),'运行计划已改变，请勿沿用这份答复')
 assert.equal(group.results.length,plan.jobs.length)
 return plan.jobs.map((job,i)=>{
  const result=group.results[i]
  return {target:job.target,arm:job.arm,...inspect(job,result),result}
 })
}
