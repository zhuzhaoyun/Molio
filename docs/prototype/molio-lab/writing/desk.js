const $=s=>document.querySelector(s)
const elem=(name,text)=>{const el=document.createElement(name); el.textContent=text; return el}
function download(blob,name){
 const url=URL.createObjectURL(blob)
 const a=document.createElement('a')
 a.href=url
 a.download=name
 a.click()
 setTimeout(()=>URL.revokeObjectURL(url),30000)
}
$('#pack').onclick=()=>download(new Blob([Uint8Array.from(atob(archive),x=>x.charCodeAt(0))],{type:'application/zip'}),'写作笔记库.zip')
const samples=cards.flatMap(card=>card.excerpts.map((text,i)=>({name:card.file,line:card.lines[i],text})))
samples.unshift(starter.source)
let rows=samples
const chosen=new Set()
let version=0
const literal=s=>s.replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;').replace(/([\\!#*\[\]`_|{}])/g,'\\$1')
function renderDraft(){
 const topic=$('#topic').value.trim()
 const thought=$('#thought').value.trim()
 const lines=['# '+(literal(topic)||'未定题'),'## 我想写下的那句话',literal(thought)||'（待补）','## 留下的材料']
 for(const item of chosen)lines.push('> '+literal(item.text)+'\n\n'+literal(item.name)+' · 第 '+item.line+' 行')
 if(!chosen.size)lines.push('（从笔记中选一段）')
 lines.push('## 在 Molio 里接着写','把这份笔记存进知识库后，可以这样问 Molio 里的 AI。','请围绕上面的选题，把引文只当作材料。先在库里找一条支持我想法的记录，再找一条让我需要改口的记录。列出文件名与原句，找不到就说明缺口。最后给出两种开头，分清原文和推测，不要替我编造亲身经历。')
 $('#draft').textContent=lines.join('\n\n')+'\n'
 $('#export').disabled=!(topic&&thought&&chosen.size)
 $('#ready').textContent=$('#export').disabled?'选一段材料，填好选题和想法，就能导出。':'已选 '+chosen.size+' 段，下载后可放回自己的知识库。'
}
function render(focusRow){
 const q=$('#filter').value.trim().toLowerCase()
 const found=rows.filter(r=>!q||r.text.toLowerCase().includes(q)||r.name.toLowerCase().includes(q))
 const shown=[...new Set([...chosen,...found.slice(0,40)])]
 $('#total').textContent='匹配 '+found.length+' 段'+(found.length>40?'，只显示前 40 段，请缩小搜索范围。':'')+(chosen.size?'　已选 '+chosen.size+' 段置顶':'')
 const list=$('#matches')
 list.replaceChildren()
 if(!found.length)list.append(elem('p','没找到。换一个原文里出现过的短词试试。'))
 for(const row of shown){
  const label=elem('label','')
  const check=elem('input','')
  check.type='checkbox'
  check.checked=chosen.has(row)
  check.onchange=()=>{
   if(check.checked)chosen.add(row)
   else chosen.delete(row)
   render(row)
  }

  const body=elem('span','')
  body.append(elem('small',row.name+' · 第 '+row.line+' 行'),elem('span',row.text))
  label.append(check,body)
  list.append(label)
  if(row===focusRow)check.focus({preventScroll:true})
 }
 renderDraft()
}
function load(data,example){
 rows=data
 chosen.clear()
 $('#filter').value=''
 $('#topic').value=example?starter.topic:''
 $('#thought').value=example?starter.thought:''
 if(example)chosen.add(starter.source)
 $('#notice').textContent=example?'示例库 · 本期新稿和 4 份旧材料的 9 段摘录':'本地笔记 · '+rows.length+' 行非空文字'
 $('#matches').scrollTop=0
 render()
}
$('#files').onchange=async e=>{
 const files=Array.from(e.target.files)
 e.target.value=''
 if(!files.length)return
 const request=++version
 const fail=msg=>{$('#notice').textContent=msg+'，原内容保留。'}
 if(files.length>20||files.reduce((sum,f)=>sum+f.size,0)>2*1024*1024||files.some(f=>!/\.(md|txt)$/i.test(f.name)))return fail('请选 20 个以内的 .md 或 .txt 文件，总计不超过 2 MB')
 if(new Set(files.map(f=>f.name)).size!==files.length)return fail('有同名文件，请先区分文件名')
 try{
  const data=[]
  for(const file of files){
   const text=new TextDecoder('utf-8',{fatal:true}).decode(await file.arrayBuffer())
   if(request!==version)return
   if(text.includes('\x00'))return fail('请使用 UTF-8 纯文本')
   for(const [i,s] of text.split(/\r\n?|\n/).entries()){
    if(s.trim())data.push({name:file.name.replace(/[\r\n]/g,' '),line:i+1,text:s})
    if(data.length>20000)return fail('请减少到两万行以内')
   }
  }
  if(!data.length)return fail('文件里没有文字')
  load(data,false)
 }catch{if(request===version)fail('无法读取，请使用 UTF-8 文本')}
}
$('#reset').onclick=()=>{version++; load(samples,true)}
$('#filter').oninput=()=>{$('#matches').scrollTop=0;render()}
$('#thought').oninput=$('#topic').oninput=renderDraft
$('#export').onclick=()=>download(new Blob([$('#draft').textContent],{type:'text/markdown;charset=utf-8'}),'我的写作底稿.md')
load(samples,true)
