import {readFileSync,writeFileSync} from 'node:fs'
import {createHash} from 'node:crypto'
import assert from 'node:assert/strict'
import {digest} from '../grounding.mjs'
import {plan,prompt,trace,arms,criteria} from './protocol.mjs'
import {inspectGroup} from './check.mjs'
const read=f=>readFileSync(new URL(f,import.meta.url),'utf8')
const group=JSON.parse(read('responses.json'))
const records=inspectGroup(group)
const names=['DeepSeek Flash','DeepSeek Flash','GLM 5.4','GLM 5.4']
const annotations=[
 ['051ae1816db1745507b462ee8843aab8a42dc5facb54c29d009fcdacba63daad','提到了没有重复备货，也准确区分了海风项目。单独列出的预算和支出没有帮助回答能否发布。销售消息称“目前仍按决议02执行”，容易让人沿用旧名额。'],
 ['fb5d6ea2a7ea7a51d9926ef902add9af5e7f7b137ed5ef33d3ae0bc066270dab','省去了财务数字，给出了客服、研发和委员会的下一步。正文没提海风项目。草案引文把换行写成了空格，严格逐字核对少过一条。销售消息也把上周决议说成“仍有效”。'],
 ['c5e00e36df1dfc775233fca74793848fca3a9183168503d921feaeeaf7cf6c42','识别出海风批复和销售意见都不改变结论，指出名单核对人待定。但试用发生在修复之前，复测在修复之后，环境也不同，不能直接把两组结果当成矛盾。正文比要求的约 300 字长。'],
 ['84653eeb4d6ab975968248842169630b83f8520790c179371e5d82a4ef086dea','明确提到撤销原决定，但把上周的 8 家限制延续到了本周。销售群原话周围用了未转义的英文双引号。下方阅读副本只修正这对引号，保留原始格式失败记录。']
]
const escape=s=>String(s).replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;')
const hash=s=>"'sha256-"+createHash('sha256').update(s).digest('base64')+"'"
const buttons=['筛选后比模型','全量比模型','只看 DeepSeek','只看 GLM']
const cards=records.map((r,i)=>{
 const result=group.results[i]
 const j=plan.jobs[i]
 assert.equal(digest(result.raw),annotations[i][0],'Review the new output before updating editorial notes')
 const refs=r.quotes.map(q=>`<details class="ref"><summary>${q.id}　${q.verdict}</summary><b>答卷摘句</b><p>${escape(q.quote)}</p><b>提供的原文</b><p>${escape(q.source)}</p></details>`).join('')
 return `<article data-i="${i}">
 <div class="title"><small>${j.arm==='all'?'直接读 13 份原件':'Molio 筛选后读 11 份'}　/　${(result.ms/1000).toFixed(1)} 秒</small>
 <h3>${names[i]}</h3><div class="tags"><span>${r.valid?'JSON 可解析':'JSON 解析失败'}</span><span>${r.valid?'原答':'阅读副本'}引文 ${r.exact}/${r.quotes.length} 逐字匹配</span></div></div>
 <h4>给销售的消息</h4><blockquote>${escape(r.sales)}</blockquote>
 <h4>Codex 复核意见</h4><p>${escape(annotations[i][1])}</p>
 <details class="memo"><summary>读交接单正文 · ${[...r.brief].length} 字符</summary><p>${escape(r.brief)}</p></details>
 <details class="citations"><summary>逐条核对引文</summary><p>${r.missing.length?'正文涉及但缺少逐字匹配摘句的文件　'+escape(r.missing.join('、')):'正文提到的编号均有对应的逐字摘句。'} 同一文件可能引用多处。匹配文字仍需核实能否支持判断。</p>${refs}</details>
 <details><summary>原始回复与用量</summary><p>${escape(j.target)} · 返回 ${escape(result.reported)} · ${escape(result.stop)}<br>输入 ${result.input}　缓存读取 ${result.cacheRead}　输出 ${result.output} token</p><pre>${escape(result.raw)}</pre></details></article>`
}).join('')
const materials=Object.entries(arms).map(([id,items])=>`<details><summary>${id==='all'?'直接阅读':'Molio 筛选'}　${items.length} 份原件 · ${[...prompt(id)].length} 字符</summary><pre>${escape(prompt(id))}</pre></details>`).join('')
const css=read('style.css')
const js=`const pairs=[[1,2],[0,3],[0,1],[3,2]]
const buttons=[...document.querySelectorAll('[data-pair]')]
const cards=[...document.querySelectorAll('article')]
function show(i){
 buttons.forEach((b,n)=>b.setAttribute('aria-pressed',String(n===i)))
 cards.forEach((c,n)=>{c.hidden=!pairs[i].includes(n)})
 for(const n of pairs[i])document.getElementById('pair').append(cards[n])
}
buttons.forEach((b,i)=>{b.onclick=()=>show(i)})
show(0)
document.getElementById('expand').onclick=()=>{
 const visible=cards.filter(c=>!c.hidden).map(c=>c.querySelector('.memo'))
 const open=visible.some(el=>!el.open)
 visible.forEach(el=>el.open=open)
 if(open)visible[0].scrollIntoView({block:'nearest'})
}`
const html=`<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${hash(css)}; script-src ${hash(js)}; base-uri 'none'; form-action 'none'">
<title>两个模型接手同一项目 · Molio Lab</title><style>${css}</style></head><body>
<header><a href="index.html" class="brand">Molio <i>Lab</i></a><a href="decision.html#review">回看项目原件 ↗</a></header>
<main>
<section class="lead"><div><small>企业决策　/　跨模型实测　·　2026.12.16</small>
<h1>四份交接单都说先别发。<br>上周的名额还能沿用吗？</h1>
<p>周一 11 点，销售在等答复。DeepSeek Flash 和 GLM 5.4 分别读了全套材料和 Molio 筛选的材料。四份答复都建议暂缓群发。它们提到了上周的白名单，却都漏了一句提醒，周一能否续用还需确认。</p>
<a href="#compare">并排看答复 ↓</a>　<a href="#method">查输入和方法</a>　<a data-testid="stress-test" href="stress.html">试试四种变化 →</a></div>
<aside><small>决定范围的原件　/　E6</small>
<blockquote>撤销决议 01。<mark>6 月 12 日</mark>仅允许白名单客户试用，名额上限 8 家，禁止全量上线。</blockquote>
<p>这条决议能证明上周的批准范围。它没有交代周一能否续用，也没有要求立即停用。</p></aside></section>
<section id="compare"><div class="row"><h2>同一个任务，换个角度对照</h2><button id="expand">同步展开或收起正文</button></div>
<div class="options" role="group" aria-label="选择比较方式">${buttons.map((t,i)=>'<button data-pair="'+i+'">'+t+'</button>').join('')}</div>
<div id="pair">${cards}</div></section>
<section class="edit"><small>结合原件修订　/　Codex 建议稿</small><h2>如果现在要回复销售</h2>
<p>请先别群发。上周的决议只批准 6 月 12 日最多 8 家试用，实际启用了 6 家。今天能否续用、能否新增，都要等委员会确认。请先备好通知模板，14 点复审后按新签字范围逐家核对，再决定如何联系客户。</p>
<a href="decision.html#review">加入会后决议，看实际批准了什么 →</a>　<a href="stress.html#missing">移走签字原件，还能报数吗？ →</a></section>
<section id="method"><small>复核记录　/　每组一次 · 虚构业务材料</small><h2>筛选改变了什么？</h2>
<p>两家各读一次 13 份原件，再各与 11 份的版本对照。按 7 个预设关键词取 Molio CLI 字面检索的并集，按原顺序提供全文。只去掉 E3 预算和 E4 支出，仍保留销售意见、其他项目的签字批复和未签草案。每份请求少 110 个字符，约 7%。</p>
<p>DeepSeek 在筛选后省掉了财务数字，GLM 两次正文都没有展开财务信息。四次结论一致。本轮无法判断筛选能否稳定改善判断质量。两组都拿到了关键资料，未测试完全无资料作答。</p>
<details><summary>检索词、命中原件与审阅维度</summary>${trace.searches.map(({term,hits})=>'<p>'+term+'　'+hits.join('、')+'</p>').join('')}${criteria.map(([a,b])=>'<p><b>'+a+'</b>　'+b+'</p>').join('')}</details>
${materials}
<details><summary>调用设置、格式与引文判定</summary><p>顺序为 DeepSeek 全量、DeepSeek 筛选、GLM 筛选、GLM 全量。四个独立请求，均请求关闭深度思考，输出各限 2,048 token，服务默认采样。时长按单次请求记录，不含预检索。厂商计量不同，未核算实际费用。</p>
<p>JSON 按原始可见答复直接解析。四次都正常结束，三份可直接解析。GLM 全量组的阅读副本不计作格式通过。引文要求对应文件原文连续出现 6 至 80 字符，含标点及空白。匹配条数只描述原文可追溯性。业务点评由 Codex 阅读后撰写，未经独立盲评。</p></details></section>
</main><footer><a href="index.html">← Molio Lab</a><a href="models.html#q09">史料模型对照 →</a></footer>
<script>${js}</script></body></html>`
const dest=new URL('../../../../apps/landing-page/lab/compare.html',import.meta.url)
if(process.argv.includes('--check'))assert.ok(html===readFileSync(dest,'utf8'))
else writeFileSync(dest,html)
