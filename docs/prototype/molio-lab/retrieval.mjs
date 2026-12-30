// Compare actual daemon search modes on only the original volumes. All targets
// and query pairs are fixed before indexing. No topical notes or generated answers.
import {mkdtempSync, readFileSync, writeFileSync, mkdirSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {createHash} from 'node:crypto'
import assert from 'node:assert/strict'
import {loadCorpus} from './corpus.mjs'
import {events} from './chronicle.mjs'
import {openDatabase} from '../../../apps/daemon/dist/src/core/db.js'
import {searchVaultFiles, ensureVaultIndexed} from '../../../apps/daemon/dist/src/core/vault-search.js'
import {TransformersEmbedder, vecBuildVault, createVecSide, chunkText, CHUNK_CHARS, MAX_VEC_CHUNKS} from '../../../apps/daemon/dist/src/core/vault-vec.js'
import {isVecModelPresent,vecModelsRoot} from '../../../apps/daemon/dist/src/core/vec-preload.js'

const probes=[
 ['君臣同体','魏徵被指偏袒亲戚后怎样回应'],
 ['兼听则明','魏徵怎样劝皇帝听取不同意见'],
 ['今魏徵直','长孙皇后为何穿朝服向太宗道贺'],
 ['忠直无逾魏徵','谁去辅导太子打消了储位疑虑'],
 ['上自制碑文','唐太宗为魏徵亲笔写碑'],
 ['上始疑徵阿党','唐太宗为什么怀疑魏徵结党'],
 ['复立所制碑','太宗后悔远行后恢复了魏徵的碑'],
 ['文德皇后亦赏之','谁用公主嫁妆的旧事劝阻皇亲厚葬'],
 ['魏徵好直谏','李晟效法哪位谏臣'],
 ['故敢效魏徵','郑元弼怎样劝说闽主放过刘赞']
]
const sha=data=>createHash('sha256').update(data).digest('hex')
const {blob,texts}=loadCorpus(process.argv[2])
assert.equal(probes.length,events.length)
const root=mkdtempSync(join(tmpdir(),'lab-retrieval-'))
const vault=join(root,'volumes')
mkdirSync(vault)
const split=process.argv.includes('--split')
const files=new Map()
const covered=events.map(()=>false)
function partition(md){
 const parts=[]
 let cur=''
 for(const paragraph of md.match(/[^\n]+(?:\n+|$)/g)){
  if(cur && cur.length+paragraph.length>1200){parts.push(cur);cur=''}
  cur+=paragraph
  while(cur.length>1200){
   const end=/[\ud800-\udbff]/.test(cur[1199])?1199:1200
   parts.push(cur.slice(0,end))
   cur=cur.slice(end)
  }
 }
 if(cur)parts.push(cur)
 assert.equal(parts.join(''),md)
 return parts
}
for(const [i,lines] of texts.entries()){
 const vol=i+1
 const md=lines.join('\n')
 events.forEach((e,j)=>{
   if(e.vol!==vol)return
   assert.ok(md.split('\n')[e.line-1].includes(probes[j][0]))
   assert.ok(!md.includes(probes[j][1]))
 })
 const parts=split?partition(md):[md]
 for(const [j,part] of parts.entries()){
  const file='卷'+String(vol).padStart(3,'0')+(split?'-'+String(j+1).padStart(3,'0'):'')+'.md'
  files.set(file,part)
  writeFileSync(join(vault,file),part)
  events.forEach((e,k)=>{
   if(vol===e.vol && part.includes(e.quote))covered[k]=chunkText(part).join('').includes(e.quote)
  })
 }
}
assert.ok(isVecModelPresent(),'Install the local Molio vector model before running this script')
const id='lab-retrieval'
const db=openDatabase(root)
const embedder=new TransformersEmbedder()
const model=embedder.modelId
const modelSHA=sha(readFileSync(join(vecModelsRoot(),model,'onnx/model_quantized.onnx')))
const started=new Date().toISOString()
const config={covered,blob,model,modelSHA,probesSHA:sha(JSON.stringify(probes)),chunkChars:CHUNK_CHARS,maxChunks:MAX_VEC_CHUNKS,started}
console.log('Experiment plan',config)
try{
 db.prepare('INSERT INTO vaults (id,name,path,created_at) VALUES (?,?,?,?)').run(id,'通鉴',vault,Date.now())
 await ensureVaultIndexed(db,id,vault)
 const indexed=db.prepare('SELECT COUNT(*) AS n FROM vault_files_state WHERE vault_id=?').get(id).n
 assert.equal(indexed,files.size)
 const built=await vecBuildVault(db,id,vault,embedder)
 assert.equal(built.indexed,indexed)
 const vec=createVecSide(db,id,vault,embedder)
 const rows=[]
 for(const [idx,queries] of probes.entries()){
  const target=events[idx].vol
  for(const [kind,query] of queries.entries()){
   const result={idx,target,kind,query}
   for(const mode of ['fts','hybrid']){
    let ready=false
    const checked={async search(q,n){const found=await vec.search(q,n);ready=found.available;return found}}
    const {results}=await searchVaultFiles(db,id,vault,query,5,mode==='fts'?{}:{vec:checked})
    if(mode==='hybrid')assert.ok(ready)
    result[mode]=results.map(r=>Number(r.fileName.slice(1,4)))
    result[mode+'Files']=results.map(r=>r.fileName)
    result[mode+'Evidence']=results.findIndex((r,j)=>result[mode][j]===target && files.get(r.fileName).includes(events[idx].quote))+1
   }
   rows.push(result)
   console.log(query,target,result.fts,result.hybrid)
  }
 }
 const output={...config,indexed,rows,finished:new Date().toISOString()}
 const out=new URL(split?'retrieval-split.json':'retrieval-run.json',import.meta.url)
 if(process.argv.includes('--check')){
  const original=JSON.parse(readFileSync(out))
  for(const key of ['modelSHA','blob','probesSHA','indexed','chunkChars','maxChunks'])assert.equal(output[key],original[key])
  assert.equal(original.rows.length,rows.length)
  for(const [i,row] of original.rows.entries()){
   for(const k of Object.keys(row))assert.deepEqual(rows[i][k],row[k])
  }
  console.log('Recorded results reproduced')
 }else writeFileSync(out,JSON.stringify(output,null,2)+'\n')
}finally{
 db.close()
 await embedder.dispose()
}
