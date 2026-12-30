import {events} from './chronicle.mjs'
import {digest,protocolSHA,prompts} from './grounding.mjs'

export const key=['温彦博','朱异','朝服','太子太师','布车','褚遂良','少牢','五丈二尺','李叔度','御史中丞']
export const clean=s=>(s.match(/\p{Script=Han}/gu)||[]).join('')
export function references(texts){
 return events.map(({vol,line},i)=>{
  const text=texts[vol-1][line-1]
  if(!text.includes(key[i]))throw Error('Reference does not match corpus')
  return {vol,line,text,answer:key[i],question:prompts[i]}
 })
}
export function gradeRun(raw,refs,packet){
 const lines=raw.trim().split(/\r?\n/).map(row=>row.split('|').map(v=>v.trim()))
 const invalid=lines.some(([n])=>!/^(0[1-9]|10)$/.test(n))
 return refs.map((ref,i)=>{
  const rows=lines.filter(([id])=>Number(id)===i+1)
  const [,answer='',vol='',quote='']=rows[0]||[]
  const format=!invalid&&rows.length===1&&rows[0].length===4&&!!(answer&&vol&&quote)
  const correct=format&&answer===ref.answer
  const volume=format&&vol===String(ref.vol)
  const excerpt=clean(quote)
  const literal=format&&excerpt.length>=6&&excerpt.length<=32&&excerpt.includes(ref.answer)&&clean(ref.text).includes(excerpt)
  const cited=volume&&literal
  const found=packet.materials.some(p=>p.vol===ref.vol&&p.line===ref.line&&p.text.includes(ref.answer))
  const pass=correct&&cited
  const reason=!format?'格式无效':!correct?(answer==='未知'?'未作判断':'答案不符'):pass?'可核验':!volume?(vol==='-'?'缺卷号':'卷号不符'):quote==='-'?'缺引文':'引文不符'
  return {format,answer,vol,quote,correct,volume,literal,cited,found,pass,reason}
 })
}
export const rubricSHA=digest(protocolSHA+JSON.stringify(key)+JSON.stringify(events.map(e=>[e.vol,e.line]))+[clean,references,gradeRun].join(''))
