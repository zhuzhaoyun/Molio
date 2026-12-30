const trial=DB.trial
function fileRank(row,mode){
 return row[mode+'Evidence']??(row[mode].indexOf(row.target)+1)
}
function sourceTrace(e,i,expanded){
  const whole=trial.search[0],columns=['全文','混合'],methods=['fts','hybrid']
  const pair=whole.rows.filter(row=>row.idx===i)
  return `<details class="probe" ${expanded?'open':''}><summary><span>${num(i+1)}　${pair[1].query}</span><small>卷 ${e.vol}</small></summary>
  <div class="trace">${pair.map(row=>`<div><b>${row.kind?'日常提问':'原文短语'}　${row.query}</b>${trial.search.map((run,r)=>{
   const record=run.rows.find(x=>x.idx===i&&x.kind===row.kind)
   return methods.map((mode,j)=>{
    const rank=fileRank(record,mode)
    const files=record[mode+'Files']??record[mode].map(v=>'卷'+v+'.md')
    return `<div><small>${r?'分段':'整卷'} · ${columns[j]}</small><span>${files.map((file,k)=>`<em class="${rank===k+1?'found':record[mode][k]===e.vol?'near':''}">${file.slice(1,-3)}</em>`).join(' ')||'无返回'}</span></div>`
   }).join('')
  }).join('')}</div>`).join('')}</div>
  <p>目标原句　${e.quote}</p><a class="text" href="#study?tab=2&event=${i}">查看上下文 ${icon('go')}</a></details>`
}
function searchReview(){
 const [whole,parts]=trial.search
 const methods=['fts','hybrid']
 const summary=trial.search.map((run,r)=>[0,1].map(kind=>{
  const rows=run.rows.filter(row=>row.kind===kind)
  return `<div class="scoreLine"><span>${r?'分段':'整卷'} · ${kind?'日常提问':'原文短语'}</span>${methods.map(mode=>{
   const n=rows.filter(row=>fileRank(row,mode)).length
   return `<strong class="${n===rows.length?'found':''}">${n} / ${rows.length}</strong>`
  }).join('')}</div>`
 }).join('')).join('')
 const cases=chron.events.map((e,i)=>sourceTrace(e,i,i===3)).join('')
 return `<div class="readingGrid review"><div><h2>同一件事，换个问法还搜得到吗？</h2>
 <p>在两份只含《资治通鉴》原文的库中，用同样的 10 组问题检索。前五个文件里有一份包含指定卷的目标原句，就算命中。</p>
 <div class="box scoresheet"><div class="scoreLine"><small>命中题数</small><small>全文检索</small><small>混合检索</small></div>${summary}</div>
 <p>整卷共 ${whole.indexed} 个文件，分段后共 ${parts.indexed} 个文件。每段最多 1,200 个 UTF-16 代码单元，尽量保留完整段落。混合检索结合了全文检索与本地向量检索。</p></div>
 <aside class="box audit"><div class="eyebrow">查错一例　/　卷 196</div><h3>找到了卷，还差一段</h3>
 <p>搜「谁去辅导太子打消了储位疑虑」，分段混合检索的第 2 个结果来自卷 196，却没写到这次任命。换用「忠直无逾魏徵」，第 1 个结果就含原句。</p>
 <p>分段后，日常提问有 2 题找到目标卷，只有 1 题找到目标原句。整卷和分段命中的也不是同一题。查报告时，可以点引文再看前后文。</p>
 <button class="text" data-tab="5">给定原文，看看模型读得怎样 ${icon('go')}</button></aside></div>
 <div class="review"><h3>逐题查前五个文件</h3>
 <p>编号依次为卷号、分段号。<b class="found">绿色</b>含目标原句，<b class="near">赭色</b>只命中同卷。整卷命中仅代表文件含原句，搜索摘要未必显示原句。</p>
 ${cases}
 <details class="probe"><summary>复核实验条件与局限</summary>
 <p>每次检索都排除了研究笔记与报告。10 处材料仅分布在 8 卷，原文词从已知摘句中选取，日常问法由研究者拟定。这里只检验指定证据能否找回，其他材料也可能相关。分段会改变文件数量、长度和排序，无法单独归因。此实验没有让模型改写查询，不能据此判断整库问答的表现。</p>
 <p>${whole.model} · 每文件最多 ${whole.maxChunks} 块，每块最多 ${whole.chunkChars} 个代码单元。按分块函数核查，整卷有 2 处摘句进入向量输入范围，分段有 10 处。进入范围不保证召回。</p>
 <p class="hash">底本 Git blob　${whole.blob}<br>问题 SHA-256　${whole.probesSHA}<br>向量权重 SHA-256　${whole.modelSHA}</p>
 <button class="sub" data-trial="search">${icon('down')} 下载检索记录</button></details></div>`
}
const safeText=value=>String(value).replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;')
const choices={A:'支持',B:'矛盾',C:'证据不足'}
const countOf=(list,field)=>list.filter(item=>item[field]).length
const labelModel=r=>r.model.replace('deepseek-flash','DeepSeek Flash').replace('glm-','GLM ')
function answerCard(r){
 const scores=scoreSheet(r.raw||'',trial.questions)
 const complete=r.stop==='end_turn'&&scores.every(s=>s.valid)
 const status=r.stop==='max_tokens'?'输出截断':r.status!==200?'请求失败':'未完整交卷'
 const bySkill=[...new Set(trial.questions.map(q=>q.skill))].map(name=>{
  const rows=scores.filter((_,j)=>trial.questions[j].skill===name)
  return `<span>${name} <b>${countOf(rows,'pass')}/${rows.length}</b></span>`
 }).join('')
 return `<article class="box answerCard"><h3>${labelModel(r)}</h3>
 <div class="total ${complete?'found':'near'}">${complete?countOf(scores,'pass')+' / 10':status}</div>
 <small>${complete?'严格通过　·　判断 '+countOf(scores,'answer')+' / 10　引文 '+countOf(scores,'cited')+' / 10':'有效作答 '+countOf(scores,'valid')+' 题　·　不评阅读能力'}</small>
 <div class="skillLine">${complete?bySkill:'没有完整答卷，分项缺测'}</div>
 <div class="answerKeys">${scores.map((s,i)=>`<button data-check="${i}" aria-label="第 ${i+1} 题，${s.reason}" class="${s.pass?'ok':s.valid?'miss':''}">${i+1}</button>`).join('')}</div>
 <p>${(r.ms/1000).toFixed(2)} 秒　·　输出 ${r.output??'未知'} tokens</p>
 <details><summary>原始答卷与用量</summary><pre>${safeText(r.raw||'未返回文本')}</pre>
 <small>${safeText(r.reported||r.model)} · ${safeText(r.stop||r.code)}<br>input_tokens　${r.input??'未知'}<br>cache_read_input_tokens　${r.cacheRead??'未知'}<br>output_tokens　${r.output??'未知'}<br>${r.started.slice(0,19).replace('T',' ')} UTC</small></details></article>`
}
function checkCase(i){
 const q=trial.questions[i]
 const rows=trial.answers.flatMap((group,k)=>group.map(r=>{
  const s=scoreSheet(r.raw||'',trial.questions)[i]
  const line=r.raw?.split('\n').find(t=>t.trim().startsWith(q.id))
  const tag=s.valid?choices[line.trim().split(/\s+/)[1]]:'缺测'
  return `<div class="caseVerdict"><span>${labelModel(r)} <small>${k?'第二轮':'首轮'}</small></span>
  <span>${tag}　<code>${s.valid?safeText(line.trim().split(/\s+/).slice(2).join(' ')):'—'}</code></span><b class="${s.pass?'found':'near'}">${s.valid?s.reason:'未交卷'}</b></div>`
 })).join('')
 return `<div><div class="eyebrow">第 ${q.id} 题　/　${q.skill}</div><h3>${q.text}</h3>
 ${q.refs.map(id=>{
  const s=trial.sources.find(t=>t.id===id)
  return `<blockquote>${s.quote}<a class="text" href="#study?tab=2&event=${s.idx}">${id}　卷 ${chron.events[s.idx].vol} · ${s.year} 年条 ${icon('go')}</a><button class="text" data-trace="${s.idx}">Molio 怎么找到这句？ ${icon('go')}</button></blockquote>`
 }).join('')}
 <div class="limit"><b>参考判断　${q.answer} · ${choices[q.answer]}</b><p>${q.why}${i===5?' S09 确实提到奖赏，但本题只问 S10 写了什么。按最少引文规则，多引 S09 扣严格分，判断仍算正确。':''}</p>${i===5?'<p>对照 S09　太宗既用其言，文德皇后亦赏之</p>':''}</div></div>
 <div><h3>同题对读</h3>${rows}
 <div class="actions"><button class="text" data-check="${(i+9)%10}">${icon('back')} 上一题</button>
 <button class="text" data-check="${(i+1)%10}">下一题 ${icon('go')}</button></div></div>`
}
function modelReview(){
 const rounds=trial.answers.map((runs,k)=>`<section class="round"><div class="between"><h3>${k?'第二轮':'首轮'}　·　输出上限 ${runs[0].max_tokens.toLocaleString('en-US')} tokens</h3>
 <small>每个模型各答一次</small></div><div class="answerGrid">${runs.map(answerCard).join('')}</div></section>`)
 return `<div class="review">
 <div class="between"><h2>能区分「有人说」和「已经证实」吗？</h2><button class="sub" data-trial="paper">${icon('down')} 下载同一份试卷</button></div>
 <p>给每个模型同样的 10 条公开摘句。判断陈述是否成立，还要引对全部依据。点题号查原句、答卷和判分理由。绿色表示通过，赭色表示失分，灰色表示没有有效答案。</p>
 ${rounds.at(-1)}
 <div class="caseIntro"><b>同样通过 9 题，差别在哪？</b>　DeepSeek Flash 引对了原句，却把「无法确定」判成「矛盾」。GLM 5.4 判断全对，第 6 题多引了一条相关材料。<div class="actions"><button class="text" data-check="1">02　能确定谁告发吗？ ${icon('go')}</button><button class="text" data-check="5">06　多引一条为何扣分？ ${icon('go')}</button></div></div>
 <p><b>对比 GLM 两版</b>　两版判断完全一致。5.3 只引 S10，5.4 多引了 S09。这次 5.4 用时较短，单次结果还不足以判断版本优劣。</p>
 <section class="box passage paperCase" id="casePanel" aria-live="polite">${checkCase(1)}</section>
 ${rounds.slice(0,-1).join('')}
 <p>首轮 GLM 5.3 用完输出额度，只返回了「01」。第二轮提高两家的上限，并加入 GLM 5.4。保留全部请求，截断单列。两轮条件有变化，不能把结果差异归因于单一因素。</p>
 <div class="readingGrid"><div class="box audit"><h3>用自己的答卷再测一次</h3><p>下载试卷，交给没有历史消息和工具的新会话。粘贴模型返回的十行文本，在浏览器本地判分。只粘贴答卷，无需密钥。</p>
 <textarea id="answerInput" aria-label="待判分的答卷" placeholder="每行填写题号、选项和摘句编号" maxlength="16000"></textarea>
 <div class="actions"><button class="btn" data-trial="score">本地判分</button><button class="sub" data-trial="paper">下载试卷</button></div><div id="myGrade" aria-live="polite"></div></div>
 <div><h3>这组结果说明什么？</h3>
 <p>测的是给定短摘句后的判断和引文选择。上一页测 Molio 能否从 294 卷找出指定材料。这两组分开做的测试无法反映端到端表现。另有一组新题，用 GLM 5.4 比较拿到不同检索材料后答案怎样变化。</p>
 <button class="btn" data-tab="6">看接入知识库后的表现 ${icon('go')}</button>
 <button class="text" data-tab="4">查看 Molio 检索实测 ${icon('go')}</button>
 <details class="probe"><summary>试验设置、判分与限制</summary>
 <p>2026 年 12 月 15 日，两家官方 Messages 接口。每次仅发送一条用户消息，不带工具、系统指令或历史。采样和推理参数沿用服务默认值。首轮本地超时 120 秒，第二轮 300 秒。用时为本机端到端时间。各家 token 和缓存统计口径可能不同，费用未核实。</p>
 <p>A 支持，B 矛盾，C 证据不足。判断和引文集合同时正确才严格通过。忽略引文顺序。缺题、重号、格式错误该题不通过，卷外内容整卷无效。记录未完整交卷的次数，分项仅计完整答卷。</p>
 <p>试题和判据由 Codex 拟定，未独立审校。同一专题的小样本，不作综合排名。下载记录包含参考答案，复测时只发送试卷。</p>
 <p class="hash">试卷 SHA-256　${trial.paperSHA}<br>评分 SHA-256　${trial.rubricSHA}</p></details>
 <button class="sub" data-trial="all">${icon('down')} 下载全部记录与判据</button></div></div></div>`
}
document.addEventListener('click',e=>{
 const b=e.target.closest('[data-trial],[data-check],[data-trace]')
 if(!b||path!=='study')return
 if(b.dataset.trace!==undefined){
  const i=+b.dataset.trace
  $('#modalTitle').textContent='从提问到原文 · 卷 '+chron.events[i].vol
  $('#content').innerHTML='<div class="review traceModal"><p>这里回放 Molio 的独立检索实验。答题时已直接给出摘句。下列编号按返回顺序排列，绿色的文件含目标原句，赭色只命中同一卷。</p>'+sourceTrace(chron.events[i],i,true)+'<button class="sub" data-close>返回同题对读</button></div>'
  $('dialog').showModal()
  $('dialog').scrollTop=0
  return
 }
 if(b.dataset.check!==undefined){
  const panel=$('#casePanel')
  panel.innerHTML=checkCase(+b.dataset.check)
  panel.scrollIntoView({block:'center'})
  return
 }
 const action=b.dataset.trial
 if(action==='paper')return saveLocal('史料核证试卷.txt',trial.prompt,'text/plain;charset=utf-8')
 if(action==='score'){
  const raw=$('#answerInput').value
  const scores=scoreSheet(raw,trial.questions)
  $('#myGrade').innerHTML=raw.trim()?`<p>严格通过 ${countOf(scores,'pass')} / 10　·　有效作答 ${countOf(scores,'valid')} 题</p>`+scores.map((s,i)=>`<button class="text" data-check="${i}">${num(i+1)}　${s.reason} ${icon('go')}</button>`).join(''):'请先粘贴答卷'
  return
 }
 saveLocal(action==='search'?'检索记录.json':'史料实测记录.json',JSON.stringify(action==='search'?trial.search:trial,null,2),'application/json')
})
document.addEventListener('input',e=>{if(e.target.id==='answerInput')$('#myGrade').replaceChildren()})
