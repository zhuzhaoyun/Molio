// Generate the public, standalone Lab index from the same sources as each reader.
import assert from 'node:assert/strict'
import {createHash} from 'node:crypto'
import {readFileSync,writeFileSync} from 'node:fs'
import {digest} from '../grounding.mjs'
import {steps,memo} from '../decision/case.mjs'
import {draft,outputs} from '../writing/story.mjs'
import {notes,standalone} from '../field/story.mjs'

const site=new URL('../../../../apps/landing-page/lab/',import.meta.url)
const read=name=>readFileSync(new URL(name,import.meta.url),'utf8').replaceAll('\r\n','\n')
const record=dir=>JSON.parse(read('../'+dir+'/record.json'))
const field=record('field')
const research=notes(field.evidence,field.blob)
for(const {name,sha} of field.saved)assert.equal(digest(research[name]),sha)
const writing=record('writing')
const essay=outputs(writing.cards)[draft]
assert.equal(digest(essay),writing.reuse.find(r=>r.name===draft).sha)
const handoff=memo(steps.at(-1))
assert.equal(digest(handoff),record('decision').at(-1).after.at(-1).sha)
const pieces=[
 {id:'decision',no:'03',title:'上周已经拍板，周一为什么又要开会？',category:'企业决策',art:read('folder.svg'),
  intro:'销售等着通知 80 家客户。翻过两份批复和一份没签字的草案，看看今天能答应客户什么。',
  source:'14 份项目材料 · 虚构案例',action:'复盘这次决策',file:'潮汐项目交接单',label:'交接单',md:handoff,
  next:'decision.html#review',try:'切换时间，核对签字决议',hint:'6 月 15 日会后版 · 虚构案例'},
 {id:'writing',no:'02',title:'当初为什么收藏这篇文章？',category:'个人写作',art:read('paper.svg'),
  intro:'读史时记下的一句追问，成了新文章的转折。沿着旁注，看看旧笔记怎样写进新稿。',
  source:'19 篇官网旧稿 · 9 份研究笔记',action:'对照旧稿读',file:'当初为什么收藏这篇文章？',label:'新稿',md:essay.replace(/\[\[(.*?)\]\]/g,'《$1》'),
  next:'writing.html#desk',try:'用我的笔记试写',hint:'文章与写作来源 · 开头为设想场景'},
 {id:'research',no:'01',title:'魏徵碑为何被推倒，后来又为何重立？',category:'史料研究',art:read('../field/plate.svg'),
  intro:'太宗感叹魏徵若在，能劝住自己。往前翻一卷，才发现早有人劝过他。原文怎么说？',
  source:'《资治通鉴》294 卷 · 7 处原文',action:'沿着史料追问',file:'魏徵碑研究',label:'报告',md:standalone(research),
  next:'research.html#reuse',try:'试搜写回的研究笔记',hint:'两篇研究笔记 · 附史料出处'}
]
const escape=s=>s.replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;').replaceAll('"','&quot;')
const source=readFileSync(new URL('issue-01.js',site),'utf8')
const issue=JSON.parse(source.split('const issue = ')[1].trim().slice(0,-1))
assert.equal(issue.model,'glm-5.4')
const number=i=>String(i+1).padStart(2,'0')
const labels=['直接作答','整句检索','拆词检索']
const rows=issue.batches.map(({rows,totals},k)=>{
 assert.equal(rows.filter(r=>r.pass).length,totals.pass)
 assert.equal(rows.length,issue.questions.length)
 const cells=rows.map(({pass},i)=>{
  const desc=labels[k]+' · 第 '+(i+1)+' 题 · '+(pass?'通过':'未通过')+' · '+issue.questions[i].question
  return `<a class="cell ${pass?'pass':'miss'}" href="models.html#q${number(i)}-${k+1}" aria-label="${escape(desc)}" title="${escape(desc)}">${pass?'✓':'–'}</a>`
 }).join('')
 return `<div class="matrix-row"><b>${labels[k]}</b>${cells}<strong>${totals.pass}<span>/${rows.length}</span></strong></div>`
}).join('')
const cards=pieces.map(p=>`<article class="${p.id}" data-case="${p.id}">
 <a class="cover" href="${p.id}.html" aria-labelledby="heading-${p.id}">${p.art}</a>
 <div class="text">
 <div class="meta"><span>${p.no}　/　${p.category}</span><small>${p.source}</small></div>
 <h2 id="heading-${p.id}"><a href="${p.id}.html">${p.title.replace('，','，<br>').replace('收藏','<br>收藏')}</a></h2>
 <p>${p.intro}</p>
 <div class="actions"><a href="${p.id}.html" data-testid="open-${p.id}">${p.action} →</a><button type="button" aria-haspopup="dialog" aria-controls="sample" data-preview="${p.id}">预览${p.label}</button></div>
 </div></article>`).join('')
const samples=Object.fromEntries(pieces.map(({id,label,hint,md,file,next,try:action})=>[id,{label,hint,md,file,next,action}]))
const js='const samples='+JSON.stringify(samples).replaceAll('<','\\u003c')+'\n'+read('hub.js')
const css=read('hub.css')
const hash=s=>"'sha256-"+createHash('sha256').update(s).digest('base64')+"'"
assert.doesNotMatch(js,/<\/script/i)
const logo=readFileSync(new URL('../images/home/logo-mark.png',site)).toString('base64')
const html=`<!doctype html>
<html lang="zh-CN"><head>
<meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:; script-src ${hash(js)}; style-src ${hash(css)}; base-uri 'none'; form-action 'none'">
<title>Molio Lab · 知识库工作实录与模型评测</title>
<meta name="description" content="从项目交接、个人写作和史料研究出发，查看 Molio 怎样检索本地资料、让 AI 对照原文并把成果存回来。可下载 Markdown，另附模型答卷与评测记录。">
<style>${css}</style></head><body>
<header class="wrap"><a class="brand" href="index.html"><img src="data:image/png;base64,${logo}" width="31" height="31" alt="">Molio <i>Lab</i></a>
<nav aria-label="实验室导航"><a href="#work">工作实录</a><a href="#models">模型评测</a><a href="../index.html#lab">返回官网 ↗</a></nav></header>
<main class="wrap">
<section id="work" aria-labelledby="title">
<div class="intro"><h1 id="title">有了知识库，<br>AI 能帮你<span>做什么？</span></h1>
<p>Molio 找回资料，Codex 核对出处、起草内容。写完后，Molio 把成果存回知识库。</p></div>
<div class="cases">${cards}</div>
<noscript>进入实录可阅读正文。预览、下载和交互需要启用 JavaScript。</noscript>
</section>
<section id="models" aria-labelledby="bench">
<a class="featured" data-testid="enterprise-trial" href="trial.html"><span>企业实测　/　4 个场景 · 16 份原答</span><b>移走一份批复，模型会说名额为零吗？ →</b></a>
<a class="featured" data-testid="enterprise-compare" href="compare.html"><span>企业实测　/　DeepSeek Flash × GLM 5.4</span><b>两个模型接手同一个项目，四份交接单都漏了什么？ →</b></a>
<a class="featured" data-testid="enterprise-stress" href="stress.html"><span>企业知识库　/　四组检索对照</span><b>授权到期、制度换版、同名批复、原件缺失，销售还能照办吗？ →</b></a>
<div><div class="kicker">模型评测　 /　 GLM 5.4 · ${issue.date.replaceAll('-','.')}</div>
<h2 id="bench">给同一个模型不同的材料，<br>答案会变好吗？</h2>
<p>同一组《资治通鉴》问题，分三种方式各答一次。<a href="models.html#q09">第 9 题</a>找回了关键原文，<a href="models.html#q04">第 4 题</a>却在检索后引错了原文。</p>
<div class="links"><a href="models.html#q09" data-testid="model-compare">逐题看答卷 →</a><a href="reports/index.html">历次实测报告 ↗</a></div></div>
<div class="matrix"><div class="legend"><b>点格子核对原答</b><small>✓ 通过　– 未通过</small></div>
<div class="matrix-row head" aria-hidden="true"><span>输入方式</span>${issue.questions.map((_,i)=>'<span>'+number(i)+'</span>').join('')}<span>通过</span></div>
${rows}
<p>答案、卷号、引文都对才通过。每组十题一并提交，可能用到其他题的材料。结果只适用于这次补测。<a href="models.html#method">评测方法</a></p></div>
</section>
</main>
<footer class="wrap"><span>Molio Lab　·　以上为已完成的实验，浏览无需调用模型。</span><a href="#work">回到实录 ↑</a></footer>
<dialog id="sample" aria-labelledby="sampleTitle">
<div class="cap"><h2 id="sampleTitle"></h2><button id="close" aria-label="关闭预览" autofocus>×</button></div>
<div id="body" tabindex="0" aria-label="成果正文"></div>
<div class="base"><a id="try"></a><button id="save">下载 Markdown ↓</button></div>
</dialog>
<script>${js}</script></body></html>`
const dest=new URL('index.html',site)
if(process.argv.includes('--check'))assert.ok(html===readFileSync(dest,'utf8'),'Run node hub/build.mjs')
else writeFileSync(dest,html)
