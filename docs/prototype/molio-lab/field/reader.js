'use strict'
const {md,trace}=/*RECORD*/
const archive=/*ARCHIVE*/
const $=id=>document.getElementById(id)
function save(name,data,type){
 const link=document.createElement('a')
 link.href=URL.createObjectURL(new Blob([data],{type}))
 link.download=name
 link.click()
 setTimeout(()=>URL.revokeObjectURL(link.href),2000)
}
for(const button of document.querySelectorAll('[data-download]')){
 button.onclick=()=>save('魏徵碑研究库.zip',Uint8Array.from(atob(archive),c=>c.charCodeAt(0)),'application/zip')
}
$('saveReport').onclick=()=>save('魏徵碑研究.md',/*STANDALONE*/,'text/markdown;charset=utf-8')
$('saveTrace').onclick=()=>save('研究记录.json',JSON.stringify(trace,null,2),'application/json')
const original=trace.evidence.map(c=>({title:'卷 '+c.vol+' · 行 '+c.line,body:c.text,anchor:c.id}))
const saved=Object.entries(md).map(([title,body])=>({title,body}))
function highlight(root,text,term){
 const chunks=text.split(term)
 root.append(chunks.shift())
 for(const chunk of chunks){
  const mark=document.createElement('mark')
  mark.textContent=term
  root.append(mark,chunk)
 }
}
function show(tab){
 const term=$('query').value.trim()
 const find=items=>term?items.filter(x=>x.title.includes(term)||x.body.includes(term)):[]
 const a=find(original),b=find(saved)
 $('original').textContent='原文摘录　'+a.length+' / 7'
 $('saved').textContent='研究笔记　'+b.length+' / 9'
 if(!tab)tab=b.some(item=>item.title===term+'.md')||!a.length?'saved':'original'
 for(const id of ['original','saved'])$(id).setAttribute('aria-pressed',String(tab===id))
 const matches=tab==='original'?a:b.sort((x,y)=>Number(y.title===term+'.md')-Number(x.title===term+'.md'))
 $('hits').replaceChildren()
 if(!matches.length){
  $('hits').textContent=!term?'输入想找的词。':tab==='original'&&b.length?'原文摘录里没有这个说法，试试右侧的研究笔记。':'未找到包含这个词的材料。'
 }
 for(const [i,item] of matches.entries()){
  const details=document.createElement('details'),summary=document.createElement('summary'),text=document.createElement('pre')
  highlight(summary,item.title,term)
  highlight(text,item.body,term)
  details.append(summary,text)
  if(item.anchor){
   const a=document.createElement('a')
   a.href='#'+item.anchor
   a.textContent='在报告中查看 ↑'
   a.onclick=()=>$(item.anchor).querySelector('details').open=true
   details.append(a)
  }
  details.open=i===0
  $('hits').append(details)
 }
}
$('query').oninput=()=>show()
for(const button of document.querySelectorAll('[data-term]'))button.onclick=()=>{
 $('query').value=button.dataset.term
 show()
}
for(const id of ['original','saved'])$(id).onclick=()=>show(id)
show()
