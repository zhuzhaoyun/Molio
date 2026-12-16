import {createHash} from 'node:crypto'
import {createRequire} from 'node:module'
import {readFileSync,writeFileSync,mkdirSync} from 'node:fs'
import {join} from 'node:path'
import assert from 'node:assert/strict'
import {docs,steps,question,template,rule,memo,pathFor,stamp} from './case.mjs'
import {digest} from '../grounding.mjs'
const {zipSync,strToU8}=createRequire(new URL('../../../../apps/web/package.json',import.meta.url))('fflate')
const read=name=>readFileSync(new URL(name,import.meta.url),'utf8').replaceAll('\r\n','\n')
const record=JSON.parse(read('record.json'))
const hash=s=>"'sha256-"+createHash('sha256').update(s).digest('base64')+"'"
const snapshots=steps.map((s,i)=>{
 const trace=record[i]
 assert.equal(trace.after.at(-1).sha,digest(memo(s)))
 for(const {id,sha} of [...trace.added,...trace.cited])assert.equal(digest(docs.find(d=>d.id===id).md),sha)
 // A source-only archive, cut at this instant, with no answers or later documents.
 const files=Object.fromEntries(docs.slice(0,s.count).map(d=>['青屿软件/'+d.path,strToU8(d.md)]))
 const zip=Buffer.from(zipSync(files,{mtime:new Date(2026,11,16)})).toString('base64')
 return {...s,stamp:stamp(s),memo:memo(s),path:pathFor(s),zip,trace}
})
const data={steps:snapshots,docs,template,question}
const js='const model='+JSON.stringify(data).replaceAll('<','\\u003c')+'\n'+read('reader.js')
const css=read('style.css')
assert.doesNotMatch(js,/<\/script/i)
const html=`<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src ${hash(js)}; style-src ${hash(css)}; base-uri 'none'; form-action 'none'">
<title>上周已经拍板，周一为什么又要开会？ · Molio Lab 03</title><style>${css}</style></head>
<body><header class="wrap row"><a class="brand" href="index.html">Molio <i>Lab</i></a><nav class="row"><a href="#review">复盘决策</a><a href="#vault">查原件</a><a href="#take">带回团队</a></nav></header>
<main>
<section class="wrap hero">
<div><div class="eyebrow">企业知识库实录　 /　 第 03 期　 ·　 虚构案例</div>
<h1>上周已经拍板，<br>周一为什么又要开会？</h1>
<p>你刚接手「潮汐」项目。销售等着给 80 家客户发通知，研发说复测通过，手里的两份批复却互相矛盾。离下午的会还有三小时，你能给团队一个准话吗？</p>
<div class="row"><a class="primary" href="#review" id="start">接手周一的项目 →</a><a href="#method">Molio 做了什么？</a></div>
</div>
<div class="illustration" aria-hidden="true"><div class="gridpaper"></div>
<div class="folder"></div><div class="paper"><span>青屿软件　 /　 潮汐项目</span><b>扩大试用范围申请</b><div class="rule"></div><p>拟向 <mark>全部 80 家</mark> 签约客户开放</p><div class="lines"></div><div class="stamp">未签字</div></div>
<div class="cover"><b>06 / 15</b><span>周一复审会　14:00</span></div><div class="clip"></div>
</div></section>
<div class="band"><section class="wrap" id="review">
<div class="row heading"><div><small>青屿软件　 /　 项目交接</small><h2>${question}</h2></div><button id="advance" class="primary"></button></div>
<p class="hint">选择时间，查看当时在库的材料和交接单。${rule}</p>
<div id="timeline" role="group" aria-label="切换交接时间"></div>
<div class="work">
<article class="brief panel">
<div class="row between"><span id="badge"></span><small id="asof"></small></div>
<div aria-live="polite"><h3 id="verdict"></h3><p id="summary"></p></div>
<div id="facts"></div>
<div class="gap"><b>还不能确定</b><p id="gap"></p></div>
</article>
<aside class="panel" id="viewer"><div class="row between"><h4>核对原件</h4><a href="#vault" id="viewAll"></a></div>
<div id="source" tabindex="-1"></div><button id="back">↑ 回到刚才的依据</button>
</aside>
</div>
<div class="handoff panel"><div><small>项目负责人　/　建议行动</small><ul id="tasks"></ul></div><div><small>销售群　/　内部消息草稿</small><p id="message"></p></div></div>
<p class="hint"><a href="compare.html">看 DeepSeek Flash 和 GLM 5.4 写的四份会前交接单 →</a></p>
<div class="row between exports"><span id="saved"></span><button id="download" class="primary">下载这版交接单 ↓</button></div>
</section></div>
<section class="wrap" id="vault">
<small>实验记录　/　真实离线检索</small><h2>哪些文件能作数？</h2>
<p class="hint" id="scope"></p>
<div class="catalog"><div><h4>按关键词回看 Molio 的检索结果</h4>
<div id="terms" class="row" role="group" aria-label="查看已运行的搜索"></div>
<div id="hits"></div>
<details id="all"><summary id="allTitle"></summary><div id="files"></div></details>
</div><div class="history"><h4>找回以前的决定</h4><p>本次检索前已经写回的交接单可用来回顾当时的判断。审批范围仍需回到原件核实。</p>
<div id="history"></div></div></div>
<details id="method"><summary>怎样复现实验？</summary>
<p>青屿软件和潮汐项目均为虚构。前 8 份材料沿用 Molio Lab 企业样例，另 6 份为本期续写。页面按时间重放已有记录，不会向模型发送请求。</p>
<p>每一轮先把当时新增的文件放入独立实验库。Molio CLI 离线模块按 9 个词分别做字面搜索，文件名或正文包含该词即命中。Codex 选择原始文件、比较项目和日期、核对签字状态，整理行动建议。检索结果中的历史交接单单列，不能给正式决议增加权重。</p>
<p>每轮将交接单另存为 Markdown，再从新进程检索并读取历次版本，逐一核对 SHA-256。复跑脚本使用已写好的交接单，验证文件读写、检索和引用。这个案例没有测量模型准确率，也没有验证实际企业的权限体系。</p>
<button id="trace">下载截至所选时间的检索记录 ↓</button></details>
</section>
<section id="take" class="wrap panel"><div><small>在自己的 Molio 里复盘</small><h2>带一份项目库回去试试</h2><p id="takeLabel"></p><div class="row"><button id="pack" class="primary">下载原始材料 ↓</button><button id="template">下载通用提示词 ↓</button></div></div>
<div><b>解压后，在 Molio 打开「青屿软件」文件夹。</b><p>把下面这段话交给你配置的 AI。核对原件后，再把交接单存回库中。</p><blockquote id="prompt"></blockquote></div></section>
</main>
<footer class="wrap row"><a href="writing.html">← 第 02 期 · 个人写作</a><a href="research.html">第 01 期 · 史料研究</a><a href="models.html#q09">附录 · 模型对照</a><a href="index.html">返回 Molio Lab</a></footer>
<script>${js}</script></body></html>`
const site=new URL('../../../../apps/landing-page/lab/decision.html',import.meta.url)
const dest=process.argv[2]
if(dest==='--check')assert.ok(readFileSync(site,'utf8')===html,'Rebuild decision.html')
else{
 writeFileSync(site,html)
 if(dest){
  mkdirSync(dest,{recursive:true})
  for(const s of snapshots){
   writeFileSync(join(dest,s.path.split('/').pop()),s.memo)
   writeFileSync(join(dest,'青屿软件-'+s.name+'.zip'),Buffer.from(s.zip,'base64'))
  }
  writeFileSync(join(dest,'检索与写回记录.json'),read('record.json'))
  writeFileSync(join(dest,'复审提示词.md'),template)
  const complete=Object.fromEntries([
   ...docs.map(d=>[d.path,d.md]),...snapshots.map(s=>[s.path,s.memo])
  ].map(([name,text])=>['青屿软件/'+name,strToU8(text)]))
  writeFileSync(join(dest,'潮汐完整复盘库.zip'),zipSync(complete,{mtime:new Date(2026,11,16)}))
 }
}
