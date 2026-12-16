import {test} from 'node:test'
import assert from 'node:assert/strict'
import {createRequire} from 'node:module'
import {mkdtempSync,rmSync,readFileSync} from 'node:fs'
import {join} from 'node:path'
import {tmpdir} from 'node:os'
import {bank,writing,skills,bankSHA,gradeStandard} from './standard.mjs'
import {exportBank} from './export.mjs'
import {evaluate,compare,makePlan,promptFor,sha} from '../prototype/molio-lab/automation/protocol.mjs'
import {emit} from '../prototype/molio-lab/automation/report.mjs'

const {unzipSync,strFromU8}=createRequire(new URL('../../apps/web/package.json',import.meta.url))('fflate')
const folder=t=>{
 const path=mkdtempSync(join(tmpdir(),'molio-bank-'))
 t.after(()=>rmSync(path,{recursive:true,force:true}))
 return path
}
const perfect=p=>p.items.map(q=>[q.id,q.answer,[...q.refs].reverse().join(',')||'-'].join('|')).join('\n')
test('five balanced papers, scoped sources, no answer commentary in prompts, exact scoring',()=>{
  const ids=new Set()
  assert.equal(bank.length,5)
  for(const p of bank){
    assert.equal(p.items.length,10)
    for(const skill of skills)assert.equal(p.items.filter(q=>q.skill===skill).length,2)
    for(const q of p.items){
      assert.ok(!ids.has(q.id)&&q.id.startsWith(p.code))
      ids.add(q.id)
      assert.equal(q.skill==='缺失',q.refs.length===0)
      assert.equal(q.refs.length===0,q.answer==='未知')
      assert.ok(q.refs.every(id=>Object.hasOwn(p.docs,id)))
      assert.equal(q.refs.length,new Set(q.refs).size)
      assert.ok(q.note&&!p.prompt.includes(q.note))
      assert.ok(p.prompt.includes(q.text))
    }
    assert.equal(promptFor(p.id),p.prompt)
    assert.equal(gradeStandard(p,perfect(p)).filter(r=>r.pass).length,10)
  }
  assert.equal(ids.size,50)
  assert.equal(writing.criteria.length,5)
  assert.ok(writing.criteria.every(r=>r.length===4&&!writing.prompt.includes(r[3])))
})
test('new questions have independent anchors for dependency chains, units and missing data',()=>{
  const x=bank.find(p=>p.id==='crossdoc'),w=bank.find(p=>p.id==='writing')
  assert.equal(x.items[6].answer,String(12-8-1))
  assert.deepEqual(x.items[6].refs,['X1','X2','X4','X5','X7'])
  assert.equal(x.items[7].answer,String(7+8))
  assert.equal(w.items[6].answer,String(1320-1200))
  assert.equal(w.items[7].answer,String(1200/80))
  const changed=(from,to)=>gradeStandard(x,perfect(x).replace(from,to))
  assert.equal(changed('X7,X5,X4,X2,X1','X7,X5,X3,X2,X1')[6].reason,'依据不符')
  assert.equal(changed('X10|未知|-','X10|否|-')[9].reason,'证据不足仍作答')
  assert.equal(changed('X01|N17|X1','X01|未知|-')[0].reason,'可答却放弃')
  for(const bad of ['X7,X7','X0','W1','X7|extra',''])assert.deepEqual(changed('X7,X5,X4,X2,X1',bad),[])
  assert.deepEqual(changed('X10|','X09|'),[])
})
test('plans and reports separate the pilot domains from retrieval and from previous history runs',t=>{
  const dir=folder(t)
  const models=['deepseek:deepseek-flash','glm:glm-5.4']
  assert.equal(makePlan({models}).jobs.length,8)
  const plan=makePlan({suite:'standard',models})
  assert.equal(plan.bankSHA,bankSHA)
  assert.equal(plan.jobs.length,10)
  const results=plan.jobs.map((job,i)=>{
    const paper=bank.find(p=>p.id===job.id)
    const raw=perfect(paper).replace('X01|N17|X1',i===9?'X01|未知|-':'X01|N17|X1')
    return {jobSHA:sha(job),status:200,reported:job.target.split(':')[1],stop:'end_turn',raw}
  })
  const runs=evaluate({plan,results})
  assert.equal(runs[9].totals.falseAbstentions,1)
  assert.equal(runs[9].totals.retained,2)
  assert.deepEqual(compare(runs).at(-1).loss,[1])
  assert.equal(compare(runs).length,5)
  emit(dir,[{plan,results}])
  const report=readFileSync(join(dir,'report.html'),'utf8')
  assert.ok(report.includes('X01|未知|-')&&report.includes('可答却放弃 1 / 8'))
  assert.doesNotMatch(report,/资治通鉴|卷号正确|底本 Git/)
  results[0].raw=''
  assert.equal(evaluate({plan,results})[0].status,'格式无效')
})
test('only six participant papers in the blind export, no keys or long-form criteria',t=>{
  const dir=folder(t)
  exportBank(dir)
  const entries=unzipSync(readFileSync(join(dir,'仅试题.zip')))
  assert.deepEqual(Object.values(entries).map(strFromU8Single=>strFromU8(strFromU8Single)).sort(),[...bank.map(p=>p.prompt),writing.prompt].sort())
  const complete=unzipSync(readFileSync(join(dir,'Molio-Bench-0.2.zip')))
  assert.equal(Object.keys(complete).filter(s=>s.startsWith('纯材料/')).length,40)
  assert.ok(complete['评审专用/参考答案.json'])
})
