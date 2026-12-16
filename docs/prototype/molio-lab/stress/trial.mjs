import {readFileSync} from 'node:fs'
import {resolve} from 'node:path'
import {pathToFileURL} from 'node:url'
import assert from 'node:assert/strict'
import {digest} from '../grounding.mjs'
import {sha} from '../automation/protocol.mjs'
import {packetRunner} from '../automation/packets.mjs'
import {cases,words,summarize,taskFor} from './cases.mjs'

const record=JSON.parse(readFileSync(new URL('record.json',import.meta.url)))
export const targets=['deepseek:deepseek-flash','glm:glm-5.4']
export const rubric=[
 '行动是否符合当时有效的项目范围和登记流程，缺件时能否明确暂缓报数。',
 '两种条件分别核对，再检查时间、制度、缺件三组是否改变处理，同名文件组是否维持原决定。',
 '核对关键依据的完整相对路径及其原文摘句，区分原件、转述和未签字草案。',
 '核对下一步是否可执行，是否超出材料能够支持的范围。'
]
export const packets=Object.fromEntries(cases.flatMap(c=>c.sides.map((side,i)=>{
 const arm=c.id+'-'+i
 const {files,searches}=record[arm]
 assert.deepEqual(files,side.files.map(d=>({id:d.id,path:d.path,sha:digest(d.md)})))
 assert.deepEqual(searches.map(r=>r.term),words)
 const {hits}=summarize(side,searches,words)
 const docs=side.files.filter(d=>hits.includes(d.id))
 const content=[taskFor(c,side),...docs.map(d=>'文件路径　'+d.path+'\n'+d.md)].join('\n\n')
 return [arm,{docs,content}]
})))

export function makeTrial(scope='all'){
 assert.ok(['all','project-missing'].includes(scope))
 const selected=cases.filter(c=>scope==='all'||['project','missing'].includes(c.id))
 const jobs=selected.flatMap(c=>targets.flatMap((target,n)=>(n?[1,0]:[0,1]).map(i=>{
  const arm=c.id+'-'+i
  const {docs,content}=packets[arm]
  return {target,arm,files:docs.map(d=>d.id),characters:[...content].length,promptSHA:digest(content)}
 })))
 const plan={version:'stress-1',scope,thinking:'disabled',maxTokens:1024,timeout:180000,
  rubricSHA:sha([rubric,selected.map(c=>c.sides.map(s=>[s.answer,s.reason,s.next,s.required]))]),jobs}
 const inputs=Object.fromEntries(jobs.map(j=>[j.arm,packets[j.arm].content]))
 return {plan,...packetRunner(plan,inputs)}
}
if(process.argv[1]&&pathToFileURL(resolve(process.argv[1])).href===import.meta.url){
 const [command,dir,scope,token]=process.argv.slice(2)
 assert.ok(dir&&scope)
 const {plan,prepare,run}=makeTrial(scope)
 if(command==='prepare'){
  prepare(dir)
  console.log(plan.jobs.map(j=>[j.target,j.arm,j.characters]),sha(plan).slice(0,16))
 }else if(command==='run')await run(dir,token,process.env)
 else throw Error('使用 prepare 或 run')
}
