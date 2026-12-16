const $=id=>document.getElementById(id)
const set=(id,str)=>$(id).textContent=str
const all=selector=>document.querySelectorAll(selector)
const element=(type,str)=>{const n=document.createElement(type);n.textContent=str;return n}
const pressed=(b,on)=>b.setAttribute('aria-pressed',String(on))
let scenario,side,mode,selected
const doc=id=>side.files.find(d=>d.id===id)
function showFile(id){
 selected=id
 const d=doc(id)
 set('path',d.path)
 const found=side.results[mode].hits.includes(id)
 set('status',found?'已命中':'在库 · 未命中')
 $('status').classList.toggle('miss',!found)
 const quote=side.quotes.find(pair=>pair[0]===id)?.[1]
 const parts=quote?d.md.split(quote):[d.md]
 $('source').replaceChildren(parts[0])
 for(const part of parts.slice(1))$('source').append(element('mark',quote),part)
 for(const b of all('[data-doc]'))pressed(b,b.dataset.doc===id)
}
function fileButton(id,label,scroll=false){
 const b=element('button',label)
 b.dataset.doc=id
 b.onclick=()=>{
  showFile(id)
  if(scroll){$('paper').focus({preventScroll:true});$('paper').scrollIntoView({block:'center'})}
 }
 return b
}
function search(n){
 mode=n
 for(const b of all('[data-mode]'))pressed(b,Number(b.dataset.mode)===mode)
 const r=side.results[mode]
 set('count','库里共 '+side.files.length+' 份，命中 '+r.hits.length+' 份')
 const names=ids=>ids.map(id=>doc(id).path.split('/').pop().slice(0,-3)).join('、')
 const added=r.hits.filter(id=>!side.results[0].hits.includes(id))
 const delta=mode?(added.length?'补搜找回了'+names(added)+'。':'补搜没有增加文件。'):''
 let finding='本次核对所需的 '+r.matched.length+' 份依据都已命中。'
 if(r.missed.length)finding=names(r.missed)+'在库里，但这次没搜到。'
 if(r.missing.length)finding='当前库缺少潮汐会后签字原件。换搜索词也补不回这个文件。'
 set('finding',delta+finding)
 $('result').classList.toggle('warn',!!(r.missing.length+r.missed.length))
 set('required','本次需要核对的文件包括'+names([...r.matched,...r.missed])+(r.missing.length?'、潮汐会后签字决议（库中缺失）':'')+'。文件清单由案例作者指定，检索时没有把清单传给 Molio。')
 $('terms').replaceChildren()
 for(const {term,hits} of side.searches.slice(0,mode?side.searches.length:baselineCount)){
  const row=element('div','')
  row.append(element('b',term+' · '+hits.length))
  for(const id of hits)row.append(fileButton(id,doc(id).path.replace('原始材料/','').replace(/\.md$/,''),true))
  $('terms').append(row)
 }
 showFile(selected)
}
function choose(i){
 side=scenario.sides[i]
 for(const b of all('[data-side]')){
  const index=Number(b.dataset.side)
  pressed(b,index===i)
  b.textContent=scenario.sides[index].label
 }
 set('date',side.stamp+'　/　Codex 依据全库拟稿')
 set('answer',side.answer)
 set('why',side.reason)
 set('next',side.next)
 set('request',side.prompt)
 set('packet-title','核对模型输入 · '+side.results[1].hits.length+' 份命中原件 · '+[...side.input].length+' 字符')
 set('packet',side.input)
 $('packet').scrollTop=0
 set('download','下载当前 '+side.files.length+' 份原件 ↓')
 $('refs').replaceChildren(...side.quotes.map(([id])=>{
  const d=doc(id)
  return fileButton(id,d.path.replace('原始材料/','').replace(/\.md$/,''))
 }))
 selected=side.quotes[0][0]
 search(mode)
}
function navigate(){
 scenario=data.find(c=>'#'+c.id===location.hash)||data[0]
 for(const link of all('#scenarios a')){
  if(link.hash==='#'+scenario.id)link.setAttribute('aria-current','page')
  else link.removeAttribute('aria-current')
 }
 $('trial-link').href='trial.html#'+scenario.id
 set('change',scenario.change)
 set('question',scenario.task)
 set('note',scenario.note)
 mode=0
 $('hits').open=false
 choose(1)
}
for(const [i,c] of data.entries()){
 const a=element('a','0'+(i+1)+'　'+c.title)
 a.href='#'+c.id
 $('scenarios').append(a)
}
for(const b of all('[data-side]'))b.onclick=()=>choose(Number(b.dataset.side))
for(const b of all('[data-mode]'))b.onclick=()=>search(Number(b.dataset.mode))
function download(blob,extension){
 const a=element('a','')
 a.href=URL.createObjectURL(blob)
 a.download='青屿软件-'+(data.indexOf(scenario)+1)+'-'+(scenario.sides.indexOf(side)+1)+extension
 a.click()
 setTimeout(()=>URL.revokeObjectURL(a.href),15000)
}
$('download').onclick=()=>download(new Blob([Uint8Array.from(atob(side.zip),c=>c.charCodeAt(0))],{type:'application/zip'}),'.zip')
$('save-packet').onclick=()=>download(new Blob([side.input],{type:'text/plain;charset=utf-8'}),'.txt')
$('see-packet').onclick=e=>{
 e.preventDefault()
 $('payload').open=true
 $('packet-title').focus({preventScroll:true})
 $('payload').scrollIntoView({block:'start'})
}
window.addEventListener('hashchange',navigate)
navigate()
