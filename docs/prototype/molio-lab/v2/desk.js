// Ephemeral, local-only trials. File text is never put in the URL or sent anywhere.
const deskSessions=new Map()
let localDocs=[],activeDesk=null,readingId=0
const mine={id:'mine',name:'我的文件',tasks:[]}
function setupDesk(){
 const params=new URLSearchParams(location.hash.split('?')[1])
 const id=params.get('lib')||'history'
 const lib=[...v2.samples,mine].find(l=>l.id===id)
 if(!lib)return null
 const item=Number(params.get('item')??(id==='history'?8:0))
 const query=lib.tasks[item]?.[0]||''
 let d=deskSessions.get(id)
 if(!d){
  const files=id==='mine'?localDocs:lib.docs.map(([name,text])=>({name,lines:[text]}))
  d={id,lib,files,index:createSearch(files.map(f=>f.lines)),notes:[],query:'',hits:[],active:0,scope:0,quote:'',status:''}
  deskSessions.set(id,d)
 }
 if(d.item!==item&&id!=='mine'){
  d.item=item
  runDesk(d,query)
 }
 return d
}
function runDesk(d,query){
 const q=query.trim().slice(0,160)
 const {candidates}=d.index(q)
 d.query=q
 d.scope=candidates.length
 d.hits=/[\p{Script=Han}]{2}/u.test(q)?selectPassages(d.files.map(f=>f.lines),candidates,q):[]
 if(d.id==='mine'){
  const pairs=grams(q,2)
  d.hits=d.hits.filter(h=>pairs.some(pair=>h.text.includes(pair)))
 }
 d.active=0
 d.quote=''
 d.status=''
}
function desk(){
 const d=activeDesk=setupDesk()
 if(!d)return '<p>该示例库不可用，请重新选择。</p><a class="btn" href="#feature">返回精选</a>'
 const personal=d.id==='mine'
 return `<div class="localIntro"><div><div class="eyebrow">客户端原型　/　本机运行</div><h1>从材料里，找一句能引用的话</h1></div>
 <button class="sub" data-how>如何在 Molio 中继续？ ${icon('go')}</button></div>
 <div class="workFrame">
 <aside class="vRail"><h3>知识库</h3>
 ${[...v2.samples,mine].map((l,k)=>`<a href="${deskLink(l.id,k===0?8:0)}" data-lib="${l.id}" ${l.id===d.id?'aria-current="true"':''}>${icon('book')} ${l.name}</a>`).join('')}
 <div class="noteRail" id="noteRail"></div></aside>
 <div class="localWork"><div class="between"><h2>${d.lib.name}</h2>
 ${personal?`<div class="actions"><button class="sub" data-pick>选择文件</button><button class="text" data-wipe>清空</button></div><input type="file" hidden multiple accept=".txt,.md" id="localPick">`:`<button class="text" data-download-vault>${icon('down')} 下载示例库</button>`}</div>
 <p class="contextV2">${personal?'仅在此页内存中读取 UTF-8 的 .md 或 .txt，最多 20 份、合计 2 MiB。不上传，不自动写回。':d.id==='history'?'十段公开摘录，供体验检索。完整实测用的是 294 卷。':'12 份虚构材料，供检索练习。'} 按中文连续双字查找候选，再按重合度选段。仅本地检索。</p>
 <div id="loadState" role="status"></div>
 <form id="localForm"><input id="localQuestion" maxlength="160" autocomplete="off" placeholder="输入具体问题，带上人名、项目名等线索" aria-label="本地搜索问题"><button class="btn">搜原文 ${icon('go')}</button></form>
 ${!personal?`<div class="localChoices"><label for="examplesV2">换一道题</label><select id="examplesV2">${d.lib.tasks.map(([q],i)=>`<option value="${i}">${num(i+1)}　${q}？</option>`).join('')}</select></div>`:''}
 <div id="localResults" aria-live="polite"></div></div></div>
 <p class="contextV2">刷新会清空本页试用记录。下载 Markdown 可保留笔记。来源匹配只检查文字是否连续出现，引用含义仍需对照上下文。</p>`
}
function restoreDesk(){
 const d=activeDesk
 if(!d)return
 $('#localQuestion').value=d.query
 if($('#examplesV2'))$('#examplesV2').value=String(d.item)
 if(d.id==='mine')$('#loadState').textContent=d.files.length?'已读取 '+d.files.length+' 份文件':'请选择文件后搜索。'
 renderNotes()
 showDeskResults()
}
function renderNotes(){
 $('#noteRail').innerHTML=`<h3>本页笔记 · ${activeDesk.notes.length}</h3>`+(activeDesk.notes.map((note,i)=>`<button data-read-note="${i}">${safeText(note.title)}</button>`).join('')||'<small>核对原文后可保存</small>')
}
function showDeskResults(){
 const d=activeDesk
 const area=$('#localResults')
 const hit=d.hits[d.active]
 if(!hit){
  area.innerHTML=`<div class="nohit">${!d.files.length?'选择本地文件，试着查找一条记录。':!d.query?'请输入要检索的问题。':'没有找到匹配段落。试试材料里出现过的连续两个字。'}</div>`
  return
 }
 const name=d.files[hit.vol-1].name
 area.innerHTML=`<div class="pickResults"><div class="actions">${d.hits.map((p,j)=>`<button data-segment="${j}" aria-pressed="${j===d.active}">片段 ${j+1}</button>`).join('')}</div><small>${d.files.length} 份材料 · ${d.scope} 份候选</small></div>
 <div class="sourceV2"><b>${safeText(name)}${d.id==='mine'?' · 行 '+hit.line:''}</b>
 <blockquote id="localOriginal">${safeText(hit.text)}</blockquote>
 <button class="text" data-take>选中原文摘录，或引用整段 ${icon('go')}</button></div>
 <label class="fieldV2" for="localQuote">待核对引文</label>
 <textarea id="localQuote" placeholder="摘录上方文字，或贴入一段想核实的引文"></textarea>
 <div id="verifyMsg" role="status"></div>
 <div class="actions"><button class="btn" data-record disabled>${icon('book')} 保存到本页笔记</button><button class="sub" data-export disabled>${icon('down')} 导出 Markdown</button></div>`
 $('#localQuote').value=d.quote
 updateCheck()
}
function updateCheck(){
 const d=activeDesk,h=d.hits[d.active]
 d.quote=$('#localQuote').value.trim()
 const quote=d.quote
 const ok=quote.length>0&&h.text.includes(quote)
 $('#verifyMsg').textContent=!quote?'候选片段可能答非所问，请先判断内容是否相关。':ok?'逐字匹配 · 只核对文字，含义请自行判断':'未逐字匹配当前片段，请核对字形、标点和出处。'
 $('#verifyMsg').className=ok?'validV2':''
 for(const b of document.querySelectorAll('[data-export],[data-record]'))b.disabled=!ok
 $('#localOriginal').innerHTML=ok?printRef(h.text,quote):safeText(h.text)
 return ok
}
function makeDeskNote(){
 const d=activeDesk,h=d.hits[d.active]
 const title=d.query
 const origin=d.files[h.vol-1].name+(d.id==='mine'?' · 行 '+h.line:'')
 // Literal Markdown code blocks keep arbitrary local file content inert.
 const literal=s=>s.split(/\r?\n/).map(l=>'    '+l).join('\n')
 const source=d.id==='history'?['对照阅读　'+chron.events[h.vol-1].url,'底本 Git blob　'+experiment.blob]:d.id==='mine'?[]:['示例性质　虚构材料']
 const body=['# 核对笔记',literal(title),'## 原文摘录',literal(d.quote),'## 出处',literal(d.lib.name+' / '+origin),...source,'保存时在所选片段中逐字匹配。含义与适用范围需另行判断。'].join('\n\n')
 return {title,body,source:{name:d.files[h.vol-1].name,line:h.line,quote:d.quote}}
}
function resolveCitation(note,files){
 const {name,line,quote}=note.source
 const index=files.findIndex(f=>f.name===name)
 if(index<0)return {status:'原文件不在当前文件中，以下为保存时的摘录。'}
 let match
 for(const [i,text] of files[index].lines.entries()){
  const pos=text.indexOf(quote)
  if(pos<0)continue
  if(match||text.indexOf(quote,pos+1)>=0)return {status:'多处匹配，无法唯一定位，请核对上下文。'}
  const start=Math.max(0,pos-60)
  match={vol:index+1,line:i+1,start,text:text.slice(start,pos+quote.length+60)}
 }
 if(!match)return {status:'原句已失效，当前同名文件中没有这段文字。以下为旧摘录。'}
 const status=(line===match.line?'同名文件仍有原句':'已重新定位')+' · 行 '+match.line+'，请核对上下文。'
 return {status,match}
}
function checkedBody(note){
 if(activeDesk.id!=='mine')return note.body
 return '当前文件核对结果　'+resolveCitation(note,activeDesk.files).status+'\n\n---\n\n'+note.body
}
function exportDeskNote(note){
 saveLocal('Molio-核对笔记.md',checkedBody(note),'text/markdown;charset=utf-8')
}
function deskDialog(title,body){
 $('#modalTitle').textContent=title
 $('#content').innerHTML=body
 $('dialog').showModal()
 $('dialog').scrollTop=0
}
async function readLocalFiles(input){
 const files=[...input.files]
 if(!files.length)return
 input.value=''
 const id=++readingId
 const state=$('#loadState')
 state.textContent='正在本机读取…'
 try{
  if(files.length>20||files.reduce((sum,f)=>sum+f.size,0)>2097152)throw Error('超过 20 份或 2 MiB。')
  if(files.some(f=>!/[.](md|txt)$/i.test(f.name)))throw Error('只支持 .md 和 .txt 文件。')
  if(new Set(files.map(f=>f.name)).size!==files.length)throw Error('文件同名，请先区分名称。')
  const next=await Promise.all(files.map(async f=>{
   const text=new TextDecoder('utf-8',{fatal:true}).decode(await f.arrayBuffer())
   if(text.includes('\0')||!text.trim())throw Error('请使用非空纯文本。')
   return {name:f.name,lines:text.split(/\r?\n/)}
  }))
  if(id!==readingId||!state.isConnected)return
  const index=createSearch(next.map(f=>f.lines))
  localDocs=next
  Object.assign(activeDesk,{files:next,index})
  runDesk(activeDesk,$('#localQuestion').value)
  restoreDesk()
 }catch(err){
  if(id===readingId&&state.isConnected)state.textContent='未替换当前材料。'+(err instanceof TypeError?'文件无法按 UTF-8 读取。':err.message)
 }
}
document.addEventListener('submit',e=>{
 if(e.target.id!=='localForm')return
 e.preventDefault()
 runDesk(activeDesk,$('#localQuestion').value)
 showDeskResults()
})
document.addEventListener('input',e=>{
 if(e.target.id==='localQuote')updateCheck()
 if(e.target.id==='localQuestion'&&activeDesk.query!==e.target.value.trim()){
  activeDesk.hits=[]
  activeDesk.query=e.target.value.trim()
  activeDesk.item=undefined
  $('#localResults').innerHTML='<p>点击「搜原文」查看新结果。</p>'
  if($('#examplesV2'))$('#examplesV2').selectedIndex=-1
 }
})
document.addEventListener('change',e=>{
 if(e.target.id==='localPick')readLocalFiles(e.target)
 if(e.target.id==='examplesV2'){
  const i=Number(e.target.value)
  activeDesk.item=i
  runDesk(activeDesk,activeDesk.lib.tasks[i][0])
  history.replaceState(null,'',deskLink(activeDesk.id,i))
  restoreDesk()
 }
})
document.addEventListener('click',e=>{
 if(path!=='desk'||!activeDesk)return
 const d=activeDesk,b=e.target.closest('button')
 if(!b)return
 const a=b.dataset
 if('pick' in a)return $('#localPick').click()
 if('wipe' in a){
  readingId++
  localDocs=[]
  deskSessions.delete('mine')
  $('#content').replaceChildren()
  render(false)
 }
 if('how' in a)return deskDialog('在 Molio 中继续',`<p>下载示例库并解压，在 Molio 的知识库管理器选择「打开知识库」，选中解压后的文件夹。也可以直接打开自己的资料库。</p><p>在「设置 → 运行时」确认自己的助手和模型。打开知识库对话，粘贴下面的问题。云端模型可能接收相关材料并消耗账户额度。</p><p>${safeText(d.query||'请先提出一个问题')}。请列出文件名和逐字引文，缺少资料时明确说明。</p><p>打开原文件复核，再使用「保存到知识库」。复测时请将产出笔记移出试验库。</p><button class="btn" data-close>返回试用</button>`)
 if('downloadVault' in a)saveLocal(d.lib.name+'.zip',Uint8Array.from(atob(d.lib.zip),c=>c.charCodeAt(0)),'application/zip')
 if('segment' in a){d.active=+a.segment;d.quote='';showDeskResults()}
 if('take' in a){
  const selection=window.getSelection()
  const inside=selection.rangeCount&&$('#localOriginal').contains(selection.getRangeAt(0).commonAncestorContainer)
  $('#localQuote').value=(inside&&selection.toString().trim())||d.hits[d.active].text
  updateCheck()
 }
 if('record' in a&&updateCheck()){
  const note=makeDeskNote()
  if(!d.notes.some(n=>n.body===note.body))d.notes.unshift(note)
  renderNotes()
  $('#verifyMsg').textContent='已保存到本页笔记 · 下载后可长期留存'
 }
 if('export' in a&&updateCheck())exportDeskNote(makeDeskNote())
 if('readNote' in a){
  const note=d.notes[+a.readNote]
  const locate=d.id==='mine'&&resolveCitation(note,d.files).match
  deskDialog('核对笔记',`<pre class="savedText">${safeText(checkedBody(note))}</pre><div class="actions">${locate?`<button class="btn" data-locate="${a.readNote}">查看当前原句</button>`:''}<button class="sub" data-note-export="${a.readNote}">${icon('down')} 导出 Markdown</button></div>`)
 }
 if('locate' in a){
  const note=d.notes[+a.locate],{match}=resolveCitation(note,d.files)
  if(!match)return
  $('dialog').close()
  Object.assign(d,{hits:[match],active:0,query:note.title,scope:1,quote:note.source.quote})
  restoreDesk()
  $('#localOriginal').scrollIntoView({block:'center'})
 }
 if('noteExport' in a)exportDeskNote(d.notes[+a.noteExport])
})
document.addEventListener('mousedown',e=>{if(e.target.closest('[data-take]'))e.preventDefault()})
