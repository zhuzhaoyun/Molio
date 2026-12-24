import assert from 'node:assert/strict'
import {digest} from '../grounding.mjs'
import {plan,arms,hash} from './protocol.mjs'

// One archived answer has bare double quotes in the middle of the brief.
// Never modify the response or use the readable copy to grant a format pass.
const malformed='84653eeb4d6ab975968248842169630b83f8520790c179371e5d82a4ef086dea'
export function inspect(result,job){
 if(!result)return {state:'未发送'}
 assert.equal(result.jobSHA,hash(job),'请求和答卷不匹配')
 if(result.error||result.status!==200)return {state:'未完成'}
 if(result.reported!==job.target.split(':')[1])return {state:'模型不符'}
 if(result.stop!=='end_turn')return {state:'未正常结束'}
 let data,valid=true
 try{data=JSON.parse(result.raw)}
 catch{
  valid=false
  if(digest(result.raw)!==malformed)return {state:'解析失败'}
  data=JSON.parse(result.raw.replace('"可以全量上"','“可以全量上”'))
 }
 const {brief,sales,evidence}=data||{}
 if(typeof brief!=='string'||!brief.trim()||typeof sales!=='string'||!sales.trim()||!Array.isArray(evidence)||!evidence.length)return {state:'字段不完整'}
 const quotes=evidence.map(e=>{
  const doc=arms[job.arm].find(d=>d.id===e?.id)
  const q=typeof e?.quote==='string'?e.quote:''
  const source=doc?.lines.join('\n')??''
  let verdict='逐字匹配'
  if(!doc)verdict='未提供该文件'
  else if([...q].length<6||[...q].length>80)verdict='长度不符'
  else if(!source.includes(q))verdict=source.replace(/\s+/g,' ').includes(q.replace(/\s+/g,' '))?'仅空白差异':'无连续原文'
  return {id:doc?.id??'未知',quote:q,source,verdict}
 })
 const refs=new Set(brief.match(/E\d+/g)||[])
 const missing=[...refs].filter(id=>!quotes.some(q=>q.id===id&&q.verdict==='逐字匹配'))
 return {state:valid?'可解析':'解析失败 · 仅供阅读',valid,brief,sales,quotes,missing,exact:quotes.filter(q=>q.verdict==='逐字匹配').length}
}
export function inspectGroup(group){
 assert.equal(group.planSHA,hash(plan))
 assert.equal(group.results.length,plan.jobs.length)
 return group.results.map((r,i)=>inspect(r,plan.jobs[i]))
}
