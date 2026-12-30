import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import * as evidence from '../evidence.mjs'
import {digest} from '../grounding.mjs'
import {groundingResult} from '../grounding-result.mjs'
import {bank,bankSHA,gradeStandard} from '../../../molio-bench/standard.mjs'
import {gradeRun} from '../grounding-grade.mjs'

// Only frozen public prompts are eligible for submission. The reference keys,
// traces and previous answers never form part of the request.
const history = groundingResult()
const read = file => JSON.parse(readFileSync(new URL('../'+file,import.meta.url)))
const packets = read('grounding-context.json').packets
const paper = (id,name,prompt,rubricSHA) => ({id,name,prompt,paperSHA:digest(prompt),rubricSHA})
const evidencePaper = paper('evidence','摘句核证',evidence.prompt,evidence.rubricSHA)
const historyPapers = history.batches.map((b,i) => paper(['direct','whole','split'][i],b.name,b.prompt,history.rubricSHA))
const original=[evidencePaper,...historyPapers]
const domains=bank.map(p=>paper(p.id,p.name,p.prompt,p.rubricSHA))
export const papers=[...original,...domains]
export const suites={evidence:[evidencePaper],history:historyPapers,both:original,standard:domains,
  ...Object.fromEntries(domains.map(p=>[p.id,[p]]))}
export const providers = {
  glm:{base:'https://open.bigmodel.cn/api/anthropic',key:'GLM_API_KEY'},
  deepseek:{base:'https://api.deepseek.com/anthropic',key:'DEEPSEEK_API_KEY'}
}
export const sha = value => digest(JSON.stringify(value))
const refsSHA = sha(history.refs)
assert.equal(refsSHA,'d69b3835d1b96c61d9e6b54c7aa551d0776686e5aeca8cbaed561d729794cceb')

export function makePlan({models,suite='both',rounds=1,maxTokens=16384,thinking='default'}) {
  assert.ok(Object.hasOwn(suites,suite),'可选试卷 '+Object.keys(suites).join(' / '))
  assert.ok(Array.isArray(models) && models.length && models.length<=4 && new Set(models).size===models.length,'请提供 1–4 个不同的模型')
  for (const model of models) assert.match(model,/^(glm|deepseek):[a-zA-Z0-9][a-zA-Z0-9_.-]{0,79}$/,'模型写作 glm:模型名 或 deepseek:模型名')
  assert.ok([1,2,3].includes(rounds),'轮数须为 1、2 或 3')
  assert.ok(Number.isInteger(maxTokens) && maxTokens>=1 && maxTokens<=65536,'输出上限须为 1–65536 的整数')
  assert.ok(['default','disabled'].includes(thinking),'思考选项须为 default 或 disabled')
  const jobs = []
  for(let round=1; round<=rounds; round++) {
    const order = round%2 ? models : [...models].reverse()
    for (const target of order) {
      for (const {id,paperSHA,rubricSHA} of suites[suite]) {
        jobs.push({round,target,id,paperSHA,rubricSHA})
      }
    }
  }
  const source=domains.includes(suites[suite][0])?{bankSHA}:{blob:history.blob,refsSHA}
  return {version:1,suite,models,rounds,maxTokens,thinking,timeout:300000,transport:'messages-2023-06-01',
    sample:'provider-default',...source,jobs}
}

export function verifyPlan(plan) {
  assert.deepEqual(plan,makePlan(plan),'计划与已冻结的试卷、判据或请求顺序不符，请重新生成计划')
}
export const promptFor = id => papers.find(p=>p.id===id).prompt

export function replay() {
  const archived = read('answers.json')
  const create = (suite,records) => {
    const models = [...new Set(records.map(r=>Object.keys(providers).find(k=>providers[k].base===r.base)+':'+r.model))]
    const plan = makePlan({suite,models,maxTokens:records[0].max_tokens,thinking:records[0].thinking?.type??'default'})
    assert.equal(records.length,plan.jobs.length)
    const results = records.map((r,i)=>{
      const job=plan.jobs[i]
      assert.equal(r.base,providers[job.target.split(':')[0]].base)
      assert.equal(r.model,job.target.split(':')[1])
      assert.equal(r.thinking?.type??'default',plan.thinking)
      assert.equal(r.max_tokens,plan.maxTokens)
      assert.equal(r.paperSHA,job.paperSHA)
      assert.equal(r.rubricSHA,job.rubricSHA)
      const {started,status,reported,stop,raw,ms,input,output,cacheRead}=r
      return {jobSHA:sha(job),started,status,reported,stop,raw,ms,input,output,cacheRead:cacheRead??null}
    })
    return {plan,results}
  }
  return [...archived.map(round=>create('evidence',round)),
    ...[history.first,history.batches].map(group=>create('history',group.map(b=>b.run)))]
}

function score(id,raw) {
  const domain=bank.find(p=>p.id===id)
  if(domain)return gradeStandard(domain,raw)
  if (id==='evidence') {
    return evidence.scoreSheet(raw,evidence.questions).map((r,i)=>{
      const q=evidence.questions[i]
      return {format:r.valid,correct:r.answer,cited:r.cited,pass:r.pass,reason:r.reason,
        dimension:q.skill,question:q.text,reference:q.answer+' · '+q.refs.join(' ')+'　'+q.why}
    })
  }
  const k=historyPapers.findIndex(p=>p.id===id)
  return gradeRun(raw,history.refs,packets[k]).map((r,i)=>{
    const ref=history.refs[i]
    return {format:r.format,correct:r.correct,volume:r.volume,cited:r.cited,pass:r.pass,reason:r.reason,
      question:ref.question,reference:ref.answer+' · 卷 '+ref.vol+' · 行 '+ref.line,
      via:history.batches[k].rows[i].via.map(j=>j+1)}
  })
}

export function evaluate(group) {
  const {plan,results}=group
  verifyPlan(plan)
  assert.equal(results.length,plan.jobs.length,'计划请求记录数不匹配')
  return plan.jobs.map((job,i)=>{
    const {round,target,id}=job
    const r=results[i]
    const base={round,target,id,name:papers.find(p=>p.id===id).name}
    const failed=status=>({...base,status,totals:null,rows:[]})
    if(r===null)return failed('未发出')
    assert.equal(r.jobSHA,sha(job),'答卷与请求指纹不符')
    if(r.error==='timeout')return failed('超时')
    if(r.error==='interrupted')return failed('中断，交卷未知')
    if(r.error||r.status!==200)return failed('请求失败')
    if(r.reported!==target.split(':')[1])return failed('返回模型不符')
    if(r.stop==='max_tokens')return failed('输出截断')
    if(r.stop!=='end_turn')return failed('未正常结束')
    if(typeof r.raw!=='string'||r.raw.length>200000)return failed('格式无效')
    const rows=score(id,r.raw)
    if(rows.length!==10||!rows.every(r=>r.format))return failed('格式无效')
    const totals={correct:0,cited:0,pass:0}
    if(historyPapers.some(p=>p.id===id))Object.assign(totals,{volume:0,direct:0,found:0})
    if(plan.bankSHA)Object.assign(totals,{known:0,unknown:0,retained:0,falseAbstentions:0})
    rows.forEach((r,j)=>{
      for(const k of ['correct','cited','pass'])totals[k]+=Number(r[k])
      if(plan.bankSHA){
        if(r.unknown){
          totals.unknown++
          if(r.pass)totals.retained++
        }else{
          totals.known++
          if(r.abstained)totals.falseAbstentions++
        }
      }
      if(r.via){
        totals.volume+=Number(r.volume)
        totals.direct+=Number(r.via.includes(j+1))
        totals.found+=Number(r.via.length>0)
      }
    })
    return {...base,status:'已交卷',totals,rows}
  })
}

// Never pool across plans. Compare like-for-like within one round only.
export function compare(runs) {
  const pairs=[]
  // Alternate execution order without reversing the direction of the delta.
  const order=[...new Set(runs.filter(r=>r.round===1).map(r=>r.target))]
  for(const b of runs) {
    const bases=[
      ...runs.filter(a=>a.round===b.round && a.id===b.id && order.indexOf(a.target)<order.indexOf(b.target)),
      runs.find(a=>a.round===b.round && a.target===b.target && a.id==='direct' && ['whole','split'].includes(b.id))
    ]
    for(const a of bases) {
      if(!a || a===b || !a.totals || !b.totals)continue
      const delta=(x,y)=>x.rows.flatMap((r,i)=>!r.pass && y.rows[i].pass?[i+1]:[])
      const label=x=>x.target.split(':')[1]+' · '+x.name
      pairs.push({round:b.round,from:label(a),to:label(b),fromPass:a.totals.pass,toPass:b.totals.pass,
        kind:a.id===b.id?'model':b.id,gain:delta(a,b),loss:delta(b,a)})
    }
  }
  return pairs
}

export function stability(runs,rounds) {
  if(rounds===1)return []
  return runs.filter(r=>r.round===1).map(({target,name,id})=>{
    const valid=runs.filter(r=>r.target===target&&r.id===id&&r.totals)
    const counts=Array.from({length:10},(_,i)=>valid.filter(r=>r.rows[i].pass).length)
    return {target,name,complete:valid.length,rounds,counts,always:valid.length===rounds?counts.filter(n=>n===rounds).length:null}
  })
}
