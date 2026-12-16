import {readFileSync,writeFileSync} from 'node:fs'
import {createHash} from 'node:crypto'
import assert from 'node:assert/strict'
import {report} from './review.mjs'
import {rubric} from './trial.mjs'

const read=path=>readFileSync(new URL(path,import.meta.url),'utf8').replaceAll('\r\n','\n')
const hash=s=>"'sha256-"+createHash('sha256').update(s).digest('base64')+"'"
const css=read('../compare/style.css')+read('report.css')
const js='const report='+JSON.stringify(report).replaceAll('<','\\u003c')+'\n'+read('report.js')
assert.doesNotMatch(js,/<\/script/i)
const html=`<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${hash(css)}; script-src ${hash(js)}; base-uri 'none'; form-action 'none'">
<title>同一份项目库，两家模型怎么判断？ · Molio Lab</title>
<style>${css}</style></head><body>
<header><a class="brand" href="index.html">Molio <i>Lab</i></a><a href="compare.html">上轮交接单 ↗</a></header>
<main>
<div class="intro"><small>企业知识库　 /　双模型实测　 ·　2026.12.17</small>
<h1 id="headline"></h1><p id="lead"></p></div>
<nav id="topics" aria-label="切换企业场景"></nav>
<section id="view">
<div class="row"><h2 id="task"></h2><a id="back">回看 Molio 检索与原件 ↗</a></div>
<div class="options" role="group" aria-label="对照条件或模型">
<button data-choice="0"></button><button data-choice="1"></button>
<button data-choice="2">DeepSeek 前后对比</button><button data-choice="3">GLM 前后对比</button>
</div>
<div id="pair" aria-live="polite"></div>
</section>
<section class="edit">
<small>复核基准　/　Codex 根据完整模拟库整理</small>
<div id="expected"></div>
</section>
<section id="method">
<h2>这 16 次怎么比？</h2>
<p>青屿软件和项目材料均为虚构。每组只改时间或增减一份文件。Molio CLI 按 9 个预设词检索文件名和正文，按原件顺序把命中的全文和路径交给模型。两家在同一条件下读到的文本完全相同。每次都是独立对话，没有提供点评和参考答案。</p>
<details><summary>判定标准与局限</summary>
<ol>${rubric.map(item=>'<li>'+item+'</li>').join('')}</ol>
<p>标签只评价核心业务判断，具体措辞、引文和操作建议另看点评。引用检查仅在当前输入中查找完整路径和引号内至少 6 个字符的单行片段，保留空格、标点及加粗符号。带引号的转述也会被检查。未逐字匹配不一定是编造，文字匹配也不代表引用得当。</p>
<p>这些点评由 Codex 撰写，未经独立盲评。每个条件只测一次，未设无资料或不补搜的模型对照组。结果不能用于模型排名，也不能估计 Molio 检索带来的提升。</p></details>
<details><summary>调用设置与用量</summary>
<p>DeepSeek Flash 先看原条件，GLM 5.4 先看变化后的条件。两家各调用 8 次，均请求关闭深度思考，每次最多输出 1,024 token，16 次均正常结束，无重试。下表按厂商返回的字段分别求和，缓存计量口径可能不同，不据此折算费用。</p>
<div id="usage"></div></details>
</section>
</main><footer><a href="index.html">← Molio Lab</a><a href="decision.html#review">回看潮汐项目时间线 →</a></footer>
<script>${js}</script></body></html>`
const dest=new URL('../../../../apps/landing-page/lab/trial.html',import.meta.url)
if(process.argv.includes('--check'))assert.ok(html===readFileSync(dest,'utf8'),'请更新实测报告')
else writeFileSync(dest,html)
