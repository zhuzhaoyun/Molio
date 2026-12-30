import assert from 'node:assert/strict'
import {offlineSearch,offlineReadFile,offlineWriteFile} from '../../../../apps/cli/dist/src/local-fallback.js'
const id='writing'
export const read=async path=>(await offlineReadFile(id,path)).content
export async function save(path,md){
 await offlineWriteFile(id,path,md)
 assert.equal(await read(path),md)
}
export async function find(term){
 const {results,truncated}=await offlineSearch(id,term,100)
 assert.equal(truncated,false)
 return results.map(r=>r.filePath).sort()
}
