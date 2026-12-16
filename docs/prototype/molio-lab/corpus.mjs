import {createHash} from 'node:crypto'
import {readFileSync} from 'node:fs'
import assert from 'node:assert/strict'

export function loadCorpus(path){
 const raw=readFileSync(path)
 const blob=createHash('sha1').update('blob '+raw.length+'\0').update(raw).digest('hex')
 assert.equal(blob,'83b2bff92cd08406eb1b41455ce908bc03752061')
 const {chapters}=JSON.parse(raw)
 assert.equal(chapters.length,294)
 const texts=chapters.map((ch,i)=>{
  assert.equal(ch.index,i+1)
  const lines=['# '+ch.title]
  for(const s of ch.segments){
   lines.push('## '+(s.start_time?.original||''))
   for(const t of s.sentences)lines.push(t.original.trim())
  }
  return lines.join('\n\n').split('\n')
 })
 return {blob,texts}
}
