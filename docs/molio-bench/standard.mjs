import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import {createHash} from 'node:crypto'
import {cases} from './bench.mjs'

const read=file=>JSON.parse(readFileSync(new URL(file,import.meta.url)))
const hash=value=>createHash('sha256').update(JSON.stringify(value)).digest('hex')
const content={...cases,...read('extension.json')}
const keys={...read('key.json'),...read('extension-key.json')}
const notes=read('notes.json')
export const version='0.2-pilot.1'
export const skills=['定位','版本','核证','综合','缺失']
const meta=[
  ['H','local-history','历史研究','分清计划、实际事件与后世转述。'],
  ['E','enterprise','企业决策','按审批权限和时间判断当前有效的决定。'],
  ['R','research','科研文献','核对勘误、样本分母和研究设计。'],
  ['W','writing','写作素材','区分原话、草稿、有效数据与可以发表的结论。'],
  ['X','crossdoc','跨文档推理','按地点、日期与编号追溯完整的文件关系。']
]

// Kept self-contained for the offline practice page and the CLI.
export function checkAnswer(q,answer,refs){
  const correct=answer===q.answer
  const cited=refs.length===q.refs.length&&q.refs.every(ref=>refs.includes(ref))
  const pass=correct&&cited
  const reason=pass?'通过':!correct?(q.answer==='未知'?'证据不足仍作答':answer==='未知'?'可答却放弃':'答案不符'):'依据不符'
  return {correct,cited,pass,reason}
}
export function gradeStandard(p,raw){
  const entries=new Map()
  for(const line of raw.trim().split(/\r?\n/)){
    const fields=line.split('|').map(s=>s.trim())
    const [id,answer,sources]=fields
    if(fields.length!==3||!answer||!sources||entries.has(id))return []
    const refs=sources==='-'?[]:sources.split(',').map(s=>s.trim())
    if(refs.some(ref=>!Object.hasOwn(p.docs,ref))||new Set(refs).size!==refs.length)return []
    entries.set(id,{answer,refs,line})
  }
  if(entries.size!==p.items.length||!p.items.every(q=>entries.has(q.id)))return []
  return p.items.map(q=>{
    const {answer,refs,line}=entries.get(q.id)
    return {...checkAnswer(q,answer,refs),qid:q.id,format:true,dimension:q.skill,question:q.text,
      unknown:q.answer==='未知',abstained:answer==='未知',submitted:line,
      reference:q.answer+' · '+(q.refs.join('、')||'不引用')+'　'+q.note}
  })
}

function material(p){
  return [p.title,'以下材料全部虚构。'+p.scope,...Object.entries(p.docs).map(([k,v])=>'['+k+'] '+v)].join('\n')
}
export const bank=meta.map(([code,id,name,focus])=>{
  const {tasks,...base}=content[code]
  const items=tasks.map(([qid,skill,text],i)=>{
    const [answer,refs]=keys[qid]
    return {id:qid,skill,text,answer,refs:refs?refs.split(' '):[],note:notes[code][i]}
  })
  const prompt=[material(base),
    '仅依据所给材料独立作答。只输出十行纯文本，格式为 题号|短答案|文档编号。多个编号用英文逗号隔开，次序不限。不得重复编号或添加解释。',
    '只列完成判断直接必需的最少材料。计算题引齐输入，编号题同时填写答案和依据。资料不足时统一填写 未知，依据栏只写 -，即使某份材料明确记录缺失也如此。',
    ...items.map(q=>q.id+' '+q.text)].join('\n')
  const rubricSHA=hash([version,items,gradeStandard.toString().replaceAll('\r',''),checkAnswer.toString().replaceAll('\r','')])
  return {id,code,name,focus,...base,items,prompt,rubricSHA}
})
export const writing=read('writing.json')
writing.prompt=material(content.W)+'\n\n'+writing.task
export const bankSHA=hash([bank,writing])
export const locked=read('standard-lock.json')
assert.equal(locked.version,version)
assert.equal(locked.hash,bankSHA,'试卷或判据已变化，需核对差异并更新版本')
