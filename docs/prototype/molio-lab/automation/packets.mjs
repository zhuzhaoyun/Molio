import {readFileSync,writeFileSync,mkdirSync,renameSync,existsSync} from 'node:fs'
import {join} from 'node:path'
import assert from 'node:assert/strict'
import {sha as hash,providers} from './protocol.mjs'
import {requestModel} from './runner.mjs'

export function packetRunner(plan,inputs){
  assert.ok(plan.jobs.every(j=>Object.hasOwn(inputs,j.arm)&&inputs[j.arm].length>0))
  const json=data=>JSON.stringify(data,null,2)+'\n'
  function prepare(dir){
   mkdirSync(dir,{recursive:true})
   writeFileSync(join(dir,'plan.json'),json(plan),{flag:'wx'})
   for(const id of Object.keys(inputs))writeFileSync(join(dir,id+'.txt'),inputs[id],{flag:'wx'})
  }
  async function run(dir,token,env,send=fetch){
   assert.equal(token,hash(plan).slice(0,16),'请复核请求数和输出预算')
   assert.deepEqual(JSON.parse(readFileSync(join(dir,'plan.json'),'utf8')),plan)
   for(const id of Object.keys(inputs))assert.equal(readFileSync(join(dir,id+'.txt'),'utf8'),inputs[id])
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
    const response=await requestModel(plan,job,keys[i],send,inputs[job.arm])
    const sensitive=keys.some(k=>JSON.stringify(response).includes(k))
    const outcome=sensitive?{error:'sensitive-response'}:response
    results[i]={started,jobSHA:hash(job),ms:Math.round(performance.now()-begin),...outcome}
    flush()
    console.log(i+1,job.target,job.arm,outcome.error||outcome.stop)
    if(outcome.error||outcome.reported!==job.target.split(':')[1])break
   }
   return results
  }
  return {prepare,run}
}
