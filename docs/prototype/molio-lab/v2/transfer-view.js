function transferView(id){
 const {transfer,rerank}=v2
 const blog=id==='blog'
 const files=blog?transfer.plan.files:rerank.plan.names
 const {windows,results}=rerank[id]
 const labels=blog?['整句混合','广泛拆词','限量字面','限量语义']:['限量字面','限量语义']
 const tasks=results.map((r,i)=>({...r,metrics:blog?[...transfer.rows[i].arms.slice(0,2),...r.methods]:r.methods}))
 const known=tasks.filter(r=>r.v),unknown=tasks.filter(r=>!r.v)
 const hits=k=>known.filter(r=>r.methods[k].rank).length
 const gains=known.filter(r=>!r.methods[0].rank&&r.methods[1].rank).length
 const losses=known.filter(r=>r.methods[0].rank&&!r.methods[1].rank).length
 const rows=labels.map((label,k)=>{
  const list=known.map(r=>({...r,...r.metrics[k]}))
  const n=list.filter(r=>r.rank).length
  return `<div class="vrow" data-method="${k}"><b>${label}</b><span>${list.filter(r=>r.inPool).length} / ${known.length}</span><span>${list.filter(r=>r.rank===1).length}</span><span><strong>${n} / ${known.length}</strong><i style="width:${100*n/known.length}%"></i></span></div>`
 }).join('')
 const locationText=blog?'段':'行'
 return `<section class="resultsV2 transferV2">
 <div class="eyebrow">检索验证　/　${blog?'官网文章 · 观察问题后追加语义排序':'项目文档 · 换一批材料复核'}　/　离线记录</div>
 <h1>找对文件，能找对那句话吗？</h1>
 <p>限量检索在 ${known.length} 题里找到了 ${known.filter(r=>r.inPool).length} 份目标文件。沿用字面排序，前两段命中 ${hits(0)} 题。保留相同文件，改用本地语义排序后命中 ${hits(1)} 题。</p>
 <div class="actions"><a class="sub" href="#validation">${icon('back')} 史料与示例库</a>${['blog','docs'].map((k,i)=>`<a class="${k===id?'btn':'sub'}" data-group="${k}" href="#validation?group=${k}">${i?'项目文档 · 12 题':'官网文章 · 18 题 + 4 道缺资料题'}</a>`).join('')}</div>
 <div class="validationLayout"><div class="box summaryV2"><div class="vrow"><small>方法</small><small>文件入选</small><small>首段命中</small><small>前两段命中</small></div>${rows}</div>
 <aside><h3>语义排序多找回 ${gains} 题，漏掉原有的 ${losses} 题</h3>
 <p>${blog?'另外四题刻意缺少依据，四种方法仍都返回了片段。看到相似文字时，请先核对这段能否回答问题。':'第 2 题问旧版商品页为什么没有正文。字面排序找到了「纯客户端渲染」，语义排序却漏掉了它。'}</p>
 <a class="text" href="#validation?group=${blog?'docs':'blog'}">${blog?'换一批材料看效果':'回看官网文章'} ${icon('go')}</a></aside></div>
 <div class="between"><h2>逐题核对</h2><button class="sub" data-check-record>${icon('down')} 原始检索记录</button></div>
 <p>${files.length} 份材料共 ${windows} 个片段。每题预先指定一处原文，其他合理出处可能漏计。只测能否找到这段话，未让模型作答。限量检索最多选 12 份文件，语义排序使用本地 BGE 向量，未接入试搜页。</p>
 ${tasks.map((r,i)=>`<details class="probe" data-probe="${i}"><summary>${num(i+1)}　${safeText(r.q)}　·　${!r.v?'缺资料':r.methods[1].rank?(r.methods[0].rank?'两种限量方法均命中':'语义找回'):r.methods[0].rank?'语义漏掉':'两种限量方法均漏掉'}</summary>
 <p>${r.v?`目标　文件 ${r.v}（${safeText(files[r.v-1])}）· 第 ${r.line} ${locationText}　「${safeText(r.key)}」`:'未指定可回答的原文，以下只列候选位置，不计入命中率。'}</p>
 ${r.metrics.map((m,k)=>`<div class="diagnostic"><b>${labels[k]}</b><span>${m.top.map(([v,l])=>'文件 '+v+' / '+locationText+' '+l).join('　')}</span><strong>${!r.v?'需判断依据':m.rank?'第 '+m.rank+' 段命中':(m.inPool??r.inPool)?'未入前二':'文件漏选'}</strong></div>`).join('')}</details>`).join('')}
 <p>${unknown.length?'官网文章按 HTML 正文中的 p 元素编号。':'项目文档按 Markdown 原文件行号定位。'} 题目均为内部编写，未经独立审校。</p></section>`
}
