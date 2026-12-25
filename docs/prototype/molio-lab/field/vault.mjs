import {mkdtempSync,mkdirSync,writeFileSync} from 'node:fs'
import {join} from 'node:path'
import {tmpdir} from 'node:os'
import assert from 'node:assert/strict'
import {loadCorpus} from '../corpus.mjs'
import {offlineSearch,offlineReadFile,offlineWriteFile,offlineGetTree} from '../../../../apps/cli/dist/src/local-fallback.js'

const id='chronicle-field'
const filename=n=>'卷'+String(n).padStart(3,'0')+'.md'
export async function setup(source){
 const {texts,blob}=loadCorpus(source)
 const dir=mkdtempSync(join(tmpdir(),'molio-field-'))
 const path=join(dir,'通鉴研究库')
 mkdirSync(path)
 writeFileSync(join(dir,'vaults.json'),JSON.stringify({vaults:[{id,path,name:'通鉴研究库'}],activeVaultId:id}))
 process.env.MOLIO_DATA_DIR=dir
 for(const [i,lines] of texts.entries()){
  const text=lines.join('\n')
  assert.ok(Buffer.byteLength(text)<1048576)
  await offlineWriteFile(id,filename(i+1),text)
 }
 assert.equal((await offlineGetTree(id)).length,294)
 return {blob,dir}
}
export async function find(query){
 const {results,truncated}=await offlineSearch(id,query,100)
 assert.equal(truncated,false)
 return results.map(r=>r.filePath).sort()
}
export async function read(item){
 return (await offlineReadFile(id,typeof item==='number'?filename(item):item)).content
}
export async function write(path,body){
 await offlineWriteFile(id,path,body)
 assert.equal(await read(path),body)
}
