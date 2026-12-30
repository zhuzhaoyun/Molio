const v2=DB.v2
const labURL='#study?tab=6&item=8'
const deskURL='#desk?lib=history&item=8'
const deskLink=(lib,i=0)=>'#desk?lib='+lib+'&item='+i
const v2nav=[['feature','官网精选','#feature'],['study','实验室',labURL],['desk','本地试用',deskURL],['validation','检索验证','#validation']]
function syncTrialLink(){
 const link=$('[data-launch]')
 if(!link)return
 const index=Number($('#groundCheck [data-ground-note]')?.dataset.groundNote??8)
 const target=deskLink('history',index)
 link.href=target
 link.innerHTML=`用第 ${num(index+1)} 题试搜 ${icon('go')}`
 const nav=$('nav a[href^="#desk"]')
 if(nav)nav.href=target
}
function renderExperience(){
 const links=v2nav.map(([k,title,target])=>`<a href="${target}" ${k===path?'aria-current="page"':''}>${title}</a>`).join('')
 if(!v2nav.some(([k])=>k===path)){
  $('.brand').href='#feature'
  return
 }
 $('nav').innerHTML=links
 $('.brand').href='#feature'
 $('.demo').hidden=true
 $('.demo').style.display='none'
 $('footer').innerHTML=`<span>Molio Lab　/　V2.1 评审版 · 无在线调用</span><a href="#validation">验证记录与方法 ${icon('go')}</a>`
 document.title='Molio Lab · '+v2nav.find(n=>n[0]===path)[1]
 if(path==='study'){
  $('.crumb').innerHTML=`<a href="#feature">${icon('back')} 官网精选</a> /　实验室　/　史料专题 <button class="text" data-modal="info">${icon('info')} 研究说明</button>`
  const actions=$('.studyTools .actions')
  actions.innerHTML=`<a href="${deskURL}" class="btn" data-launch>用示例库试搜 ${icon('go')}</a>`
  syncTrialLink()
  const el=$('.readingFoot>div')
  el.insertAdjacentHTML('beforeend','<button class="text" data-study-file="md">下载研究报告</button>')
 }else if(path==='desk')restoreDesk()
}
function feature(){
 const runs=experiment.batches
 return `<div class="siteSlice">
 <div class="siteIntro"><span class="folio">官网首页 · 局部预览</span><span>接入你已经在用的 AI 助手</span><span class="siteModels">Claude Code　/　Codex　/　Gemini CLI</span></div>
 <section class="showcase">
 <div class="showCopy">
 <div class="eyebrow"><span class="stamp">实测</span> Molio Lab　·　首期　/　2026.12.15</div>
 <h1>翻遍 294 卷，<br>能找到那句话吗？</h1>
 <p>同一份《资治通鉴》十题卷，GLM 5.4 直接作答时，有 <b>${runs[0].totals.pass} 题</b>答对并给出准确出处。用 Molio 搜出相关原文交给它读后，有 <b>${runs[2].totals.pass} 题</b>通过。</p>
 <div class="actions"><a class="btn" data-feature-lab href="${labURL}">看十道题的实测 ${icon('go')}</a><a href="${deskURL}" class="text">试搜并保存引文 ${icon('go')}</a></div>
 <small>试搜只用十则摘录，完整实测覆盖 294 卷。<br>单次补测 · 实验脚本拆词检索 · 客户端默认设置不同</small>
 </div>
 <div class="bookSample">
 <div class="leaf"><div class="leafLabel"><span>资治通鉴</span><span>唐纪 · 卷二三二</span></div>
 <h2>谁当面反驳了李晟？</h2>
 <p>晟在凤翔，尝谓僚佐曰：“魏徵好直谏，余窃慕之。”行军司马<mark>李叔度</mark>曰：“此乃儒者所为，非勋德所宜。”</p>
 <a class="text" href="#study?tab=2&event=8">核对这段原文 ${icon('go')}</a></div>
 ${landscape()}</div></section>
 <div class="siteTitle"><div><small>示例知识库　/　离线体验</small><h2>换一组资料，亲手核对</h2></div>
 <a class="text" href="#desk?lib=mine">试用自己的文件 ${icon('go')}</a></div>
 <section class="sampleShelf">${v2.samples.map((lib,k)=>`<a class="box" data-sample="${lib.id}" href="${deskLink(lib.id,k===0?8:0)}">
 <div class="shelfArt">${cover([1,0,2][k])}</div>
 <div><small>${lib.type}　·　${k?'虚构练习':'公开摘录'}　·　${lib.docs.length} 份</small>
 <h3>${lib.title} ${icon('go')}</h3><p>${lib.summary}</p></div></a>`).join('')}</section></div>`
}
const groupNames={dev:'魏徵专题 · 开发题',new:'跨卷新题 · 同一部书',company:'企业决策 · 虚构',science:'科研阅读 · 虚构'}
const methodNames=['整句混合','广泛拆词','限量新排序','限量原排序']
function validation(){
 const {verification,control}=v2
 const selected=new URLSearchParams(location.hash.split('?')[1]).get('group')
 if(selected==='blog'||selected==='docs')return transferView(selected)
 const group=verification.groups.find(g=>g.name===selected)||verification.groups[1]
 const rows=group.rows.map((r,i)=>({...r,metrics:[...r.metrics,{...control.groups[group.name][i],count:r.metrics[2].count,inPool:r.metrics[2].inPool}]}))
 const stats=methodNames.map((name,k)=>{
  const m=rows.map(r=>r.metrics[k])
  const n=m.filter(v=>v.rank).length
  return `<div class="vrow"><b>${name}</b><span>${(m.reduce((s,x)=>s+x.count,0)/m.length).toFixed(1)}</span><span>${m.filter(x=>x.rank===1).length}</span><span><strong>${n} / ${m.length}</strong><i style="width:${100*n/m.length}%"></i></span></div>`
 }).join('')
 return `<section class="resultsV2"><div class="eyebrow">方法验证　/　本地实跑　·　未调用模型 API</div>
 <h1>少读一些卷，会漏掉原文吗？</h1>
 <p>12 道跨卷新题中，广泛拆词与保留原排序的限量检索都找回了 10 处。平均进入段落排序的卷数从 121.8 降至 12。这个指标只衡量候选范围，没有测量整条问答链路的速度。</p>
 <div class="actions"><a href="#validation?group=blog" class="sub" data-group="blog">换到真实文章与项目文档 ${icon('go')}</a>${['new','dev','company','science'].map(id=>`<a href="#validation?group=${id}" class="${id===group.name?'btn':'sub'}" data-group="${id}">${groupNames[id]}</a>`).join('')}</div>
 <div class="validationLayout"><div class="box summaryV2"><div class="vrow"><small>方法</small><small>平均候选</small><small>首段命中</small><small>前两段命中</small></div>${stats}</div>
 <aside><h3>${groupNames[group.name]}</h3><p>${({dev:'按题独立检查时，拆词找到 6 处。之前答卷的 7 处包含一次跨题借用。',new:'最后一行是事后诊断。候选范围相同，换回原排序就找回了高骈那一题。需要另备新题确认。',company:'12 份虚构文件，含过期审批和同名项目。命中有效批复并不保证模型会选用它。',science:'12 份虚构资料，涵盖勘误、方法和随访。这里只检查目标段落是否出现。'})[group.name]}</p>
 ${group.docs===12?`<button class="btn" data-replay="${group.name}">本机复跑 6 题</button><div id="replayed" role="status"></div>`:''}
 <a class="text" href="${group.docs===12?deskLink(group.name):labURL}">${group.docs===12?'用这组资料试搜':'回看问答实验'} ${icon('go')}</a></aside></div>
 <div class="between"><h2>逐题核对</h2><button class="sub" data-check-record>${icon('down')} 原始检索记录</button></div>
 <p>点开问题查看各方法的前两段位置。每题只认预先指定的原句。「卷」也指示例库中的文件序号。</p>
 ${rows.map((r,i)=>`<details class="probe" data-probe="${i}"><summary>${num(i+1)}　${r.query}？</summary>
 <p>目标　卷 ${r.vol} · 第 ${r.line} 行　「${r.answer}」</p>
 ${r.metrics.map((m,k)=>`<div class="diagnostic"><b>${methodNames[k]}</b><span>${m.top.map(([v,l])=>'卷 '+v+' / 行 '+l).join('　')}</span><strong>${m.rank?'第 '+m.rank+' 段命中':m.inPool?'已入候选，未入前二':'未入候选'}</strong></div>`).join('')}</details>`).join('')}
 <details class="probe"><summary>实验边界与复现方法</summary>
 <p>整句检索取前五卷。广泛拆词合并整句与双字全文结果，每词最多 100 卷。原排序按一至四字组合的重合度排序。限量策略按双字组合的文档频率加权，保留最多 12 份候选。新排序加入段落长度等因素。每段上限 350 个 UTF-16 代码单元。</p>
 <p>新史料题与魏徵题不重卷，仍出自同一本书。企业与科研为专门编写的两套小样本，各 6 题。题目和判据未经过外部审校。限量原排序为看到前三组结果后的附加实验。</p>
 <p class="hash">底本 Git blob　${verification.plan.blob}<br>算法 SHA-256　${verification.plan.engine}</p></details></section>`
}
document.addEventListener('click',event=>{
 const replay=event.target.closest('[data-replay]')
 if(replay){
  const id=replay.dataset.replay,lib=v2.samples.find(l=>l.id===id)
  const files=lib.docs.map(([,line])=>[line])
  const search=createSearch(files)
  const actual=lib.tasks.map(([query,n,a])=>{
   const result=selectPassages(files,search(query).candidates,query)
   return result.findIndex(p=>p.vol===n&&p.text.includes(a))+1
  })
  const exact=actual.every((rank,i)=>rank===v2.control.groups[id][i].rank)
  $('#replayed').innerHTML=`<p><b>限量原排序 · ${actual.filter(Boolean).length} / ${actual.length}</b><br>${exact?'逐题名次与记录一致':'与记录不一致，请核对资料'}。点题号查看候选片段。</p><div class="actions">${actual.map((rank,i)=>`<a class="sub" href="${deskLink(id,i)}">${num(i+1)} · ${rank?'第 '+rank+' 段':'未命中'}</a>`).join('')}</div>`
 }
 if(event.target.closest('[data-check-record]'))saveLocal('Molio-Lab-检索记录.json',JSON.stringify({verification:v2.verification,control:v2.control,transfer:v2.transfer,rerank:v2.rerank},null,2),'application/json')
})
