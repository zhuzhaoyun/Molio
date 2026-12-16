import {mkdirSync,readFileSync,writeFileSync,renameSync,existsSync} from 'node:fs'
import {join} from 'node:path'
import assert from 'node:assert/strict'
import {providers,promptFor,sha,verifyPlan} from './protocol.mjs'

const read = path=>JSON.parse(readFileSync(path,'utf8'))
const json = data=>JSON.stringify(data,null,2)+'\n'
export const confirmation = plan=>sha(plan).slice(0,16)
const empty = plan=>({plan,results:plan.jobs.map(()=>null)})

export function prepare(dir,plan) {
  verifyPlan(plan)
  mkdirSync(dir,{recursive:true})
  writeFileSync(join(dir,'plan.json'),json(plan),{flag:'wx'})
}
export function readGroup(dir) {
  const plan=read(join(dir,'plan.json'))
  verifyPlan(plan)
  const path=join(dir,'responses.json')
  if(!existsSync(path))return empty(plan)
  const data=read(path)
  assert.equal(data.planSHA,sha(plan),'计划在运行后发生变化')
  return {plan,results:data.results}
}
function checkpoint(dir,group) {
  const path=join(dir,'responses.json')
  const data={planSHA:sha(group.plan),results:group.results}
  writeFileSync(path+'.tmp',json(data),{mode:0o600})
  renameSync(path+'.tmp',path)
}
const count=n=>Number.isSafeInteger(n)&&n>=0?n:null
export async function requestModel(plan,job,secret,send,content) {
  const [provider,model]=job.target.split(':')
  const body={model,max_tokens:plan.maxTokens,messages:[{role:'user',content}]}
  if(plan.thinking==='disabled')body.thinking={type:'disabled'}
  const signal=AbortSignal.timeout(plan.timeout)
  try {
    const response=await send(providers[provider].base+'/v1/messages',{
      method:'POST',redirect:'error',signal,
      headers:{'content-type':'application/json','anthropic-version':'2023-06-01',authorization:'Bearer '+secret},
      body:JSON.stringify(body)
    })
    const status=response.status
    if(status!==200){
      await response.body?.cancel()
      return {status,error:'http'}
    }
    const payload=await response.json()
    if(!Array.isArray(payload.content))return {status,error:'invalid-response'}
    const raw=payload.content.filter(b=>b?.type==='text'&&typeof b.text==='string').map(b=>b.text).join('')
    const {model:reported,stop_reason:stop,usage={}}=payload
    if(typeof reported!=='string'||typeof stop!=='string'||raw.length>200000)return {status,error:'invalid-response'}
    const result={status,reported,stop,raw,input:count(usage.input_tokens),output:count(usage.output_tokens),cacheRead:count(usage.cache_read_input_tokens)}
    if(JSON.stringify(result).includes(secret))return {status,error:'sensitive-response'}
    return result
  } catch(error) {
    const timeout=signal.aborted || error?.name==='TimeoutError'
    return {error:timeout?'timeout':'transport'}
  }
}

// Checkpoint the intent before sending. A process crash may leave an unknown
// paid request, so the same directory must never reissue it automatically.
export async function execute(dir,token,{env=process.env,send=fetch,notify=()=>{}}={}) {
  const group=readGroup(dir)
  const {plan,results}=group
  assert.equal(token,confirmation(plan),'请先核对计划的调用次数及输出上限，再传入计划确认码')
  const keys=new Map()
  for(const target of plan.models){
    const provider=target.split(':')[0]
    const name=providers[provider].key
    const secret=env[name]?.trim()
    assert.ok(secret,'缺少 '+name+'，未发送请求')
    keys.set(provider,secret)
  }
  assert.ok(!existsSync(join(dir,'responses.json')),'该目录已执行，不会重复调用')
  writeFileSync(join(dir,'started'),new Date().toISOString(),{flag:'wx'})
  for(const [i,job] of plan.jobs.entries()) {
    const started=new Date().toISOString()
    const meta={jobSHA:sha(job),started}
    results[i]={...meta,error:'interrupted'}
    checkpoint(dir,group)
    const begin=performance.now()
    const result=await requestModel(plan,job,keys.get(job.target.split(':')[0]),send,promptFor(job.id))
    results[i]={...meta,...result,ms:Math.round(performance.now()-begin)}
    checkpoint(dir,group)
    notify(i+1,job,result.error||result.stop)
    if(result.error||result.reported!==job.target.split(':')[1])break
  }
  return group
}
