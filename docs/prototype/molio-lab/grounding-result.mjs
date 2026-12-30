import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import {digest,protocol,protocolSHA,makePrompt,prompts} from './grounding.mjs'
import {gradeRun,key,rubricSHA} from './grounding-grade.mjs'
import {events} from './chronicle.mjs'

const read=name=>JSON.parse(readFileSync(new URL(name,import.meta.url)))
const position=p=>[p.vol,p.line,p.start].join('-')
export function groundingResult(){
 const ctx=read('grounding-context.json')
 const {refs,runs,supplement}=read('grounding-run.json')
 assert.equal(ctx.protocolSHA,protocolSHA)
 assert.equal(runs.length,protocol.conditions.length)
 assert.equal(ctx.rows.length,prompts.length)
 assert.equal(refs.length,prompts.length)
 refs.forEach(({question,vol,line,answer,text},i)=>{
  assert.equal(question,prompts[i])
  assert.equal(vol,events[i].vol)
  assert.equal(line,events[i].line)
  assert.equal(answer,key[i])
  assert.ok(text.includes(answer)&&text.includes(events[i].quote))
 })
 function processBatch(run,k,config){
  const packet=ctx.packets[k]
  const prompt=makePrompt(packet.materials)
  assert.equal(packet.sha,digest(prompt))
  assert.equal(run.i,k)
  assert.equal(run.paperSHA,packet.sha)
  assert.equal(run.rubricSHA,rubricSHA)
  assert.equal(run.max_tokens,config.max_tokens)
  assert.equal(run.model,config.model)
  if(run.status===200)assert.equal(run.reported,run.model)
  const picked=ctx.rows.map(row=>row.passages[k])
  assert.ok(picked.every(pair=>pair.length<3&&pair.every(p=>p.text.length<=350)))
  assert.deepEqual(new Map(packet.materials.map(p=>[position(p),p.text])),new Map(picked.flat().map(p=>[position(p),p.text])))
  const rows=gradeRun(run.raw||'',refs,packet).map((result,i)=>{
   const via=picked.flatMap((pair,j)=>pair.some(p=>p.vol===refs[i].vol&&p.line===refs[i].line&&p.text.includes(refs[i].answer))?[j]:[])
   assert.equal(!!via.length,result.found)
   return {...result,via,direct:via.includes(i)}
  })
  const count=field=>rows.filter(r=>r[field]).length
  const totals=Object.fromEntries(['format','correct','volume','cited','direct','found','pass'].map(f=>[f,count(f)]))
  const complete=run.stop==='end_turn'&&totals.format===refs.length
  const status=complete?'已交卷':run.stop==='max_tokens'?'输出截断':run.status===200?'格式无效':'请求失败'
  return {name:protocol.conditions[k],run,prompt,rows,totals,complete,status}
 }
 const original=runs.map((run,k)=>processBatch(run,k,protocol))
 if(supplement)assert.equal(supplement.runs.length,3)
 const batches=supplement?supplement.runs.map((run,k)=>processBatch(run,k,supplement.config)):original
 return {protocol,protocolSHA,rubricSHA,blob:ctx.blob,model:ctx.model,modelSHA:ctx.modelSHA,refs,batches,first:supplement?original:[],extra:supplement?.config,search:ctx.rows}
}
