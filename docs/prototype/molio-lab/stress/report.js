const $=id=>document.getElementById(id)
const el=(tag,text,cls)=>{
 const n=document.createElement(tag)
 n.textContent=text
 if(cls)n.className=cls
 return n
}
function section(label,cls,...children){
 const d=el('details','',cls)
 d.append(el('summary',label),...children)
 return d
}
const models=['DeepSeek Flash','GLM 5.4']
let current
function card(side,model){
 const r=side.answers[model]
 const a=el('article','')
 a.dataset.arm=r.arm
 a.dataset.model=r.target
 const label=el('span',r.verdict,r.verdict==='符合预期'?'pass':'caution')
 const head=el('div','','row')
 head.append(el('h3',models[model]),label)
 a.append(el('small',side.label+'　/　'+side.count+' 份材料'),head)
 const excerpt=el('div','','excerpt')
 for(const line of r.excerpts)excerpt.append(el('blockquote',line))
 a.append(excerpt,el('h4','Codex 复核'),el('p',r.note))
 const raw=el('pre',r.result.raw)
 raw.tabIndex=0
 const meta=r.result
 const stats=el('small',meta.reported+' · '+(meta.ms/1000).toFixed(1)+' 秒 · 输入 '+meta.input+' · 输出 '+meta.output+' token')
 const checks=section('核对文件路径与引号内的片段','check',el('b','答复中出现的完整路径'),el('p',r.paths.join('\n')))
 for(const q of r.quotes){
  const quote=el('div','','quote')
  quote.append(el('span',q.text),el('small',q.files.length?'原文见 '+q.files.join('、'):'未找到连续原文'))
  checks.append(quote)
 }
 const input=el('pre',side.input)
 input.tabIndex=0
 a.append(section('展开完整原答','original',stats,raw),checks,section('查看本次输入 · '+side.count+' 份原件','input',input))
 return a
}
function show(i){
 const [before,after]=current.sides
 for(const b of document.querySelectorAll('[data-choice]')){
  const n=Number(b.dataset.choice)
  if(n<2)b.textContent=current.sides[n].label
  b.setAttribute('aria-pressed',String(i===n))
 }
 const pair=i<2?[card(current.sides[i],0),card(current.sides[i],1)]:[card(before,i-2),card(after,i-2)]
 $('pair').replaceChildren(...pair)
}
function navigate(){
 current=report.find(c=>'#'+c.id===location.hash)||report.find(c=>c.id==='missing')
 for(const a of $('topics').children){
  if(a.hash==='#'+current.id)a.setAttribute('aria-current','page')
  else a.removeAttribute('aria-current')
 }
 $('headline').textContent=current.title
 $('lead').textContent=current.summary
 $('task').textContent=current.task
 $('back').href='stress.html#'+current.id
 $('expected').replaceChildren(...current.sides.map(s=>{
  const d=el('div','')
  d.append(el('h4',s.label),el('b',s.answer),el('p',s.reason))
  return d
 }))
 show(1)
}
for(const [i,c] of report.entries()){
 const a=el('a','0'+(i+1)+'　'+c.name)
 a.href='#'+c.id
 $('topics').append(a)
}
for(const [n,name] of models.entries()){
 const results=report.flatMap(c=>c.sides.map(s=>s.answers[n].result))
 const sum=k=>results.reduce((v,r)=>v+r[k],0).toLocaleString('zh-CN')
 $('usage').append(el('b',name),el('p','输入 '+sum('input')+'　缓存读取 '+sum('cacheRead')+'　输出 '+sum('output')+' token'))
}
for(const b of document.querySelectorAll('[data-choice]'))b.onclick=()=>show(Number(b.dataset.choice))
window.addEventListener('hashchange',navigate)
navigate()
