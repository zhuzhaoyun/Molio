import {readFileSync,writeFileSync,mkdirSync} from 'node:fs'
import {join} from 'node:path'
import {compare,evaluate,stability,sha,promptFor,papers} from './protocol.mjs'

const css=readFileSync(new URL('report.css',import.meta.url),'utf8')
const esc=value=>String(value??'—').replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;').replaceAll('"','&quot;')
const number=n=>String(n).padStart(2,'0')
const list=numbers=>numbers.map(number).join('、')||'无'
const title={standard:'五领域试行卷',...Object.fromEntries(papers.map(p=>[p.id,p.name])),evidence:'摘句核证',history:'史料问答',both:'摘句核证与史料问答'}
const label=plan=>title[plan.suite]+' · '+plan.maxTokens.toLocaleString('en-US')+' token · '+(plan.thinking==='default'?'默认设置':'请求关闭思考')
const metric=val=>val===undefined?'—':val+' / 10'
const sheet=(name,value)=>`<details class="detail"><summary>${name} ＋</summary><pre>${esc(value)}</pre></details>`

export function analyze(groups) {
  return groups.map(group=>{
    const runs=evaluate(group)
    return {planSHA:sha(group.plan),responsesSHA:sha(group.results),runs,pairs:compare(runs),stability:stability(runs,group.plan.rounds)}
  })
}
export function page(heading,body,subtitle='史料研究') {
  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'">
<title>${esc(heading)} · Molio Lab</title><style>${css}</style></head>
<body><header><div class="brand">Molio <em>Lab</em></div><span class="eyebrow">模型实测　/　${subtitle}</span></header>${body}
<footer>Molio Lab　·　公开材料小样本　·　仅供本次任务复核，不能推断通用能力排名</footer></body></html>`
}

function card(run,result,job,rounds) {
  const {rows,totals:t}=run
  const dots=rows.map((r,i)=>`<span class="${r.pass?'ok':'warn'}">${number(i+1)} ${r.pass?'✓':'×'}</span>`).join('')
  const dimensions=[...new Set(rows.map(r=>r.dimension).filter(Boolean))].map(name=>{
    const subset=rows.filter(r=>r.dimension===name)
    return name+' '+subset.filter(r=>r.pass).length+' / '+subset.length
  })
  const misses=rows.map((r,i)=>{
    if(r.pass)return ''
    const line=r.submitted??result.raw.split(/\r?\n/).find(s=>s.trim().startsWith(number(i+1)))
    return `<p><b class="warn">${number(i+1)}　${r.reason}</b>　${esc(r.question)}<br>原答　${esc(line)}<br>参考　${esc(r.reference)}</p>`
  }).join('')
  const via=rows.flatMap((r,i)=>r.via?.length&&!r.via.includes(i+1)?['第 '+number(i+1)+' 题的材料来自第 '+list(r.via)+' 题。']:[])
  if(t?.known!==undefined)dimensions.push('缺资料时正确保留 '+t.retained+' / '+t.unknown,'可答却放弃 '+t.falseAbstentions+' / '+t.known)
  const more=t?.direct===undefined?dimensions.join('　'):
    `卷号正确 ${metric(t.volume)}　·　本题找回 ${metric(t.direct)}　·　整卷覆盖 ${metric(t.found)}　${via.join('')}`
  return `<details class="answer"><summary class="grid">
    <b>${esc(run.target.split(':')[1])}<small>${rounds>1?'第 '+run.round+' 轮　':''}${run.name}　＋</small></b>
    <span data-label="交卷" class="${t?'ok':'warn'}">${run.status}</span>
    <span data-label="答案">${metric(t?.correct)}</span>
    <span data-label="出处">${metric(t?.cited)}</span>
    <strong data-label="严格通过">${metric(t?.pass)}</strong>
    <span data-label="整卷耗时　">${Number.isFinite(result?.ms)?(result.ms/1000).toFixed(1)+' 秒':'—'}</span>
  </summary><div class="body">
    ${t?`<div class="dots">${dots}</div><p>${more}</p>${misses||'<p>十题均通过。</p>'}`:'<p>这份答卷不参与计分或逐题对照。</p>'}
    ${result?`<p>${esc(result.started)}　·　HTTP ${esc(result.status)}　·　返回模型 ${esc(result.reported)}　·　停止原因 ${esc(result.stop??result.error)}<br>输入 ${esc(result.input)}　/　输出 ${esc(result.output)}　/　缓存读取 ${esc(result.cacheRead)} token</p>
    ${sheet('查看可见原答',result.raw||'无可见文本')}`:''}
    ${sheet('查看请求正文',promptFor(job.id))}
    <small>试卷 SHA-256　<code>${job.paperSHA}</code><br>判据 SHA-256　<code>${job.rubricSHA}</code></small>
  </div></details>`
}

function section({plan,results},{planSHA,runs,pairs,stability},i) {
  const complete=runs.filter(r=>r.totals).length
  const notes=pairs.map(p=>`<div class="pair"><b>${plan.rounds>1?'第 '+p.round+' 轮　':''}${esc(p.from)} → ${esc(p.to)}</b>
    <div><span class="ok">新增通过　${list(p.gain)}</span><span class="warn">原先通过、本次未过　${list(p.loss)}</span></div></div>`).join('')
  const stable=stability.map(s=>`<p>${esc(s.target)} · ${s.name}　${s.always===null?'只有 '+s.complete+' 份完整答卷，暂不计算稳定性':'每轮均通过 '+metric(s.always)+' 题。各题通过次数依次为 '+s.counts.join('、')}</p>`).join('')
  return `<section id="batch-${i+1}"><div class="row"><div>
    <div class="eyebrow">对照组 ${number(i+1)}　/　${plan.rounds} 轮</div><h2>${label(plan)}</h2></div><span>完整交卷 ${complete} / ${runs.length}</span></div>
    <div class="panel"><div class="grid head"><span>模型与条件 · 展开核对</span><span>交卷</span><span>答案</span><span>出处</span><span>严格通过</span><span>整卷耗时</span></div>
    ${runs.map((run,j)=>card(run,results[j],plan.jobs[j],plan.rounds)).join('')}</div>
    ${notes||'<p>同条件下没有两份可配对的完整答卷。</p>'}
${stable?'<h3 class="note">重复测试</h3>'+stable:''}
    <details class="detail"><summary>运行条件与计划指纹 ＋</summary>
    <p>每个请求独立提交十题。上限 ${plan.maxTokens} token，超时 ${plan.timeout/1000} 秒。采样使用服务默认值。未使用工具、历史消息或自动重试。实际内部推理方式未知，未核算费用。</p>
    <small>${plan.bankSHA?'试行题库 SHA-256':'底本 Git blob'}　<code>${plan.bankSHA??plan.blob}</code><br>计划 SHA-256　<code>${planSHA}</code></small></details>
  </section>`
}

function highlights(analysis) {
  const pairs=analysis.flatMap((a,i)=>a.pairs.map(p=>({...p,i})))
  const equal=pairs.find(p=>p.gain.length&&p.gain.length===p.loss.length)
  const changed=pairs.find(p=>p.kind==='split' && (p.gain.length||p.loss.length))
  const notes=[equal,changed].filter(Boolean).filter((p,i,a)=>a.indexOf(p)===i).map(p=>{
    const heading=p.fromPass===p.toPass
      ?`同为 ${p.toPass} / 10，错在不同题`
      :`严格通过从 ${p.fromPass} 题变为 ${p.toPass} 题`
    return `<a href="#batch-${p.i+1}"><b>${heading} ↘</b><span>${esc(p.from)} → ${esc(p.to)}</span>
      <span>新增通过 ${p.gain.length} 题，退步 ${p.loss.length} 题 · 第 ${p.round} 轮</span></a>`
  })
  return notes.length?'<div class="highlights">'+notes.join('')+'</div>':''
}

export function render(groups,analysis,{site=false}={}) {
  const runs=analysis.flatMap(a=>a.runs)
  const valid=runs.filter(r=>r.totals).length
  const finished=runs.filter(r=>r.status==='输出截断').length
  const dates=groups.flatMap(g=>g.results.flatMap(r=>r?.started?[r.started.slice(0,10)]:[])).sort()
  const standard=groups.some(g=>g.plan.bankSHA)
  const heading='同一份试卷，哪些题答得不一样？'
  const when=dates.length?[...new Set([dates[0],dates.at(-1)])].join(' 至 ')+' UTC':'未执行'
  const nav=groups.map(({plan},i)=>`<a href="#batch-${i+1}">${number(i+1)}　${label(plan)}</a>`).join('')
  return page(heading,`<main><div class="intro">
    <div class="row"><span class="eyebrow">${esc(when)}　·　${standard?'知识工作试行卷 · 虚构材料':'《资治通鉴》'}</span>${site?'<a href="index.html">← 报告目录</a>':''}</div>
    <h1>${heading}</h1><p>分别看答案和出处。两项都对才算严格通过。展开任意一行，核对失分原因、原答和实际送入的材料。横线表示该次没有可计分的完整答卷。</p>
    <div class="stats"><span><strong>${valid} / ${runs.length}</strong>完整交卷</span><span><strong>${finished}</strong>输出截断</span><span><strong>${runs.length-valid-finished}</strong>其他未完成</span></div>
    </div>${highlights(analysis)}<nav>${nav}</nav>${groups.map((g,i)=>section(g,analysis[i],i)).join('')}
    <section><h2>如何理解这些数字</h2>
    <p class="note">${standard?'按领域分别计算，答案与最小依据集合同时正确才通过。资料不足题应答未知且不引文档，出处列包含正确留空。跨文档卷提供全部材料，未单独测检索引擎。写作卷只测素材核查，成文质量另行评阅。':'摘句核证要求判断和最少证据编号都正确，多引一条也会失分。史料问答要求答案、卷号及连续引文均符合底本。只保留汉字后，引文须有 6 至 32 字并包含答案。检索组回放固定的检索片段，同卷题目会共享材料。'}</p>
    <p>每组只在同一轮、同一试卷和预算下比较模型，或在同一模型下改变检索材料。不同厂商的 token 计量和默认参数可能有差异。计时为单次整卷请求耗时，不含预先完成的检索。对照组之间不计算涨跌。</p></section></main>`,standard?'知识工作':'史料研究')
}

export function emit(dir,groups) {
  const analysis=analyze(groups)
  mkdirSync(dir,{recursive:true})
  const record={version:1,papers:papers.filter(p=>groups.some(g=>g.plan.jobs.some(j=>j.id===p.id))),groups,analysis}
  writeFileSync(join(dir,'report.json'),JSON.stringify(record,null,2)+'\n')
  writeFileSync(join(dir,'report.html'),render(groups,analysis))
  return analysis
}
