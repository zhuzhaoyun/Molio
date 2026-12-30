const chron=DB.chronicle
const studyTabs=['研究报告','人物关系','事件时间线','检索记录','检索实测','模型实测','问答对照']
function landscape(){
 const ridges=repeat(5,i=>{
  const points=Array.from({length:131},(_,j)=>{
   const x=j*4
   const y=85+i*23+Math.sin(x/47+i*2)*26+Math.sin(x/21+i*3)*13+Math.cos(x/7+2*i)*4+Math.cos(x*1.521)*2
   return x+','+y.toFixed(1)
  })
  return `<polygon points="0,230 ${points.join(' ')} 520,230" stroke="none" fill="${['#dfd5c3','#c8bfaa','#aca590','#828574','#555f53'][i]}"/>`
 })
 const letters=repeat(7,j=>repeat(10,i=>`<path d="M${286+j*7} ${82+6*i}h3m-3 2h${i%3===0?2:4}" stroke="#9c9480" stroke-width=".8"/>`))
 return svg(520,220,`<g stroke="none"><circle cx="204" cy="64" r="38" fill="#c76339"/>
 ${ridges}
 <path fill="#404c44" d="M40 220Q202 203 229 186L344 168Q425 151 520 155V221Z"/>
 <path fill="#233a33" d="M265 176h91v9h-91zM274 171V74Q275 39 306 34Q344 32 345 73V173Z"/>
 <path fill="#d2c5ab" d="M272 171V71Q274 38 304 35Q335 39 336 71V171Z"/>
 <path fill="#444e43" d="M278 165V73Q282 44 304 42Q326 45 330 73V165Z"/>
 <path fill="#b8ae95" d="M281 161V74Q283 48 304 46Q324 49 327 74V161Z"/>
 <path fill="#ded2b6" d="M262 170H347V177H262ZM252 178H355V184H252Z"/>
 <path fill="#273e38" d="M252 184H365V190H252Z"/>
 <path fill="#daccad" d="M284 75H324V155H284Z"/>
 ${letters}<path d="M300 57h8v10h-8z" fill="#aa492f"/>
 <path d="M94 43q5-3 11 3 4-7 11-7M122 61q6-2 11 3 4-7 10-6" stroke="#615a4c" fill="none"/>
 </g>`)
}
function featuredStudy(){
 return `<a class="featureStudy" href="#study"><div><div class="eyebrow">本期实录　/　《资治通鉴》</div><h2>${chron.title}</h2>
 <p>在 Molio 检索 294 卷，沿着 10 处材料，从贞观君臣读到三百年后的回声。</p>
 <span class="text">读报告、查原文 ${icon('go')}</span></div>${landscape()}</a>
 <div class="actions entryReview"><a class="sub" href="#study?tab=4">Molio 能找对原文吗？ ${icon('go')}</a><a class="sub" href="#study?tab=5">DeepSeek 与 GLM 同卷实测 ${icon('go')}</a><a class="btn" href="#study?tab=6">接入知识库，答案有何变化？ ${icon('go')}</a></div>`
}
function studyInfo(){
 $('#modalTitle').textContent='这次研究是怎么做的？'
 $('#content').innerHTML=`<p>本篇由当前 Codex 会话撰写。实际使用 Molio CLI 的离线模块在独立实验库写入分卷、检索、读回材料，再写回 23 篇相互链接的研究笔记。下载包只收录研究成果和短引文。</p>
 <p>选题、释读与整理由 Codex 完成。图谱和时间线根据这次选材绘制。「检索实测」回放 Molio 内置搜索，「模型实测」回放两家 API 直接阅读摘句的答卷。前两项独立进行。「问答对照」另用十道新题，把检索片段送给 GLM 5.4 作答。网页只回放已完成的实验。首页其他模型分数仍为模拟。</p>
 <p>原文来自 <a href="${chron.source}" target="_blank" rel="noopener">JY0284 / zizhitongjian ↗</a> 的古文栏。另按卷对读维基文库点校本。</p>
 <p class="hash">data.json · Git blob　${chron.stats.blob}</p>
 <button class="btn" data-close>返回研究</button>`
 $('dialog').showModal()
}
function studyHeading(tab){
 if(tab===6)return '<h1>给 AI 一座书库，<br>它能把出处说清楚吗？</h1><p>GLM 5.4 · 《资治通鉴》294 卷 · 2026 年 12 月 15 日实测</p>'
 if(tab===5)return '<h1>同读十条史料，<br>DeepSeek 和 GLM 怎么判？</h1><p>《资治通鉴》 · 魏徵碑专题 · 2026 年 12 月 15 日实测</p>'
 if(tab===4)return '<h1>从 294 卷《资治通鉴》中<br>找回一句话</h1><p>魏徵碑专题 · Molio 本地检索 · 2026 年 12 月 15 日实测</p>'
 return '<h1>唐太宗为何推倒魏徵的碑，<br>又命人重立？</h1><p>《资治通鉴》 · 检索 294 卷 · 引用 8 卷 10 处</p>'
}
function study(){
 const params=new URLSearchParams(location.hash.split('?')[1])
 const view=params.get('tab')??(!location.hash?document.body.dataset.view:'0')
 const tab=Math.max(0,studyTabs.findIndex((_,i)=>String(i)===view))
 const event=chron.events.findIndex((e,i)=>String(i)===params.get('event'))
 const person=chron.people.findIndex((e,i)=>String(i)===params.get('person'))
 return `<div class="crumb"><a href="#home">${icon('back')} 实验室</a> /　专题研究　/　唐纪</div>
 <div class="studyHero"><div><div class="eyebrow">Molio Lab　史料实录 01</div>
 <div id="studyHeading">${studyHeading(tab)}</div></div>${landscape()}</div>
 <div class="studyTools"><div class="readingTabs">${studyTabs.map((name,i)=>`<button data-tab="${i}" aria-pressed="${i===tab}">${name}</button>`).join('')}</div>
 <div class="actions"><button class="sub" data-study-file="md">${icon('down')} 报告</button><button class="btn" data-study-file="zip">${icon('book')} 下载专题库</button></div></div>
 <div id="studyPanel">${studyPanel(tab,event<0?5:event,person<0?0:person)}</div>
 <div class="readingFoot"><div><h3>把这份研究放进自己的 Molio</h3><p>下载专题库并解压，在 Molio 选择「打开知识库」，选中「魏徵碑专题」。打开人物笔记沿双链阅读，或在整库问答里继续追问。</p>
 <p>可以问「哪些材料只证明太宗怀疑魏徵，哪些材料能证明魏徵真的结党？」</p></div>
 <button class="sub" data-study-file="zip">${icon('down')} 23 篇 Markdown 笔记</button></div>`
}
function quoteCard(i){
 const e=chron.events[i]
 return `<section class="box passage" aria-live="polite"><div class="eyebrow">卷 ${e.vol}　/　${e.year} 年条</div>
 <h3>${e.label}</h3><blockquote>${e.quote}</blockquote><p>${e.story}</p>
 <div class="limit"><b>读到这里能确定什么？</b><p>${e.limit}</p></div>
 <a class="text" href="${e.url}" target="_blank" rel="noopener">对读维基文库卷 ${e.vol} ${icon('up')}</a>
 <small>本地电子本 · 卷${e.vol}.md 第 ${e.line} 行</small></section>`
}
function citePills(ids,active){
 return `<div class="sources">${ids.map(i=>`<button data-cite="${i}" aria-pressed="${i===active}">卷 ${chron.events[i].vol}　${chron.events[i].year} ${icon('book')}</button>`).join('')}</div>`
}
function studyPanel(tab,i,person){
 if(tab===6){
  const selection=new URLSearchParams(location.hash.split('?')[1]).get('item')
  return groundedView(/^[0-9]$/.test(selection)?Number(selection):defaultGroundItem())
 }
 if(tab===4)return searchReview()
 if(tab===5)return modelReview()
 if(tab===0)return `<div class="readingGrid"><div class="essay"><p class="leadStory">${chron.lead}</p>
 ${chron.sections.map(([heading,description,ids],j)=>`<section><h2><em>0${j+1}</em>${heading}</h2><p>${description}</p>${citePills(ids,i)}</section>`).join('')}
 <div class="limit"><b>校读说明</b><p>${chron.caveat}</p></div></div>${quoteCard(i)}</div>`
 if(tab===1)return network(person,i)
 if(tab===2)return `<div class="readingGrid"><div class="timeline"><p>按编年位置排列。点选事件，核对它发生的背景。</p>
 ${chron.events.map((e,j)=>`<button data-cite="${j}" aria-pressed="${i===j}"><span>${e.year}</span><i></i><b>${e.label}</b><small>卷 ${e.vol}</small></button>`).join('')}</div>${quoteCard(i)}</div>`
 const stats=chron.stats
 return `<div class="readingGrid"><div class="essay">
 <h2>从 294 卷到 10 条证据</h2>
 <p>公开文本分为 294 个 Markdown 文件，古文栏正文约 ${(stats.chars/10000).toFixed(1)} 万个汉字。Molio 在独立实验库按字面检索以下 10 组词，去重后返回 ${stats.volumesRead.length} 卷。Codex 读取命中文本，选取其中 8 卷的 10 段，核对原文和编年位置。</p>
 <button class="text" data-tab="4">对比原文和日常提问的命中情况 ${icon('go')}</button><p>一次命中只表示该卷出现过这个字串。不同检索词可能命中同一卷。这里没有逐字精读全部 294 卷，也没有计算召回率。</p>
 ${Object.entries(stats.hits).map(([q,vols])=>`<details class="hit"><summary>${q}<b>${vols.length} 卷</b></summary><p>卷 ${vols.join('、')}</p></details>`).join('')}</div>
 <div class="box audit"><h3>为什么需要人工复核？</h3><p>「魏征」命中 9 卷，「魏徵」命中 22 卷。前者在卷 111 里命中「魏征虏将军庾岳」，指的是另一位人物。把两组数字相加并当作魏徵的出场次数，会直接误读。</p>
 <h3>推碑一段的异文</h3><p>${chron.caveat}</p>
 <a class="text" href="${chron.events[5].url}" target="_blank" rel="noopener">查看卷 197 ${icon('up')}</a>
 <h3>从哪里取得原文？</h3><p>本机原库没有可读分卷，因此本次从公开电子本的古文栏另建实验库。下载包包含研究成果，不含全书。报告由当前 Codex 会话撰写，未经史学专家审阅。</p>
 <a class="text" href="${chron.source}" target="_blank" rel="noopener">电子本与整理说明 ${icon('up')}</a>
 <p class="hash">Git blob　${stats.blob}</p></div></div>`
}
function network(person,i){
 const [who,role,ids]=chron.people[person]
 const coords=[[50,48],[50,10],[18,18],[10,41],[14,65],[34,85],[68,85],[86,65],[90,41],[82,18]]
 const nodes=chron.people.map(([name],j)=>`<button data-person="${j}" style="left:${coords[j][0]}%;top:${coords[j][1]}%" aria-pressed="${j===person}">${name}</button>`).join('')
 const paths=coords.slice(1).map(([x,y],j)=>`<line x1="50" y1="48" x2="${x}" y2="${y}" stroke="${person===j+1?'#ae4827':'#beac95'}" stroke-width="${person===j+1?2.5:1.2}" vector-effect="non-scaling-stroke" ${j>=7||j===5?'stroke-dasharray="4 4"':''}/>`).join('')
 return `<div class="readingGrid"><div><div class="box network"><svg viewBox="0 0 100 100" preserveAspectRatio="none" aria-hidden="true">${paths}</svg>${nodes}</div>
 <p class="graphKey">点人物查关系。实线表示同时代关联，虚线表示转述或后世效法。</p>
 <div class="person"><h3>${who}　/　${role}</h3>${citePills(ids,i)}</div></div>${quoteCard(i)}</div>`
}
document.addEventListener('click',e=>{
 const el=e.target.closest('[data-tab],[data-person],[data-cite],[data-study-file]')
 if(!el||path!=='study')return
 const data=el.dataset
 if(data.studyFile==='md')return saveLocal('魏徵碑研究报告.md',chron.md,'text/markdown;charset=utf-8')
 if(data.studyFile==='zip')return saveLocal('魏徵碑专题.zip',Uint8Array.from(atob(chron.zip),c=>c.charCodeAt(0)),'application/zip')
 const tab=Number(data.tab??$('.readingTabs [aria-pressed=true]').dataset.tab)
 const person=Number(data.person??$('.network [aria-pressed=true]')?.dataset.person??0)
 const index=Number(data.cite??(tab===1?chron.people[person][2][0]:5))
 history.replaceState(null,'','#study?'+new URLSearchParams({tab,event:index,person}))
 document.querySelectorAll('.readingTabs [data-tab]').forEach(b=>b.setAttribute('aria-pressed',String(+b.dataset.tab===tab)))
 $('#studyHeading').innerHTML=studyHeading(tab)
 $('#studyPanel').innerHTML=studyPanel(tab,index,person)
 if(DB.v2)syncTrialLink()
 if(data.tab!==undefined && !el.isConnected) $('.studyTools').scrollIntoView({block:'start'})
 if(data.tab===undefined){
  const target=data.person?$('.network [aria-pressed=true]'):$('#studyPanel [data-cite][aria-pressed=true]')
  target?.focus({preventScroll:true})
  if(innerWidth<=800){
   if(tab===0){
    $('#modalTitle').textContent='核对引文'
    $('#content').innerHTML=quoteCard(index)
    $('dialog').showModal()
    $('dialog').scrollTop=0
   }else $('.passage').scrollIntoView({block:'nearest'})
  }
 }
})
