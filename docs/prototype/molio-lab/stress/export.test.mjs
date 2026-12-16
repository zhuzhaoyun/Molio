import {test} from 'node:test'
import assert from 'node:assert/strict'
import {readFileSync,mkdtempSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {fileURLToPath} from 'node:url'
import {execFileSync} from 'node:child_process'
import {createRequire} from 'node:module'
const {unzipSync,strFromU8}=createRequire(new URL('../../../../apps/web/package.json',import.meta.url))('fflate')

test('portable offline package has an ASCII guide filename and exact trial assets',t=>{
 const dir=mkdtempSync(join(tmpdir(),'lab-export-'))
 t.after(()=>rmSync(dir,{recursive:true,force:true}))
 execFileSync(process.execPath,[fileURLToPath(new URL('../preview-site.mjs',import.meta.url)),dir])
 const entries=unzipSync(readFileSync(join(dir,'Molio-Lab.zip')))
 for(const path of Object.keys(entries))assert.match(path,/^[a-zA-Z0-9./_-]+$/)
 for(const [name,src] of [['README.md','../官网试验.md'],['responses.json','responses.json'],['lab/trial.html','../../../../apps/landing-page/lab/trial.html']]){
  assert.ok(strFromU8(entries[name])===readFileSync(new URL(src,import.meta.url),'utf8').replaceAll('\r\n','\n'),name)
 }
})
