// Usage: node research.mjs /path/to/public/data.json
// No model API, external service or connection to the user's registered vaults.
import {readFileSync,writeFileSync,mkdtempSync,mkdirSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {createHash} from 'node:crypto'
import assert from 'node:assert/strict'
import {offlineSearch,offlineReadFile,offlineWriteFile,offlineGetTree} from '../../../apps/cli/dist/src/local-fallback.js'

const raw=readFileSync(process.argv[2])
const blob=createHash('sha1').update('blob '+raw.length+'\0').update(raw).digest('hex')
assert.equal(blob,'83b2bff92cd08406eb1b41455ce908bc03752061','Source revision changed. Recheck the passages before building.')
const {chapters}=JSON.parse(raw)
const dir=mkdtempSync(join(tmpdir(),'molio-zztj-'))
process.env.MOLIO_DATA_DIR=dir
const id='chronicle',vault=join(dir,'通鉴实验库')
mkdirSync(vault)
writeFileSync(join(dir,'vaults.json'),JSON.stringify({vaults:[{id,name:'通鉴实验库',path:vault}],activeVaultId:id}))
assert.equal(chapters.length,294)
const name=n=>'卷'+String(n).padStart(3,'0')+'.md'
let chars=0
for(const [i,ch] of chapters.entries()){
 assert.equal(ch.index,i+1)
 const lines=['# '+ch.title]
 for(const s of ch.segments){
  lines.push('## '+(s.start_time?.original||''))
  for(const t of s.sentences){
   const text=t.original.trim()
   chars+=[...text.matchAll(/\p{Script=Han}/gu)].length
   lines.push(text)
  }
 }
 const md=lines.join('\n\n')
 assert.ok(Buffer.byteLength(md)<1024*1024 && md.length>1000)
 await offlineWriteFile(id,name(ch.index),md)
}
const volumes=(await offlineGetTree(id)).length
assert.equal(volumes,294)
const hits={}
for(const term of ['魏征','魏徵','魏公','叔玉','田舍翁','踣所撰碑','复立所制碑','褚遂良','杜正伦','侯君集']){
 const result=await offlineSearch(id,term,100)
 assert.equal(result.truncated,false)
 hits[term]=result.results.map(r=>Number(r.filePath.slice(1,4))).sort((a,b)=>a-b)
}
const volumesRead=[...new Set(Object.values(hits).flat())].sort((a,b)=>a-b)
const contents={}
for(const v of volumesRead)contents[v]=(await offlineReadFile(id,name(v))).content
const stats={blob,volumes,chars,hits,volumesRead}
console.log(vault,JSON.stringify(stats))
writeFileSync(join(dir,'hits.json'),JSON.stringify(contents))
writeFileSync(join(dir,'stats.json'),JSON.stringify(stats))
import {events,notes} from './chronicle.mjs'
for(const e of events){
 const lines=contents[e.vol].split('\n')
 assert.ok(lines[e.line-1].includes(e.quote),e.label)
 assert.ok(lines.slice(0,e.line).findLast(x=>x.startsWith('## ')).includes(String(e.year)))
}
assert.equal(new Set(events.map(e=>e.vol)).size,8)
assert.ok(contents[111].includes('魏征虏将军'))
assert.ok(contents[197].includes('尚玉')&&contents[283].includes('产魏徵'))
const files=notes(stats)
for(const [path,md] of Object.entries(files)){
 for(const match of md.matchAll(/\[\[(.*?)\]\]/g))assert.ok(files[match[1]+'.md'])
 await offlineWriteFile(id,'专题/'+path,md)
 assert.equal((await offlineReadFile(id,'专题/'+path)).content,md)
}
writeFileSync(new URL('chronicle-run.json',import.meta.url),JSON.stringify(stats,null,2)+'\n')
writeFileSync(join(dir,'notes.json'),JSON.stringify(files))
console.log('Excerpts verified:',events.length,'Notes written and read back:',Object.keys(files).length)
