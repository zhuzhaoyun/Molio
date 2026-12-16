import {readFileSync,writeFileSync} from 'node:fs'
import {createRequire} from 'node:module'
import {createHash} from 'node:crypto'
import assert from 'node:assert/strict'
import {packets,rubric} from './trial.mjs'
import {digest} from '../grounding.mjs'
import {cases,baseline,words,taskFor,summarize} from './cases.mjs'
const {zipSync,strToU8}=createRequire(new URL('../../../../apps/web/package.json',import.meta.url))('fflate')
const read=name=>readFileSync(new URL(name,import.meta.url),'utf8').replaceAll('\r\n','\n')
const record=JSON.parse(read('record.json'))
const hash=s=>"'sha256-"+createHash('sha256').update(s).digest('base64')+"'"
const data=cases.map(c=>({...c,sides:c.sides.map((side,i)=>{
 const {files,searches}=record[c.id+'-'+i]
 assert.deepEqual(files,side.files.map(d=>({id:d.id,path:d.path,sha:digest(d.md)})))
 assert.deepEqual(searches.map(r=>r.term),words)
 for(const [id,quote] of side.quotes)assert.ok(side.files.find(d=>d.id===id)?.md.includes(quote))
 const results=[baseline,words].map(terms=>summarize(side,searches,terms))
 const source=Object.fromEntries(side.files.map(d=>['青屿软件/'+d.path,strToU8(d.md)]))
 const zip=Buffer.from(zipSync(source,{mtime:new Date(2026,11,16)})).toString('base64')
 return {...side,results,searches,zip,prompt:taskFor(c,side),input:packets[c.id+'-'+i].content}
})}))
const css=read('../compare/style.css')+read('style.css')
const js='const baselineCount='+baseline.length+',data='+JSON.stringify(data).replaceAll('<','\\u003c')+'\n'+read('reader.js')
assert.doesNotMatch(js,/<\/script/i)
const html=`<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${hash(css)}; script-src ${hash(js)}; base-uri 'none'; form-action 'none'">
<title>只改一个条件，销售还能照办吗？ · Molio Lab</title><style>${css}</style></head>
<body><header><a href="index.html" class="brand">Molio <i>Lab</i></a><a href="compare.html">回看两家模型的交接单 ↗</a></header>
<main>
<section class="intro">
<small>企业知识库　/　潮汐项目　·　虚构情境</small>
<h1>只改一个条件，销售还能照办吗？</h1>
<p>先切换条件，看给销售的答复会不会变。再点“补搜”，核对 Molio 找回了哪些原件。 <a href="#payload" id="see-packet">核对模型输入 ↓</a>　<a id="trial-link" href="trial.html">看两家模型的真实答复 →</a></p>
</section>
<nav id="scenarios" aria-label="选择情境"></nav>
<section id="desk">
<div class="work">
<small id="change"></small><h2 id="question"></h2>
<div class="options" role="group" aria-label="切换条件"><button data-side="0"></button><button data-side="1"></button></div>
<div class="reply" aria-live="polite"><small id="date"></small><h3 id="answer"></h3><p id="why"></p><p id="next"></p></div>
</div>
<div class="sheet">
<div class="row"><small>核对原件　/　点击切换</small><span id="status"></span></div>
<div id="refs"></div>
<div id="paper" tabindex="-1"><b id="path"></b><div id="source"></div></div>
</div>
</section>
<section id="lookup">
<div class="row"><h2>Molio 找齐依据了吗？</h2><div class="options" role="group" aria-label="检索方式"><button data-mode="0">原有 7 个词</button><button data-mode="1">补搜「授权」「核验」</button></div></div>
<div id="result" aria-live="polite"><b id="count"></b><span id="finding"></span></div>
<p id="note"></p>
<details id="hits"><summary>查看每个词命中的文件和原文</summary><div id="terms"></div></details>
<details><summary>如何判断是否找齐？</summary>
<p>以下数据来自四组独立的模拟情境。补充条款、公司制度、同名批复和交班记录都是为这轮测试新增的材料，不在前一轮模型输入中。</p>
<p>每组有两个独立的模拟知识库，只改变时间或增减一个文件。沿用交接单实测的 7 个检索词，再尝试增加两个根据本案例选的词。页面回放 Molio CLI 在文件名和正文中的字面检索，合并命中路径并去重。点上面的文件名也能查看库里没搜到的原件。</p>
<p id="required"></p>
<p>“找齐”只表示所列依据出现在检索结果中。其他项目的批复和过期制度也可能出现。上方销售建议由 Codex 对照完整材料撰写，未经业务人员复核。检索回放不发起模型请求。另页展示两家模型在补搜后给出的真实答复。</p>
</details>
</section>
<section class="edit"><small>在自己的 Molio 里复现</small><h2>把这份文件夹交给你的模型</h2>
<p>解压后单独打开「青屿软件」文件夹，用下面的提问生成销售答复。换条件时请另建库，避免把两组文件混在一起。只下载原件不会发起模型请求。</p>
<pre id="request"></pre><button id="download">下载当前原件</button>
<details id="payload"><summary id="packet-title">核对模型输入</summary>
<p>这里始终采用补搜后的 9 个词，切换上方检索方式只影响检索回放。正文按原件顺序排列，保留文件路径，同一条件下两家模型的输入完全相同。</p>
<button id="save-packet">下载这次提问和材料 ↓</button>
<pre id="packet" tabindex="0"></pre>
</details>
<details><summary>如何复核两次答复？</summary><ol>${rubric.map(item=>'<li>'+item+'</li>').join('')}</ol></details></section>
</main><footer><a href="decision.html#review">← 潮汐项目时间线</a><a href="compare.html">模型实测对照 →</a></footer>
<script>${js}</script></body></html>`
const dest=new URL('../../../../apps/landing-page/lab/stress.html',import.meta.url)
if(process.argv.includes('--check'))assert.ok(html===readFileSync(dest,'utf8'))
else writeFileSync(dest,html)
