// Interactive walkthrough. Answers are authored examples, never live model output.
const savedNotes=new Set()
const example=d=>DB.examples[d]
const fileName=(d,ref)=>ref+'-'+example(d).files[Number(ref.slice(1))-1]+'.md'
const ask=d=>example(d).request+' 仅依据当前知识库。每个关键结论标出原文件和原文，证据不足时明确说不确定。'
const exampleLink=d=>href('work',{d})
function work(){
 const d=state.d, item=example(d)
 const paper=DB.papers[d]
 return `<div class="crumb"><a href="${href('home')}">${icon('back')} 实验室</a> / Molio 使用演示</div>
 <div class="workHeading"><div><h1>${item.question}</h1>
 <p>这是预写的问答示例。可以切换资料、核对原文，再把结论存成一篇笔记。</p></div>
 <button data-walk="try" class="sub">${icon('down')} 在 Molio 里亲自试</button></div>
 <div class="walkBar"><div class="switch">${topics.map(t=>`<a aria-current="${t===d?'page':'false'}" href="${exampleLink(t)}">${fields[t]}</a>`).join('')}</div><span>${item.vault}　/　${Object.keys(paper.docs).length} 份虚构材料</span></div>
 <div id="walk" class="box">${sessionView(d,false)}</div>
 <div class="useGrid"><section><h3>换成我的资料怎么问？</h3><p>在 Molio 打开自己的知识库，换掉模板里带括号的内容，就能用同样的方法核对资料。</p>
 <button class="text" data-walk="template">查看提问模板 ${icon('go')}</button></section>
 <section><h3>想看看模型会错在哪？</h3><p>进入模型评测，比较两份模拟答卷如何处理同一批材料。评分只用于短答题，不评价上面的示例笔记。</p>
 <a class="text" href="${href('test',{d,i:item.compare})}">查看逐题评测 ${icon('go')}</a></section></div>`
}

function sessionView(d,full){
 const item=example(d)
 const docs=DB.papers[d].docs
 const refs=full?Object.keys(docs):item.initial
 const answers=full?item.result:item.preview
 const saved=savedNotes.has(d)
 return `<div class="walkTop"><div>${icon('book')} <strong>${item.vault}</strong><span>示例知识库</span></div>
 ${full?`<button class="text" data-walk="reset">回到最初的资料 ↺</button>`:'<span>离线演示 · 不读取你的文件</span>'}</div>
 <div class="workDesk" data-stage="${full?'full':'start'}">
 <div class="library">
 <div class="libTitle">原始材料 <small>${refs.length}</small></div>
 ${refs.map(ref=>`<button data-source="${ref}" class="file"><code>${ref}</code>${item.files[Number(ref.slice(1))-1]}${item.initial.includes(ref)?'':'<small>新增</small>'}</button>`).join('')}
 ${saved?`<div class="libTitle">我的笔记</div><button class="file noteFile" data-walk="note">${icon('book')} ${item.output}</button>`:''}
 </div>
 <div class="answerArea">
 <div class="question">${item.question}</div>
 <div class="byline">${icon('book')} 知识库问答 <span>${item.periods[+full]}</span></div>
 <div aria-live="polite">${answers.map(([title,body,sources])=>`<div class="claim"><strong>${title}</strong><p>${body}</p>
 <div class="sources">${sources.map(ref=>`<button data-source="${ref}"><b>${ref}</b>${item.files[Number(ref.slice(1))-1]} ${icon('up')}</button>`).join('')}</div></div>`).join('')}</div>
 <div class="bottomStep">${full?
 saved?`<div class="saved"><b>${icon('tick')} 已存入本页示例库</b><small>刷新后清空，下载 Markdown 可保留笔记。</small></div><button class="btn" data-walk="note">打开笔记 ${icon('go')}</button>`:
 `<span>${item.hint}</span><button class="btn" data-walk="save">${icon('book')} 存入示例库</button>`:
 `<span>加入更多材料，同一个问题的答案会变吗？</span><button class="btn" data-walk="add">${item.action} ${icon('go')}</button>`}</div>
 </div></div>`
}
function noteText(d){
 const item=example(d)
 return ['# '+item.output,'> Molio Lab 虚构资料 · 示例笔记',item.question,
 ...item.result.map(([title,body,refs])=>'## '+title+'\n\n'+body+'\n\n出处　'+refs.map(ref=>'[['+fileName(d,ref).slice(0,-3)+']]').join('、'))].join('\n\n')+'\n'
}
function saveLocal(name,body,type){
 const a=document.createElement('a')
 a.href=URL.createObjectURL(new Blob([body],{type}))
 a.download=name
 a.click()
 setTimeout(()=>URL.revokeObjectURL(a.href),10000)
}
function walkthrough(e){
 const button=e.target.closest('[data-walk],[data-source]')
 if(!button||path!=='work')return
 const d=state.d,item=example(d)
 const {walk,source}=button.dataset
 if(['add','reset','save'].includes(walk)){
  if(walk==='save')savedNotes.add(d)
  $('#walk').innerHTML=sessionView(d,walk!=='reset')
  const target=walk==='save'?$('.bottomStep button'):$('.answerArea .sources button')
  target.focus({preventScroll:true})
  if(walk==='save')target.scrollIntoView({block:'nearest'})
  else $('.answerArea').scrollIntoView({block:'nearest'})
  return
 }
 if(walk==='zip')return saveLocal(item.vault+'-示例库.zip',Uint8Array.from(atob(item.zip),c=>c.charCodeAt(0)),'application/zip')
 if(walk==='md')return saveLocal(item.output+'.md',noteText(d),'text/markdown;charset=utf-8')
 let title,body,text
 if(source){
  title=fileName(d,source)
  body=`<p>${item.vault}　/　原始材料</p><div class="original">${DB.papers[d].docs[source]}</div><button class="sub" data-close>返回问答</button>`
 }else if(walk==='note'){
  title=item.output+'.md'
  body=`<p>示例笔记已出现在本页的知识库中。下载后放进解压出的资料目录，就能保留指向原文件的双链。</p>
  <div class="notePreview">${item.result.map(([label,desc,refs])=>`<h3>${label}</h3><p>${desc}</p><small>出处　${refs.map(ref=>fileName(d,ref)).join('、')}</small>`).join('')}</div>
  <div class="actions"><button class="btn" data-walk="md">${icon('down')} 下载 Markdown</button><button class="sub" data-walk="try">在 Molio 里亲自试</button></div>`
 }else{
  const own=walk==='template'
  title=own?'用自己的知识库提问':'在 Molio 里重做这次问答'
  text=own?item.template+' 每条结论标注资料出处，找不到证据时明确说明。':ask(d)
  body=`${own?'<p>打开自己的知识库，在「问答」中粘贴模板，替换【】中的内容。</p>':
  `<ol class="recipe"><li>下载并解压「${item.vault}」，里面只有 ${item.files.length} 份 Markdown 原始材料，不含答案。</li>
  <li>在 Molio 中选择「打开知识库」，选中解压后的资料文件夹。</li>
  <li>点整个知识库的「问答」，选择已配置的模型，粘贴下方问题。</li>
  <li>点开引用核对原文，再点回答下的「保存到知识库」。</li></ol>
  <button class="btn" data-walk="zip">${icon('down')} 下载示例知识库</button>`}
  <textarea aria-label="在 Molio 中提问" class="askText" readonly></textarea>
  <div class="actions"><button class="sub" data-copy>${icon('copy')} 复制${own?'模板':'问题'}</button></div>
  <p class="privacy">本页不调用模型。在 Molio 使用云端模型时，问题和相关材料可能发送给模型提供方，并可能产生费用。</p>`
 }
 $('#modalTitle').textContent=title
 $('#content').innerHTML=body
 if(text)$('textarea').value=text
 if(!$('dialog').open)$('dialog').showModal()
 $('dialog').scrollTop=0
}
document.addEventListener('click',walkthrough)
