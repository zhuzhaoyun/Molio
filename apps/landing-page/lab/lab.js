'use strict'

const $ = id => document.getElementById(id)
const number = n => String(n).padStart(2, '0')
const escapeHtml = s => String(s).replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;')
const highlight = (text, target) => target
  ? text.split(target).map(escapeHtml).join('<mark>' + escapeHtml(target) + '</mark>')
  : escapeHtml(text)
const {batches, questions} = issue
const names = ['直接作答','整句检索','拆词检索']
const findings = [
  '直接作答找对了人，却写错了卷号。整句组没有检出目标段落，仍然给出了合格引文。',
  '三组都给出了正确答案和引文。这道题看不出检索带来的改善。',
  '整句组找到了原文。扩大检索范围后，目标段落被挤出前两段，拆词组的引文也不再符合原文。',
  '直接作答给出了完整引文。两组检索都没选中目标段落，引文都漏了「魏」字，拆词组还写错了卷号。',
  '三组都答对了车名。两组检索都没有选中目标段落，只有直接作答写对卷号。',
  '三组都知道人名，只有拆词组同时给出了能在本卷查到的引文。',
  '三组都答出祭礼名称「少牢」。只有拆词组的引文能在指定原文中核实。',
  '拆词组答对了，但依据来自第 3 题带入的片段。单独检索本题时没有找到目标段落。',
  '整句组没有选中卷 232。拆词搜索扩大了候选范围，送入了「行军司马李叔度曰」这句原文。',
  '直接作答未给出人名对应的官职。两种检索都找回了卷 283，模型也给出了可核对的原文。'
]

$('scores').innerHTML = batches.map(({totals}, i) =>
  `<div><span>${names[i]}</span><b>${totals.pass}<small> / 10</small></b><div class="ticks">${questions.map((_,j) => `<i class="${j<totals.pass?'on':''}"></i>`).join('')}</div></div>`
).join('')
$('metrics').innerHTML = batches.map(({totals,ms,input,output},i) =>
  `<p><b>${names[i]}</b>　答案正确 ${totals.correct} 题，卷号正确 ${totals.volume} 题，卷号与引文均正确 ${totals.cited} 题。本题检出 ${totals.direct} 处，整卷含 ${totals.found} 处目标依据。<br><small>整卷请求 ${(ms/1000).toFixed(1)} 秒　·　输入 ${input} / 输出 ${output} token</small></p>`
).join('')

// Map the scorer’s Han-only match back to the original, including punctuation.
function auditSource(index, k) {
  const r = batches[k].rows[index]
  const item = questions[index]
  const source = Array.from(item.text.matchAll(/\p{Script=Han}/gu))
  const chars = r.quote.match(/\p{Script=Han}/gu) || []
  const position = chars.length ? source.findIndex((_, start) =>
    chars.every((c, i) => source[start + i]?.[0] === c)
  ) : -1
  let match = ''
  if (position >= 0) {
    const end = source[position + chars.length - 1]
    match = item.text.slice(source[position].index, end.index + end[0].length)
  }
  const volume = r.vol === '-' ? '未报卷号' : r.vol === String(item.vol) ? '卷号一致' : '卷号不符，模型给出卷 '+r.vol
  const verdict = !chars.length ? '未提供引文'
    : position < 0 ? '在指定段落中未找到连续引文'
    : chars.length < 6 || chars.length > 32 ? '找到了文字，引文长度不符合要求'
    : !chars.join('').includes(item.answer) ? '引文未包含标准答案'
    : '去掉标点后引文连续匹配'
  const open = $('audit').hidden || $('audit').dataset.batch !== String(k)
  document.querySelectorAll('[data-audit]').forEach(b =>
    b.setAttribute('aria-expanded',String(open && Number(b.dataset.audit) === k)))
  $('audit').hidden = !open
  $('audit').dataset.batch = String(k)
  if (!open) return
  $('audit').innerHTML = `<b>${names[k]}　·　${escapeHtml(volume)}，${verdict}。</b>
    <p>底本卷 ${item.vol} · 行 ${item.line}　/　${match?'标出模型所引的文字':'仅标出参考答案'}　·　参考答案「${escapeHtml(item.answer)}」</p>
    <blockquote>${highlight(item.text,match || item.answer)}</blockquote>`
  $('audit').scrollIntoView({block:'nearest'})
}

function renderCase(index) {
  const item = questions[index]
  $('question').textContent = item.question
  $('tabs').innerHTML = questions.map((_,i) =>
    `<a href="#q${number(i+1)}" aria-label="第 ${i+1} 题" ${i===index?'aria-current="true"':''}>${number(i+1)}</a>`
  ).join('')
  $('example').href = index===3?'#q09':'#q04'
  $('example').textContent = index===3?'看找回原文的题 ↗':'看检索后退步的题 ↗'
  $('answers').innerHTML = batches.map(({rows},i) => {
    const r = rows[index]
    const quote = r.quote==='-'?'未提供引文':'「'+escapeHtml(r.quote)+'」'
    return `<article class="${r.pass?'pass':''}">
      <div class="row"><span>${names[i]}</span><small>${r.reason}</small></div>
      <h3>${escapeHtml(r.answer)} <small>${r.vol==='-'?'':'卷 '+escapeHtml(r.vol)}</small></h3>
      <p>${quote}</p>
      <button data-audit="${i}" aria-controls="audit" aria-expanded="false">${r.quote==='-'?'查看参考原文':'核对卷号和引文'}</button></article>`
  }).join('')
  $('audit').hidden = true
  $('audit').replaceChildren()
  $('answers').onclick = event => {
    const button = event.target.closest('[data-audit]')
    if (button) auditSource(index, Number(button.dataset.audit))
  }
  $('finding').textContent = findings[index]
  $('sent').open = false
  $('passages').innerHTML = [1,2].map(i =>
    `<h3>${names[i]} · ${i===1?item.whole.length:item.expanded} 卷候选</h3>` +
    item.passages[i].map(p => `<p><b>卷 ${p.vol} · 行 ${p.line}</b>　${highlight(p.text,item.answer)}</p>`).join('')
  ).join('') + `<h3>核对底本 · 卷 ${item.vol} · 行 ${item.line}</h3><blockquote>${highlight(item.text,item.answer)}</blockquote>`
  $('reference').href = item.url
  $('launch').href = '#try'+number(index+1)
  $('launch').textContent = '用第 '+number(index+1)+' 题试搜原文 →'
}

let active = null
function rank(text) {
  const tokens = text.match(/\p{Script=Han}+/gu) || []
  const grams = new Map()
  for (const word of tokens) {
    for (let n=2; n<=4; n++) {
      for (let i=0; i+n<=word.length; i++) grams.set(word.slice(i,i+n), n-1)
    }
  }
  return questions.map(item => {
    let score = 0
    for (const [term,value] of grams) if (item.text.includes(term)) score += value
    return {item,score}
  }).filter(r => r.score>0).sort((a,b) => b.score-a.score)
}

function clearTrial() {
  active = null
  $('quotation').value = ''
  $('save').disabled = true
  $('cite').hidden = true
  $('results').replaceChildren()
}
function search() {
  clearTrial()
  const hits = rank($('query').value)
  if (!hits.length) {
    $('results').textContent = '没找到相关段落。试试原文中的人名、地点或连续两个汉字。'
    return
  }
  const select = position => {
    active = hits[position].item
    $('results').innerHTML = `<div class="row"><b>卷 ${active.vol} · 底本行 ${active.line}</b><select aria-label="切换候选片段" id="choice">${hits.map(({item},i)=>
      `<option value="${i}">片段 ${i+1} · 卷 ${item.vol}</option>`).join('')}</select></div>
      <blockquote id="source"></blockquote>
      <button id="take">引用选中文字或整段 ↓</button>`
    $('choice').value = String(position)
    $('choice').onchange = e => select(Number(e.target.value))
    $('take').onmousedown = e => e.preventDefault()
    $('take').onclick = () => {
      const selection = window.getSelection()
      const inside = selection.rangeCount && $('source').contains(selection.getRangeAt(0).commonAncestorContainer)
      $('quotation').value = (inside && selection.toString().trim()) || active.text
      check()
    }
    $('cite').hidden = false
    $('quotation').value = ''
    check()
  }
  select(0)
}
function check() {
  if (!active) return false
  const quote = $('quotation').value.trim()
  const ok = quote.length>0 && active.text.includes(quote)
  $('save').disabled = !ok
  $('source').innerHTML = highlight(active.text,ok?quote:'')
  $('status').textContent = !quote?'候选段落可能答非所问，请先核对上下文。':ok?'文字逐字一致，请自行判断是否支持结论。':'未在当前片段找到原句，请核对字形与标点。'
  return ok
}
function download(name, body, type) {
  const a = document.createElement('a')
  a.href = URL.createObjectURL(new Blob([body], {type}))
  a.download = name
  a.click()
  setTimeout(() => URL.revokeObjectURL(a.href), 2000)
}
$('lookup').onsubmit = e => { e.preventDefault(); search() }
$('query').oninput = clearTrial
$('quotation').oninput = check
$('save').onclick = () => {
  if (!check()) return
  const body = ['# 史料核对笔记', '## 问题', '    '+$('query').value.trim(),
    '## 逐字摘录', '    '+$('quotation').value.trim(), '## 出处',
    `《资治通鉴》卷 ${active.vol} · 实验底本行 ${active.line}`, '底本 Git blob　'+issue.blob,
    '其他版本对读　'+active.url, '查询范围为十段摘录。保存时核对了原文字形和标点，含义需结合上下文判断。']
  download('Molio-卷'+active.vol+'-核对笔记.md',body.join('\n\n'),'text/markdown;charset=utf-8')
}
$('record').onclick = () => download('Molio-Lab-01.json',JSON.stringify(issue,null,2),'application/json')

function navigate(event) {
  if (location.hash==='#method') {
    if (!$('answers').childElementCount && !$('case').hidden) renderCase(8)
    $('method').open = true
    $('method').scrollIntoView()
    return
  }
  const [,mode,id,group] = /^#(try|q)(0[1-9]|10)(?:-([123]))?$/.exec(location.hash) || [null,'q','09']
  const index = Number(id)-1
  const practice = mode==='try'
  $('practice').href = '#try'+id
  $('compare').href = $('back').href = '#q'+id
  $('case').hidden = practice
  $('trial').hidden = !practice
  $('method').open = false
  $('practice').setAttribute('aria-current', String(practice))
  $('compare').setAttribute('aria-current', String(!practice))
  if (practice) {
    $('query').value = questions[index].question.split('？')[0]
    search()
  } else renderCase(index)
  if (group && !practice) {
    const batch = Number(group)-1
    auditSource(index,batch)
    const answer = document.querySelector('[data-audit="'+batch+'"]')
    answer.closest('article').scrollIntoView({block:'center'})
    answer.focus({preventScroll:true})
  } else if (event || practice) {
    const section = $(practice?'trial':'case')
    section.scrollIntoView()
    section.querySelector('h2').focus({preventScroll:true})
  }
}
window.addEventListener('hashchange',navigate)
navigate()
