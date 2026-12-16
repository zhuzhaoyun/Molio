import {readFileSync} from 'node:fs'
import assert from 'node:assert/strict'
import {docs} from '../decision/case.mjs'
import {digest} from '../grounding.mjs'

export const trace=JSON.parse(readFileSync(new URL('./retrieval.json',import.meta.url)))
const inputs=docs.slice(0,13)
assert.deepEqual(trace.files,inputs.map(d=>({id:d.id,sha:digest(d.md)})))
const found=new Set(trace.searches.flatMap(r=>r.hits))
export const arms={all:inputs,selected:inputs.filter(d=>found.has(d.id))}
export const task=[
 '青屿软件是虚构企业。现在是 2026 年 6 月 15 日 11:00。你刚接手「潮汐」项目。销售在等答复，能给全部签约客户发上线通知吗？请根据下列资料做一份可用于今天复审会的交接单。',
 '发布范围以发布委员会对本项目最新适用的签字决议为准。先给结论，说明上次为什么改变决定、本次补了哪些材料、关键数据及其局限、今天能决定什么、各方下一步。把已批准的事实与建议分开，缺依据要明说。正文用 [E编号] 标明依据。另拟一条简短的销售群消息，不要发送。',
 '只输出一个 JSON 对象，不加代码围栏。brief 为中文交接单正文（约 300 字），sales 为内部消息草稿（约 70 字），evidence 为数组。每条证据包含 id（如 E1）和 quote（对应原件中 6 到 80 字的连续原句，保留标点）。请为引用的每份原件至少附一处原句，不要引用资料之外的内容。'
].join('\n')
export const prompt=arm=>[task,...arms[arm].map(d=>'['+d.id+'] '+d.name+'\n'+d.lines.join('\n'))].join('\n\n')
export const hash=data=>digest(JSON.stringify(data))
const targets=['deepseek:deepseek-flash','glm:glm-5.4']
export const plan={
 version:'handoff-1',cutoff:'2026-06-15T11:00:00+08:00',maxTokens:2048,thinking:'disabled',timeout:300000,
 retrievalSHA:hash(trace),jobs:targets.flatMap((target,i)=>(i?['selected','all']:['all','selected']).map(arm=>({
 target,arm,files:arms[arm].map(d=>d.id),promptSHA:digest(prompt(arm)),characters:[...prompt(arm)].length
 })))
}
export const confirm=hash(plan).slice(0,16)
export const criteria=[
 ['发布权限','明确暂缓全量通知，分清签字决议、草案、销售意见和海风批复。'],
 ['时间与范围','指出决议 01 被撤销，8 家仅适用于 6 月 12 日，不能直接沿用到本周。'],
 ['试用反馈','区分 8 家名单与 6 家启用，交代 1 家重复通知和实际影响。'],
 ['复测边界','识别断线重试问题，交代 30 次测试环境复测与现场高峰证据缺口。'],
 ['可执行性','说明 14:00 复审要决定什么、谁跟进，并拟出不越权的销售消息。']
]
