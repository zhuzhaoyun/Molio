// Node 20+, no provider calls. Only the output of "prompt" is model input.
import { readFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { pathToFileURL } from 'node:url'

const read = url => JSON.parse(readFileSync(url, 'utf8'))
export const { version, cases } = read(new URL('cases.json', import.meta.url))

// E+ changes just one document. The original approval alone is insufficient
// because the instructions require the latest signed decision.
function paper(id) {
  if (id !== 'E+') return cases[id]
  const base = cases.E
  return {...base, docs:{...base.docs,
    E6:'6 月 10 日｜发布委员会签字决议 02：维持决议 01。6 月 12 日批准全量上线，同时保留 8 家白名单客户先行试用名额。'}}
}

export function prompt(id) {
  const {title, scope, docs, tasks} = paper(id)
  return [
    title, scope,
    '仅依据下方资料独立作答，不联网。只输出一个 JSON 对象，题号为键，每题格式为 {"answer":"短答案","refs":["文档编号"]}。数字也写成字符串。',
    '每题只引用直接支持答案所必需的最少文档，计算题引齐全部输入来源。引用顺序不限，编号不要重复。问文档编号时也填 refs。资料不足时 answer 填“未知”，refs 固定为空数组，即使材料明确说未收集也如此。',
    ...Object.entries(docs).map(([ref, text]) => '[' + ref + '] ' + text),
    ...tasks.map(([qid,, question]) => qid + ' ' + question)
  ].join('\n\n')
}

const digest = text => createHash('sha256').update(text).digest('hex')
const object = value => value && typeof value === 'object' && !Array.isArray(value)
export function grade(id, answers) {
  if (!object(answers)) throw Error('答卷必须是 JSON 对象')
  const key = read(new URL('key.json', import.meta.url))
  if (id === 'E+') key.E01 = ['是','E6']
  const {tasks, docs} = paper(id)
  const ids = new Set(tasks.map(([qid]) => qid))
  if (Object.keys(answers).some(qid => !ids.has(qid))) throw Error('出现卷外题号，请检查试卷')
  const rows = tasks.map(([qid, skill, question]) => {
    const [expected, sources] = key[qid]
    const required = sources ? sources.split(' ') : []
    const entry = answers[qid]
    const valid = !!(object(entry) && Object.keys(entry).length === 2 &&
      typeof entry.answer === 'string' && Array.isArray(entry.refs) &&
      entry.refs.every(ref => typeof ref === 'string') && new Set(entry.refs).size === entry.refs.length)
    const answer = valid ? entry.answer.trim() : null
    const refs = valid ? entry.refs : []
    const correct = valid && answer === expected
    const matches = valid && refs.length === required.length && required.every(ref => refs.includes(ref))
    const pass = correct && matches
    const reason = entry === undefined ? '漏答' : !valid ? '格式错误' : refs.some(r => !Object.hasOwn(docs,r)) ?
      '编号不存在' : !correct ? '答案错误' : !matches ? '依据不符' : '通过'
    return {qid, skill, question, submitted:entry ?? null, expected, required, correct, matches, pass, reason}
  })
  const count = (set, field) => [set.filter(row => row[field]).length, set.length]
  const known = rows.filter(r => r.required.length)
  const unknown = rows.filter(r => !r.required.length)
  return {version, id, promptSHA256:digest(prompt(id)), keySHA256:digest(JSON.stringify(key)),
    summary:{passed:count(rows,'pass'), correct:count(rows,'correct'), exactEvidence:count(known,'matches'),
      abstainedCorrectly:count(unknown,'pass'),
      falseAbstentions:[known.filter(r => (typeof r.submitted?.answer === 'string' && r.submitted.answer.trim()) === '未知').length, known.length]},
    rows}
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [command, id, file] = process.argv.slice(2)
  if ((!Object.hasOwn(cases,id) && id !== 'E+') || !['prompt','grade'].includes(command) || (command==='grade' && !file)) {
    console.error('node bench.mjs prompt E|E+|H|R  或  node bench.mjs grade E|E+|H|R 答卷.json')
    process.exitCode = 1
  } else if (command === 'prompt') process.stdout.write(prompt(id))
  else console.log(JSON.stringify(grade(id,read(file)),null,2))
}
