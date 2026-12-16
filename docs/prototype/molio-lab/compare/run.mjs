import {readFileSync,writeFileSync,mkdirSync,renameSync,existsSync} from 'node:fs'
import {join,resolve} from 'node:path'
import {pathToFileURL} from 'node:url'
import assert from 'node:assert/strict'
import {plan,hash,prompt,confirm} from './protocol.mjs'
import {requestModel} from '../automation/runner.mjs'
import {providers} from '../automation/protocol.mjs'

const json=data=>JSON.stringify(data,null,2)+'\n'
export function prepare(dir){
 mkdirSync(dir,{recursive:true})
 writeFileSync(join(dir,'plan.json'),json(plan),{flag:'wx'})
 for(const id of ['all','selected'])writeFileSync(join(dir,id+'.txt'),prompt(id),{flag:'wx'})
}
export async function run(dir,token,env,send=fetch){
 assert.equal(token,confirm,'请复核请求数和输出预算')
 assert.deepEqual(JSON.parse(readFileSync(join(dir,'plan.json'),'utf8')),plan)
 for(const id of ['all','selected'])assert.equal(readFileSync(join(dir,id+'.txt'),'utf8'),prompt(id))
 const keys=plan.jobs.map(j=>env[providers[j.target.split(':')[0]].key]?.trim())
 assert.ok(keys.every(Boolean),'缺少模型配置，未请求')
 const path=join(dir,'responses.json')
 assert.ok(!existsSync(path),'已执行，不重复请求')
 writeFileSync(join(dir,'started'),new Date().toISOString(),{flag:'wx'})
 const results=plan.jobs.map(()=>null)
 function flush(){
  writeFileSync(path+'.tmp',json({planSHA:hash(plan),results}),{mode:0o600})
  renameSync(path+'.tmp',path)
 }
 // Keep a checkpoint even if the process stops between sending and receiving.
 for(const [i,job] of plan.jobs.entries()){
  const started=new Date().toISOString()
  results[i]={started,jobSHA:hash(job),error:'interrupted'}
  flush()
  const begin=performance.now()
  const response=await requestModel(plan,job,keys[i],send,prompt(job.arm))
  const sensitive=keys.some(k=>JSON.stringify(response).includes(k))
  const outcome=sensitive?{error:'sensitive-response'}:response
  results[i]={started,jobSHA:hash(job),ms:Math.round(performance.now()-begin),...outcome}
  flush()
  console.log(i+1,job.target,job.arm,outcome.error||outcome.stop)
  if(outcome.error||outcome.reported!==job.target.split(':')[1])break
 }
 return results
}
if(process.argv[1]&&pathToFileURL(resolve(process.argv[1])).href===import.meta.url){
 const [command,dir,token]=process.argv.slice(2)
 assert.ok(dir)
 if(command==='prepare'){
  prepare(dir)
  console.log(plan.jobs.map(j=>[j.target,j.arm,j.files,j.characters]),confirm)
 }else if(command==='run')await run(dir,token,process.env)
 else throw Error('使用 prepare 或 run')
}
