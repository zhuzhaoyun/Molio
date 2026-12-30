// Execute with node field/run.mjs <path to pinned data.json> [--check].
// No calls to a model, daemon or personal vault.
import assert from 'node:assert/strict'
import {readFileSync,writeFileSync} from 'node:fs'
import {execFileSync} from 'node:child_process'
import {fileURLToPath} from 'node:url'
import {setup,read,find,write} from './vault.mjs'
import {cards,keys,files,lookups,notes} from './story.mjs'
import {digest} from '../grounding.mjs'

const path=new URL('./record.json',import.meta.url)
const {dir,blob}=await setup(process.argv[2])
const search=[]
for(const term of keys){
 const paths=await find(term)
 search.push({term,volumes:paths.map(p=>Number(p.slice(1,4))).sort((a,b)=>a-b)})
}
const volSet=term=>search.find(s=>s.term===term).volumes
const evidence=[]
for(const c of cards){
 assert.ok(volSet('魏徵').includes(c.vol))
 const lines=(await read(c.vol)).split('\n')
 const text=lines[c.line-1]
 assert.ok(text.includes(c.quote),c.label)
 assert.ok(lines.slice(0,c.line).findLast(l=>l.startsWith('## ')).includes(String(c.year)))
 evidence.push({...c,text})
}
const content=notes(evidence,blob)
const names=Object.keys(content)
const saved=names.map(name=>({name,sha:digest(content[name])}))
for(const md of Object.values(content)){
 for(const [,target] of md.matchAll(/\[\[(.*?)\]\]/g))assert.ok(names.includes(target+'.md'),target)
}
const before=await Promise.all(lookups.map(q=>find(q)))
assert.deepEqual(before,[[],[]])
const save=async name=>write('研究/'+name,content[name])
const reopen=i=>JSON.parse(execFileSync(process.execPath,[fileURLToPath(new URL('reopen.mjs',import.meta.url)),String(i)],{encoding:'utf8',env:{...process.env,MOLIO_DATA_DIR:dir}}))
await save(files[0])
const initial=reopen(0)
assert.ok(initial.hits.includes('研究/'+files[0]))
assert.equal(initial.sha,digest(content[files[0]]))
assert.ok(initial.body.includes('复立所制碑'))
// Search again after the first report exists. Do not accept the report itself as evidence.
const followHits=await find('谏征高丽')
assert.deepEqual(followHits,['卷197.md'])
const passage=(await read(followHits[0])).split('\n')[90]
assert.equal(passage,evidence.find(c=>c.id==='warn').text)
for(const name of names)if(name!==files[0])await save(name)
const reuse=lookups.map((term,i)=>{
 const {hits,sha}=reopen(i)
 assert.equal(sha,digest(content[files[i]]))
 assert.ok(hits.includes('研究/'+files[i]))
 return {term,before:before[i],after:hits,opened:files[i],sha}
})
const result={blob,volumes:294,search,evidence,saved,reuse,followHits,initial:initial.hits}
if(process.argv.includes('--check'))assert.deepEqual(result,JSON.parse(readFileSync(path)))
else writeFileSync(path,JSON.stringify(result,null,2)+'\n')
console.log(dir,search.map(r=>[r.term,r.volumes.length]),names.length,reuse.map(r=>[r.term,r.before.length,r.after.length,r.opened]))
