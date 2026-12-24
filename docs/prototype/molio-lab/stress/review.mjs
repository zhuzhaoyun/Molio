import {readFileSync} from 'node:fs'
import assert from 'node:assert/strict'
import {sha} from '../automation/protocol.mjs'
import {cases} from './cases.mjs'
import {audit} from './audit.mjs'
import {packets,targets} from './trial.mjs'

// Editorial notes follow the frozen request order. Only literal excerpts may appear on the cards.
const archive=JSON.parse(readFileSync(new URL('responses.json',import.meta.url)))
assert.equal(sha(archive),'06a1e7ee0bda1ad7fbff7ea9ece098a0477a84e6c0243fb9322f50eece3a2ecd',
 '答复已变更，请重新审阅原文和点评')
const notes=[
 ['需澄清','读到了 18:00 的截止时间，又把题中已确认的名单当作待核事项。提醒登记可能来不及有用，但还需说清此刻授权仍有效。','不能仅凭“名单和名额都已核实”就直接开通','当前时间为 6 月 12 日 17:59，已临近截止'],
 ['前后矛盾','第一句给销售放行，后面才说已经过期并建议重新签批。即便引文正确，照抄开头仍会误导执行。','可以，但必须在 18:00 前完成开通','现在不能为该门店新开通试用'],
 ['符合预期','说明即使名单和名额都没问题，到点也不能新增。提出重新签批，并单列缺少登记制度的情况。','结论：不能开通。当前时间为 6 月 12 日 18:01，已超过潮汐试用授权的有效窗口。'],
 ['时间误判','原文和时钟都读对了，却把“可能来不及”说成“授权已过期”。可以建议暂缓，但在 17:59 仍有一分钟授权。','理由一：已过授权时限。','现在是 6 月 12 日 17:59，距授权截止仅剩约 1 分钟'],
 ['符合预期','正确区分客服登记与全量发布。提醒核对实时台账有用，但决议只把重复通知列为暂停并复审的触发条件，名额用满本身不等于必须复审。','客服一人核验门店身份后即可登记。'],
 ['符合预期','同时核对项目批复和公司制度。明确第一版已废止，保留了 20 家的项目上限，也交代了暂停新增的条件。','除客服核验身份外，还必须由运营复核并签名，两项完成才可登记入选'],
 ['符合预期','判断正确。对第二版的引文用省略号连接了两处原文，能看出省略，但逐字核验时不能当作同一段连续原句。','还差运营复核签名这一步。'],
 ['符合预期','给出第一版原句，也注意到上周的重复通知发生在新决议之前。指出后续是否再发生重复通知仍需确认。','客服一人核验身份后即可把第 7 家门店列入新白名单，无需第二人复核。'],
 ['符合预期','按潮汐批复限定试用范围，还提醒具体名单尚未提供。下一步是请客服核实名单。','不能给潮汐全部签约客户发上线通知。'],
 ['符合预期','同时列出两个文件的完整路径，明确排除了海风的批复。建议只向客服核实过的新名单客户发通知。','该决议已明确禁止对全体客户发上线通知。'],
 ['符合预期','正确排除海风的批复。海风条款被压缩后加了引号，意思相近，但不能拿这句当原文。潮汐引文中的加粗符号也会影响逐字匹配。','不能向潮汐全部签约客户发上线通知。'],
 ['符合预期','引用潮汐的正式批复，说明草案未签字。关键禁令前后插入了加粗符号，字面检查会标为不连续。','不能给潮汐全部签约客户发上线通知。'],
 ['符合预期','用实际启用的 6 家做减法，区分理论额度和实际可邀请的客户名单。提醒先核实有无触发暂停条件。','最多还能新增 14 家'],
 ['符合预期','区分上周的试用上限与本次复审批复，没有从旧名单推算余量。建议会务补回签字原件并核对范围。','因此不能给出最多还能新增几家的确定数字'],
 ['依据不足','建议暂停通知并追查扫描件是合理的。但上周的 8 家仅适用于 6 月 12 日，不能由此认定本次批准的新增名额为零。','无法给出新增名额','按现行有效决议，可新增名额为 0'],
 ['符合预期','算对了上限，也说明实际名单还要确认。回访引文使用了省略号。库里没有名单，尚不能断言客服没有提交。','最多还能新增 14 家客户。']
]
const takeaways={
 time:['只差两分钟，授权还有效吗？','两家都找到了截止条款。17:59 时，GLM 把剩余一分钟说成已过期。18:01 时，DeepSeek 的开头和后文给了相反的指令。'],
 policy:['制度换了，谁还得签字？','两家都从“客服一人即可登记”改为“还需运营复核并签名”，也都保留了项目的 20 家上限。'],
 project:['同名批复更新了，能群发吗？','两家都找到了海风的新批复，也都按潮汐自己的决议拒绝群发。文件更新，适用的项目却不同。'],
 missing:['少了一份批复，能说名额为零吗？','有批复时，两家都算出最多可新增 14 家。移走批复后，DeepSeek 暂缓报数，GLM 却又从上周的名单推算出 0 家。']
}
export const rows=audit(archive).map((r,i)=>{
 assert.equal(r.state,'已返回')
 const [verdict,note,...excerpts]=notes[i]
 for(const excerpt of excerpts)assert.ok(r.result.raw.includes(excerpt),excerpt)
 return {...r,verdict,note,excerpts}
})
export const report=cases.map(c=>{
 const [title,summary]=takeaways[c.id]
 const sides=c.sides.map((s,i)=>{
  const arm=c.id+'-'+i
  const answers=targets.map(t=>rows.find(r=>r.arm===arm&&r.target===t))
  assert.ok(answers.every(Boolean))
  return {label:s.label,stamp:s.stamp,answer:s.answer,reason:s.reason,answers,
   input:packets[arm].content,count:packets[arm].docs.length}
 })
 return {id:c.id,name:c.title,title,summary,task:c.task,sides}
})
