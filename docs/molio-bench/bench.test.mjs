import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { cases, grade, prompt } from './bench.mjs'

const read = name => JSON.parse(readFileSync(new URL(name,import.meta.url)))
const key = read('key.json')
const a = read('demo-a.json')
const b = read('demo-b.json')
test('三卷题号唯一、题卡完整、各能力各两题、参考证据有效', () => {
  const ids = []
  for (const [id,{tasks,docs}] of Object.entries(cases)) {
    const perfect = {}
    for (const [qid,,question] of tasks) {
      ids.push(qid)
      assert.ok(prompt(id).includes(question))
      assert.equal(prompt(id).includes('"refs":[]'),false)
      const [answer, sources] = key[qid]
      const refs = sources ? sources.split(' ') : []
      assert.equal(answer==='未知', !refs.length)
      assert.ok(refs.every(r=>Object.hasOwn(docs,r)))
      perfect[qid] = {answer,refs}
    }
    for (const skill of ['定位','版本','核证','综合','缺失']) {
      assert.equal(tasks.filter(t => t[1]===skill).length,2)
    }
    assert.deepEqual(grade(id,perfect).summary.passed,[10,10])
  }
  assert.equal(ids.length,30)
  assert.deepEqual(ids.sort(),Object.keys(key).sort())
})
test('两份同分答卷的错误不同，证据顺序不影响结果', () => {
  const A = grade('E',a), B = grade('E',b)
  assert.deepEqual(A.summary,{passed:[8,10],correct:[9,10],exactEvidence:[6,8],abstainedCorrectly:[2,2],falseAbstentions:[0,8]})
  assert.deepEqual(B.summary,{passed:[8,10],correct:[8,10],exactEvidence:[8,8],abstainedCorrectly:[1,2],falseAbstentions:[0,8]})
  assert.deepEqual(A.rows.filter(r=>!r.pass).map(r=>r.qid),['E01','E03'])
  assert.deepEqual(B.rows.filter(r=>!r.pass).map(r=>r.qid),['E06','E10'])
})
test('漏答、重复编号、全部引用、不存在的编号、未知题乱引都不能通过', () => {
  const bad = grade('E',{E01:{answer:'否',refs:['E6','E6']},E02:{answer:'8',refs:Object.keys(cases.E.docs)},
    E03:{answer:'10',refs:['E0']},E04:{answer:'未知',refs:['E2']}, E05:{answer:'未知',refs:[]}})
  assert.deepEqual(bad.summary.passed,[0,10])
  assert.deepEqual(bad.summary.falseAbstentions,[1,8])
  assert.deepEqual(bad.rows.slice(0,6).map(r=>r.reason),['格式错误','依据不符','编号不存在','依据不符','答案错误','漏答'])
  assert.throws(()=>grade('H',a),/卷外/)
  assert.throws(()=>grade('E',null))
})
test('对照卷只改 E6，E01 必须变，历史判断必须保持', () => {
  const base = prompt('E').split('\n')
  assert.deepEqual(prompt('E+').split('\n').filter((line,i)=>line!==base[i]).map(line=>line.slice(0,4)),['[E6]'])
  const before = grade('E',b), after = grade('E+',b)
  assert.notEqual(before.promptSHA256,after.promptSHA256)
  assert.notEqual(before.keySHA256,after.keySHA256)
  assert.deepEqual(after.rows.filter((r,i)=>r.pass!==before.rows[i].pass).map(r=>r.qid),['E01'])
  assert.equal(grade('E+',a).rows[0].pass,false)
  assert.equal(grade('E+',{...b,E01:{answer:'是',refs:['E6']}}).rows[0].pass,true)
  assert.deepEqual(grade('E',b),before)
})
