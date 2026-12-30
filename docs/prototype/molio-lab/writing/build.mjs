import {createHash} from 'node:crypto'
import {mkdirSync,readFileSync,writeFileSync} from 'node:fs'
import {join} from 'node:path'
import assert from 'node:assert/strict'
import {digest} from '../grounding.mjs'
import {zip} from './library.mjs'
import {title,opening,sections,outputs,draft,next,prompt,hook} from './story.mjs'
const read=n=>readFileSync(new URL(n,import.meta.url),'utf8').replaceAll('\r\n','\n')
const trace=JSON.parse(read('record.json'))
const {cards,search,reuse}=trace
const notes=outputs(cards)
for(const r of reuse)assert.equal(digest(notes[r.name]),r.sha)
for(const c of cards){
 const body=['# '+c.title,c.file+' · '+c.date,c.url||'Molio Lab 第一期 · 魏徵碑研究库',...c.excerpts.map((s,i)=>'第 '+c.lines[i]+' 行\n\n> '+s.replace(/\[\[(.*?)\]\]/g,'《$1》')),'## 写进新稿',c.change,'[['+title+']]']
 notes['摘录/'+c.label+'.md']=body.join('\n\n')+'\n'
}
const archive=Buffer.from(zip.zipSync(Object.fromEntries(Object.entries(notes).map(([n,md])=>['写作笔记库/'+n,zip.strToU8(md)])),{mtime:new Date(2026,11,16)}))
const esc=s=>s.replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;')
const hash=s=>"'sha256-"+createHash('sha256').update(s).digest('base64')+"'"
const excerpt=notes[draft].split('\n').findIndex(l=>l.includes('存张周末要用的菜谱'))
assert.ok(excerpt>0)
const starter={topic:next,thought:'我想分清两种情况。什么时候只需要找回原文，什么时候还需要记住当时的想法？',source:{name:draft,line:excerpt+1,text:notes[draft].split('\n')[excerpt]}}
const code='const starter='+JSON.stringify(starter).replaceAll('<','\\u003c')+'\nconst cards='+JSON.stringify(cards).replaceAll('<','\\u003c')+'\nconst archive="'+archive.toString('base64')+'"\n'+read('desk.js')
assert.doesNotMatch(code,/<\/script/i)
const css=read('style.css')
const story=sections.map(({id,body},i)=>{
 const c=cards[i]
 assert.equal(c.id,id)
 return `<section id="${id}" class="pair">
 <div class="copy">${body.map(t=>t.startsWith('“太宗')?'<blockquote>'+esc(t)+'</blockquote>':'<p>'+esc(t)+'</p>').join('')}</div>
 <aside><small>0${i+1}　/　${esc(c.label)}</small>
 <q>${esc(c.quote)}</q><p>${esc(c.change)}</p>
 <details><summary>核对旧笔记</summary>
 <b>${esc(c.title)}</b>
 ${c.excerpts.map((s,k)=>'<small>实验库 · 第 '+c.lines[k]+' 行</small><p>'+esc(s)+'</p>').join('')}
 <a href="${c.url||'research.html#again'}" rel="noreferrer">${c.url?'官网原文 ↗':'回看上期研究 →'}</a></details></aside></section>`
}).join('')
const html=`<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${hash(css)}; script-src ${hash(code)}; base-uri 'none'; form-action 'none'">
<title>${title} · Molio Lab 02</title><style>${css}</style></head>
<body><header class="wrap"><a class="logo" href="index.html">Molio <i>Lab</i></a><nav><a href="#essay">读新稿</a><a href="#record">查记录</a><a href="#desk">试写</a></nav></header>
<main><section class="hero wrap"><div>
<small>个人写作实录　 /　 第 02 期　 ·　 2026.12.16</small>
<h1>当初为什么<br>收藏这篇文章？</h1>
<p>一篇讲剪藏的旧稿，一条读史时写下的疑问，怎么接成一篇新文章？跟着这次写作，看 Molio 从旧资料里找到了什么，Codex 又加了哪一层意思。</p>
<div class="actions"><a class="primary" href="#essay">对照着读 ↓</a><a href="#desk">用我的笔记试写 ↗</a></div></div>
<div class="board" aria-label="上期笔记的追问"><div class="sheet">
<small>摘自《两次后悔》　 /　 03</small>
<p>太宗说“魏徵若在”，<br><mark>当时还在的人说了什么？</mark></p>
<div class="ink">这句，留给下次写。</div></div>
<div class="pencil"></div></div></section>
<article id="essay" class="wrap"><div class="bar"><small>新稿　 /　 ${hook}</small><a href="#record">查看检索与写回记录 ↓</a></div>
<div class="pair intro"><div class="copy"><p>${opening}</p></div><div class="hint">沿正文读完短文，或展开旁注查出处。开头是设想的场景。实验用 19 篇官网存档和上期 9 份笔记代替私人资料。</div></div>
${story}</article>
<section id="record"><div class="wrap">
<small>幕后　/　独立实验库</small>
<h2>旧笔记怎么变成了下一篇选题？</h2>
<div class="process"><div><h3>先找材料</h3><p>Molio CLI 在 28 份 Markdown 里按字面检索。整句没找到，Codex 换成几个短词，从命中文件里选出 4 份。</p>
<details><summary>看 6 次搜索分别找到了什么</summary>${search.map(s=>'<p><b>'+esc(s.term)+'　·　'+s.hits.length+' 份</b><br>'+s.hits.map(esc).join('<br>')+'</p>').join('')}</details></div>
<div><h3>再决定怎么写</h3><p>剪藏指南建议把收藏转成可分享的见解。读史笔记恰好留下了一个问题。Codex 把两者放在一起，写出另一种用法，连同当时的疑问一起存。</p><a href="#turn">回看新稿的转折 ↑</a></div>
<div><h3>写回后，重新查找</h3><p>Molio 存下新稿和选题，另起进程重新检索。搜“找得到就够了”，从零条变成两条，两个文件都能读回。</p>
<details><summary>核对文件和命中数</summary>${reuse.map(r=>'<p><b>'+r.term+'　·　'+r.before.length+' → '+r.hits.length+'</b><br>'+r.hits.map(esc).join('<br>')+'</p>').join('')}</details></div></div>
<div class="ticket"><div><small>存入选题文件夹</small><h3>${next}</h3><p>${prompt}</p><a href="#desk">从这条选题接着写 ↓</a></div>
<div><button id="pack" class="primary">下载写作笔记库 ↓</button><small>新稿、选题和 4 份来源摘录<br>解压后用 Molio 打开文件夹</small></div></div></div></section>
<section id="desk" class="wrap"><small>动手试试　/　本地写作台</small><h2>从刚写完的文章，开始下一篇</h2>
<p>新稿里写菜谱的那段已经选好了。再挑一条旧笔记，或换成自己的文件，带走一份可在 Molio 里接着写的底稿。这里用浏览器筛选文字，不会调用模型或自动写入知识库。</p>
<div class="tools"><label class="primary" for="files">选择本机笔记<input id="files" type="file" multiple accept=".txt,.md" autocomplete="off"></label>
<button id="reset">清空并恢复示例</button><span id="notice" role="status"></span></div>
<small>只读取你选的 .md 或 .txt，最多 20 份，共 2 MB。文件留在本页内存里。换文件或恢复示例会替换当前底稿，请先下载保存。</small>
<div class="workspace"><div><label for="filter">01　从原文找一句</label><input type="search" id="filter" placeholder="搜文件名或原句，如「魏徵」" autocomplete="off"><small id="total" aria-live="polite"></small><div id="matches"></div></div>
<div><label for="topic">02　我想写什么？</label><input id="topic" maxlength="120" autocomplete="off" placeholder="给这篇文章拟个标题">
<label for="thought">03　当时为什么留下它？</label><textarea id="thought" rows="4" maxlength="4000" autocomplete="off" placeholder="我同意哪一点？还想追问什么？"></textarea>
<details open><summary>预览底稿与下一步提示词</summary><pre id="draft"></pre></details>
<button class="primary" id="export">下载 Markdown 底稿 ↓</button><small id="ready" role="status"></small></div></div></section>
</main><footer class="wrap"><a href="research.html">← 第 01 期　魏徵碑研究</a><a href="decision.html">第 03 期　企业决策复盘 →</a><a href="models.html#q09">附录 · 史料模型对照 ↗</a><a href="index.html">回到 Molio Lab</a></footer>
<script>${code}</script></body></html>`
const page=new URL('../../../../apps/landing-page/lab/writing.html',import.meta.url)
const dest=process.argv[2]
if(dest==='--check')assert.ok(readFileSync(page,'utf8')===html,'Rebuild writing.html')
else{
 writeFileSync(page,html)
 if(dest){
  mkdirSync(dest,{recursive:true})
  writeFileSync(join(dest,'写作笔记库.zip'),archive)
  writeFileSync(join(dest,'个人写作实录.md'),notes[draft].replace(/\[\[(.*?)\]\]/g,'《$1》'))
  writeFileSync(join(dest,'写作记录.json'),read('record.json'))
 }
}
