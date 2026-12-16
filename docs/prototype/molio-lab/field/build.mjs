import {readFileSync,writeFileSync,mkdirSync} from 'node:fs'
import {createRequire} from 'node:module'
import {createHash} from 'node:crypto'
import {join} from 'node:path'
import assert from 'node:assert/strict'
import {digest} from '../grounding.mjs'
import {title,lead,answer,follow,reply,insight,bound,cards,first,later,citation,notes,source,standalone} from './story.mjs'
const read=name=>readFileSync(new URL(name,import.meta.url),'utf8')
const trace=JSON.parse(read('record.json'))
const items=trace.evidence
assert.deepEqual(items.map(({text,...c})=>c),cards)
const md=notes(items,trace.blob)
for(const {name,sha} of trace.saved)assert.equal(digest(md[name]),sha)
const {zipSync,strToU8}=createRequire(new URL('../../../../apps/web/package.json',import.meta.url))('fflate')
const archive=Buffer.from(zipSync(Object.fromEntries(Object.entries(md).map(([name,text])=>['魏徵碑/'+name,strToU8(text)])),{mtime:new Date(2026,11,16)}))
const esc=s=>s.replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;')
const linked=ids=>ids.map(id=>{
 const c=items.find(x=>x.id===id)
 assert.ok(c.text.includes(c.quote))
 return `<article id="${id}">
 <div class="year">${c.year}<small>卷 ${c.vol}</small></div>
 <div class="entry"><h3>${c.label}</h3><p>${c.note}</p>
 <blockquote>${esc(c.quote)}</blockquote>
 <details class="source" data-source="${id}"><summary>核对原文　·　行 ${c.line}</summary>
 <div class="sheet"><small>《资治通鉴》${citation(c)}</small>
 <p>${esc(c.text).replace(esc(c.quote),q=>'<mark>'+q+'</mark>')}</p>
 <div><b>读到这里</b>　${c.limit}</div>
${c.variant?`<div class="variant"><b>版本对读</b>　${c.variant}</div>`:''}
 <a href="${c.url}" target="_blank" rel="noopener noreferrer">对读维基文库同卷 ↗</a></div></details></div></article>`
}).join('')
const logo=readFileSync(new URL('../../../../apps/landing-page/images/home/logo-mark.png',import.meta.url)).toString('base64')
const table=trace.search.map(r=>`<details><summary>${r.term}<b>${r.volumes.length} 卷</b></summary><p>${r.volumes.join('、')||'没有命中。Molio CLI 在本次使用的是连续字面匹配。'}</p></details>`).join('')
const json=data=>JSON.stringify(data).replaceAll('<','\\u003c')
const script=read('reader.js').replace('/*STANDALONE*/',()=>json(standalone(md))).replace('/*RECORD*/',()=>json({md,trace})).replace('/*ARCHIVE*/',()=>json(archive.toString('base64')))
const css=read('reader.css')
const hash=s=>"'sha256-"+createHash('sha256').update(s).digest('base64')+"'"
const html=`<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${hash(css)}; script-src ${hash(script)}; img-src data:; base-uri 'none'; form-action 'none'">
<meta name="description" content="用 Molio 在《资治通鉴》294 卷里追查魏徵碑的起落。逐段核对史料，追问谁曾劝过太宗，再把研究笔记带回本地知识库。">
<title>${title} · Molio Lab</title><style>${css}</style></head><body>
<header><div class="wrap row"><a class="brand" href="index.html"><img src="data:image/png;base64,${logo}" width="29" height="29" alt="">Molio <i>Lab</i></a>
<nav><a href="#study">读报告</a><a href="#reuse">查笔记</a><a href="#method">看过程</a><a href="models.html#q09" data-testid="lab-open">模型实测 ↗</a></nav></div></header>
<main>
<section class="hero"><div class="wrap heroGrid"><div>
<div class="eyebrow"><b>研究实录</b>　历史研究　/　01　·　2026.12.16</div>
<h1>唐太宗为什么推倒<br>魏徵的碑，又下令重立？</h1>
<p>用 Molio 从《资治通鉴》294 卷中追查魏徵碑的起落。第一篇报告写到太宗后悔亲征。再往前翻一卷，却发现他还后悔过一件恰好相反的事。</p>
<div class="actions"><a class="button" href="#study">沿着原文读 ↓</a><button data-download>下载研究笔记 ↓</button></div></div>
${read('plate.svg')}</div></section>
<div class="wrap strip"><b>这次研究如何完成</b><span>Molio 检索 294 卷</span><span>Codex 对读 7 处原文</span><span>Molio 写回并读回 9 篇笔记</span></div>
<div class="wrap page"><aside><small>本篇目录</small>
<a href="#study">01　碑的三次起落</a><a href="#again">02　谁曾劝过太宗</a><a href="#reuse">03　回到知识库</a><a href="#method">04　检索与复核</a>
<div class="asideNote">点开「核对原文」可以查看上下文、版本差异和每条材料能支持的判断。</div></aside>
<div class="paper">
<section id="study"><div class="eyebrow">01　/　研究报告</div><h2>一块碑，三次决定</h2><p class="intro">${lead}</p>
${linked(first)}
<div class="conclusion"><b>复碑意味着平反吗？</b><p>${answer}</p></div>
</section>
<section id="again"><div class="eyebrow">02　/　从第一篇笔记接着问</div>
<h2>${follow}</h2><p class="intro">${reply}</p>
<p class="bridge">第一篇报告保存后，我在 Molio 重新打开它，沿着“魏徵若在”这句话，回到前一卷查“谏征高丽”。这次找到的主角是褚遂良。</p>
${linked(later)}
<div class="conclusion"><b>两次后悔，方向相反</b><p>${insight}</p><p>${bound}</p></div></section>
<section id="reuse"><div class="eyebrow">03　/　成果回到知识库</div><h2>下次，用自己的话找回来</h2>
<p>“两次后悔”是研究时整理出的说法。把它写进笔记前，直接搜索 294 卷原文没有结果。写回后，再开一个进程，用这四个字找回了第二篇报告和三张关联卡。</p>
<div class="desk"><div class="row"><h3>试搜本次材料</h3><small>本机运行 · 不调用 API</small></div>
<div class="actions"><button data-term="两次后悔">两次后悔</button><button data-term="推碑与复碑">推碑与复碑</button><button data-term="褚遂良">褚遂良</button></div>
<input id="query" type="search" autocomplete="off" aria-label="搜索本次材料" value="两次后悔" maxlength="80">
<div class="metrics" aria-live="polite"><button id="original"></button><button id="saved"></button></div>
<div id="hits"></div>
<small>此处实时检索 7 段摘录和 9 篇笔记，按字面匹配标题或正文。关联卡也可能因链接命中。完整的 294 卷实验记录见下方。</small></div>
<div class="actions"><button class="button" data-download>下载 9 篇 Markdown 笔记 ↓</button><button id="saveReport">只下载研究报告 ↓</button></div>
<p class="caption">解压后在 Molio 中打开「魏徵碑」文件夹，搜索“两次后悔”。笔记含原文卡和双向链接，不含全书。下载不会改动你的知识库。</p>
</section>
<section id="method"><div class="eyebrow">04　/　实验记录</div><h2>哪些工作由 Molio 完成？</h2>
<p>在独立的本地实验库里，脚本调用 Molio CLI 离线模块分卷写入、字面检索、读取原文、保存笔记与再次检索。Codex 负责选词、选取材料、核对版本、提出解释和撰写。网页呈现已完成的研究。</p>
<p>这次沿用此前的魏徵碑选题。已知原句也用于复核。直接搜整句没有结果，换用“魏徵”找到 22 卷，写作时选用了卷 196、197、198。这个过程不能估算检索召回率，也没有证明某一模型更强。</p>
<h3>搜过哪些词？</h3><div class="queries">${table}</div>
<h3>研究成果能否再次找到？</h3>
<p>第一次只写入主报告，重新打开实验库，搜索“推碑与复碑”命中一份文件。完成追问并保存所有笔记后，再次搜索，实际结果如下。</p>
<div class="queries">${trace.reuse.map(r=>`<details><summary>${r.term}<b>${r.before.length} → ${r.after.length} 份</b></summary><p>${r.after.join('、')}</p></details>`).join('')}</div>
<p>每篇笔记均已通过写入后逐字读回检查。两篇报告各自在独立新进程中重新搜索并比对文件指纹。命中增加包含文件名和内部链接的贡献。</p>
<p>底本采用<a href="${source}" target="_blank" rel="noopener noreferrer">公开电子本</a>的古文栏，保留其录入差异。维基文库供对读，两个电子版本不构成两份独立史料。本文未完成独立史学审校。</p>
<small>Git blob　${trace.blob}</small><div class="actions"><button id="saveTrace">下载检索与核对记录 ↓</button><a href="models.html#q09">另看 GLM 5.4 史料问答 ↗</a></div>
</section></div></div></main>
<footer class="wrap row"><a href="index.html">← 返回 Molio Lab</a><a href="writing.html#turn">下一期 · 这条研究笔记怎样写进了新稿 →</a></footer>
<script>${script}</script></body></html>`
const site=new URL('../../../../apps/landing-page/lab/research.html',import.meta.url)
if(process.argv[2]==='--check')assert.ok(readFileSync(site,'utf8')===html,'Rebuild research.html')
else {
 writeFileSync(site,html)
 if(process.argv[2]){
  const dir=process.argv[2]
  mkdirSync(dir,{recursive:true})
  writeFileSync(join(dir,'魏徵碑研究库.zip'),archive)
  writeFileSync(join(dir,'研究记录.json'),JSON.stringify(trace,null,2))
  writeFileSync(join(dir,'魏徵碑研究.md'),standalone(md))
 }
}
