const experiment=DB.grounding
const pathsToEvidence=['仅凭模型已有知识','整句搜索后读回候选段落','扩充候选卷后读回段落']
const printRef=(s,value)=>s.split(value).map(safeText).join('<mark>'+safeText(value)+'</mark>')
const formatCount=value=>Number.isFinite(value)?value.toLocaleString('zh-CN'):'未知'
function questionSummary(i){
 const {refs,batches}=experiment
 if(!batches[0].complete||!batches[2].complete)return '对读原答'
 const ref=refs[i],row=batches[2].rows[i],base=batches[0].rows[i]
 if(row.pass&&!base.pass)return base.correct?'补全出处':'新增通过'
 if(!row.pass&&base.pass)return '未能复现'
 if(row.pass&&base.pass)return '都可核验'
 return row.correct?'仍缺出处':ref.answer===row.answer?'缺核证':'仍未答对'
}
const readingNotes=[
 '三组都答出温彦博。直接提问把卷号写成了 193。整句组没拿到这段材料，也给出了正确的卷号和原文，说明模型有时能凭记忆答对。',
 '三组都能引用“梁武帝偏信朱异”。直接提问也答对了，这一题看不出检索带来的改善。',
 '整句检索把卷 194 的正确段落排在第一。扩大范围后，该段的重合得分为 35，被得分 54 和 45 的两段挤出前二。三组都答出了朝服，只有整句组给出了合格引文。',
 '直接提问写出了“以魏徵为太子太师”。另两组都漏掉了“魏”，拆词组还把卷 196 写成了卷 197。两份资料都未覆盖目标段落。',
 '三组都能背出“以布车载柩而葬”。只有直接提问给出了正确卷号。检索没有找到对应段落时，仍要查验模型标出的来源。',
 '褚遂良是传闻中看过谏辞的人。三组都答对了姓名，只有拆词组给出了能在指定段落中核实的引文。',
 '三组都回答“少牢”。前两组给出的是改写或过短的引文。拆词组取回卷 198 的段落后，答卷里的八字可以逐字对上。',
 '第 8 题自己选出的两段都没有提到王仁皎。第 3 题带进来的卷 212 恰好有原文。整卷作答时，模型能从这条材料中读到“五丈二尺”。',
 '前两组都回答“未知”。拆词组把卷 232 的凤翔对话排在第一，模型答出李叔度，并引用了行军司马发言的原句。',
 '直接提问未作判断。另两组都查到卷 283 的记载，摘句中同时写明了刘赞的姓名和官职。'
]
function trialDetail(i){
 const {refs,batches}=experiment
 const ref=refs[i]
 const excerpt=ref.text
 const cards=batches.map(({name,rows,complete,status},k)=>{
  const row=rows[i]
  const label=!k?'本组没有附带资料':row.direct?'本题搜到了目标段落':row.found?'由第 '+row.via.map(j=>num(j+1)).join('、')+' 题带入目标段落':'资料未含目标段落'
  const quote=row.quote&&row.quote!=='-'?safeText(row.quote):'未提供引文'
  const vol=row.vol&&row.vol!=='-'?'卷 '+safeText(row.vol):'未提供卷号'
  return `<article class="answerSlice">
    <div class="between"><b>${name}</b><small class="${row.pass?'found':'near'}">${complete?row.reason:status}</small></div>
    <h3>${safeText(row.answer||'未作答')}</h3>
    <small>${vol}</small>
    <p>${quote}</p>
    <div class="origin">${label}</div>
    ${k?`<button class="text" data-context="${k}" data-qid="${i}">查检索过程 ${icon('go')}</button>`:''}</article>`
 }).join('')
 return `<div class="between"><div class="eyebrow">第 ${num(i+1)} 题　/　${questionSummary(i)}</div><div class="actions"><button class="text" data-item="${(i+9)%10}">${icon('back')} 上一题</button><button class="text" data-item="${(i+1)%10}">下一题 ${icon('go')}</button></div></div>
 <h2>${safeText(ref.question)}</h2>
 <div class="slices">${cards}</div>
 <p class="readingNote"><b>读这道题</b>　${readingNotes[i]}</p>
 <div class="gold">
 <div class="between"><b>核对原文　·　卷 ${ref.vol}　${chron.events[i].year} 年条</b><small>实验库第 ${ref.line} 行</small></div>
 <blockquote>${printRef(excerpt,ref.answer)}</blockquote>
 <div class="actions"><a class="text" href="#study?tab=2&event=${i}">看事件背景 ${icon('go')}</a>
 ${DB.v2?`<a class="btn" href="#desk?lib=history&item=${i}">用这道题试搜 ${icon('go')}</a>`:''}
 <button class="sub" data-ground-note="${i}">${icon('down')} 保存为 Markdown 笔记</button></div>
 </div>`
}
function groundedView(selected){
 const {batches}=experiment
 const colors=['memory','original','expanded']
 const metrics=batches.map(({name,totals:t,run,complete,status},k)=>`<div class="box compareBatch ${colors[k]}">
  <div class="between"><h3>${name}</h3><small>${(run.ms/1000).toFixed(1)} 秒</small></div>
  <small>${pathsToEvidence[k]}</small>
  <div class="value">${complete?`<strong>${t.pass}</strong> / 10　答案和出处均通过`:`<b class="near">${status} · 不计分</b>`}</div>
  <div class="segments">${batches[k].rows.map((r,i)=>`<button data-item="${i}" title="第 ${i+1} 题 · ${r.reason}" class="${!complete?'absent':r.pass?'both':r.correct?'partial':''}">${i+1}</button>`).join('')}</div>
  <div class="statPair"><span>单看答案 <b>${complete?t.correct+'/10':'—'}</b></span><span>资料覆盖 <b>${k?t.found+'/10':'—'}</b></span></div>
 </div>`).join('')
 const track=[...batches,...experiment.first].map(({name,run,status,totals,complete},k)=>`<details class="probe"><summary>${k<3?'补测':'首轮'} · ${name} · ${status} · 原始请求与答卷</summary>
 <p>${complete?'单看答案 '+totals.correct+'/10，答案和出处均通过 '+totals.pass+'/10':'未完整交卷，不计分'} · ${(run.ms/1000).toFixed(2)} 秒<br>${safeText(run.reported||run.model)} · ${run.started} · ${safeText(run.stop||run.code)}<br>
 输入 ${formatCount(run.input)}　缓存读取 ${formatCount(run.cacheRead||0)}　输出 ${formatCount(run.output)} tokens</p>
 <pre>${safeText(run.raw||'未返回可见文本')}</pre>
 <button class="sub" data-ground-prompt="${k%3}">${icon('down')} 下载本组完整提示词</button>
 <p class="hash">SHA-256　${run.paperSHA}</p></details>`).join('')
 return `<div class="review grounding">
 <div class="between"><h2>同一模型，换三种找资料的方式</h2><button class="sub" data-ground-record>${icon('down')} 下载对照记录</button></div>
 <p>GLM 5.4 每次答相同的十道新题。此处展示补测，三组均请求关闭深度思考。写对答案之外，还要指出卷号，给出能在底本里逐字找到的短引文。第三组采用实验性检索方法，尚未接入客户端。</p>
 <div class="slices">${metrics}</div>
 <div class="keyGround"><span><i class="both"></i>答案和出处均通过</span><span><i class="partial"></i>只答对事实</span><span><i></i>未答对或未知</span><small>点题号可对读</small></div>
 <div class="caseIntro">${groundingHighlights()}</div>
 <section class="box detailGround" id="groundCheck" aria-live="polite">${trialDetail(selected)}</section>
 <h3>首轮记录与试验方法</h3>
 <p>首轮沿用服务默认推理设置，直接提问和整句检索两组均用满 16,384 tokens，没有返回可见答案。下表保留首轮所有结果。上方三组另用同一批试卷补测。</p>
 <div class="priorRuns">${experiment.first.map(b=>`<div><b>${b.name}</b><span>${b.complete?b.totals.pass+'/10 可核验':b.status}</span><small>${(b.run.ms/1000).toFixed(1)} 秒 · 输出 ${formatCount(b.run.output)} tokens</small></div>`).join('')}</div>
 <details class="probe"><summary>三组材料是怎样准备的？</summary>
 <p>每轮三次独立请求使用同一模型、同样的指令和问题。第一组没有附带材料，也允许凭记忆提供引文。另两组使用同一份公开电子本的 original 栏，部分条目混有白话，按 294 卷建库，排除报告、笔记、答案和人工关键词。</p>
 <p>整句组把问号前的文字交给 Molio 内置混合检索，取前 5 卷。拆词组保留这些卷，并把问句拆为所有连续双字词，每个用 Molio 全文检索再取最多 100 卷。两组使用相同的实验脚本给候选段落打分。按重合的一到四字片段分别加 1、12、24、36 分，取每题前两段，每段最多 350 个 UTF-16 代码单元。</p>
 <p>同组各题的片段去重后按卷号和位置合并，整卷作答一次。整句、拆词两组各有 ${batches[1].totals.direct}、${batches[2].totals.direct} 题直接搜到目标段落。拆词组第 8 题借用了第 3 题查到的卷 212，整份材料共覆盖 7 题。</p>
 <p>检索使用 ${experiment.model}。这里测的是脚本调用 Molio 搜索并把片段交给模型的工作流。没有测试客户端自动选工具、反复追问或整库问答的默认表现。</p></details>
 <details class="probe"><summary>如何评分，有哪些限制？</summary>
 <p>精确匹配预先指定的短答案。卷号须对应选定段落，引文只计汉字，须连续匹配该段 6 到 32 字且含答案。答案、卷号和引文全部通过才计入可核验题。资料覆盖指整组材料含对应段落和答案，同一题可以凭记忆作答。参考段落只选一处，其他版本、异文或同义回答可能被低估。</p>
 <p>两轮每个条件各跑一次，题目同属魏徵专题，未独立审校。每次仅一条用户消息，无联网工具，超时 300 秒。首轮采用默认推理设置，上限 16,384 tokens。因首个请求截断，追加一轮，三组均请求关闭深度思考，上限 2,048 tokens。响应仍标有 thinking 类型，无法据此确认服务端是否完全关闭。采样沿用服务默认值。用时只计 API 请求，未计建库和检索，缓存及上下文长度也有差异。费用未核实。</p>
 <p class="hash">底本 Git blob　${experiment.blob}<br>试验 SHA-256　${experiment.protocolSHA}<br>判据 SHA-256　${experiment.rubricSHA}</p></details>
 <details class="probe"><summary>哪些题变好，哪些题退步？</summary>
 <p>从直接提问到拆词检索，第 1、6、7、8、9、10 题新增通过，第 4、5 题失去正确卷号。第 2 题两组都通过，第 3 题两组都未通过。整句检索的第 3 题通过了，扩大选段范围后反而丢失了这一段。</p>
 <p>本次拆词组中，资料覆盖的 7 题都能核验，另 3 题答对了事实但没有通过引文核对。直接提问有 3 题能凭记忆给出完整出处，因此不能将全部通过题都归功于检索。</p></details>
 ${track}</div>`
}
function showPassages(i,k){
 const {search,refs,batches}=experiment
 const r=search[i],ref=refs[i],result=batches[k].rows[i]
 const label=passage=>`<div class="excerpt"><b>卷 ${passage.vol} · 第 ${passage.line} 行 · 重合得分 ${passage.score}</b>
 <p>${printRef(passage.text,ref.answer)}</p></div>`
 const via=result.direct||!result.found?'':result.via.map(j=>`<h3>第 ${num(j+1)} 题带入的相关材料</h3>`+search[j].passages[k].filter(p=>p.vol===ref.vol&&p.line===ref.line).map(label).join('')).join('')
 $('#modalTitle').textContent=batches[k].name+' · 第 '+num(i+1)+' 题'
 $('#content').innerHTML=`<div class="review"><h3>${safeText(r.query)}？</h3>
 <p>整句搜索前五卷　${r.whole.join('、')}</p>
 ${k===2?`<p>有命中的双字词　${r.terms.join('、')}<br>合并后候选卷数　${r.expanded}</p>`:''}
 <p>本题选入的两段原文如下。标色表示与参考答案相同的文字。</p>
 ${r.passages[k].map(label).join('')}${via}
 <button class="btn" data-close>返回对读</button></div>`
 $('dialog').showModal()
 $('dialog').scrollTop=0
}
function groundNote(i){
 const {refs,batches}=experiment
 const ref=refs[i]
 const md=['# '+ref.question,'参考答案　'+ref.answer,'> '+ref.text,
  '《资治通鉴》卷 '+ref.vol+' · '+chron.events[i].year+' 年条 · 实验库第 '+ref.line+' 行　[对读另一版本]('+chron.events[i].url+')',
  '## GLM 5.4 同题记录',
  ...batches.map(b=>{
   const r=b.rows[i]
   return '### '+b.name+' · '+(b.complete?r.reason:b.status)+'\n\n'+((b.run.raw||'').split('\n').find(l=>l.startsWith(num(i+1)+'|'))||'未收到该题答案')
  }),
  'Molio Lab · 2026-12-15 · 单次专题试验。模型原答中可能有误，请以本笔记所附底本段落为核对依据。','底本 Git blob　'+experiment.blob]
 saveLocal('史料核对-'+num(i+1)+'-卷'+ref.vol+'.md',md.join('\n\n')+'\n','text/markdown;charset=utf-8')
}
document.addEventListener('click',e=>{
 const b=e.target.closest('[data-item],[data-context],[data-ground-note],[data-ground-prompt],[data-ground-record]')
 if(!b||path!=='study')return
 const d=b.dataset
 if(d.item!==undefined){
  const i=+d.item
  const panel=$('#groundCheck')
  panel.innerHTML=trialDetail(i)
 if(DB.v2)syncTrialLink()
  history.replaceState(null,'','#study?tab=6&item='+i)
  panel.scrollIntoView({block:'start'})
 }else if(d.context!==undefined)showPassages(+d.qid,+d.context)
 else if(d.groundNote!==undefined)groundNote(+d.groundNote)
 else if(d.groundPrompt!==undefined){
  const batch=experiment.batches[+d.groundPrompt]
  saveLocal(batch.name+'试卷.txt',batch.prompt,'text/plain;charset=utf-8')
 }else saveLocal('Molio问答对照.json',JSON.stringify(experiment,null,2),'application/json')
})
function defaultGroundItem(){
 const [direct,whole,split]=experiment.batches
 const baseline=direct.complete?direct:whole
 if(!baseline.complete||!split.complete)return 7
 const improved=split.rows.findIndex((r,i)=>r.pass&&r.direct&&!baseline.rows[i].pass)
 return split.rows[8].pass&&!baseline.rows[8].correct?8:improved>=0?improved:7
}
function groundingHighlights(){
 const batches=experiment.batches
 const [direct,whole,split]=batches
 const compare=direct.complete?direct:whole
 const missed=batches.filter(b=>!b.complete).map(b=>b.name+'组'+b.status)
 const n=split.rows.filter((r,i)=>r.pass&&!compare.rows[i].pass).length
 const loss=split.rows.filter((r,i)=>!r.pass&&compare.rows[i].pass).length
 return `${missed.length?`<b>${missed.join('，')}。</b>未完整交卷的请求单列为缺测。`:''}
 ${compare.complete&&split.complete?`与${compare.name}相比，拆词检索有 ${n} 题新增通过，另有 ${loss} 题从通过变为未通过。`:'只比较实际检索到的资料，未交卷的组无法衡量答题效果。'}
 <div class="actions"><button class="text" data-item="8">09　从未知到给出原文 ${icon('go')}</button><button class="text" data-item="7">08　为什么没搜到却有资料？ ${icon('go')}</button>
 <button class="text" data-item="2">03　扩大检索后漏掉了什么？ ${icon('go')}</button></div>`
}
