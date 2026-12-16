const $=s=>document.querySelector(s)
const pages={home:'实验室',compare:'模型对比',skills:'能力分析',trend:'版本演进',method:'评测方法'}
const fields={E:'企业决策',H:'历史研究',R:'科研阅读','E+':'企业决策 · 对照卷'}
const topics=['E','H','R']
const skills={定位:'信息定位',版本:'版本辨识',综合:'综合推理',核证:'证据核验',缺失:'信息缺失'}
const names=['松石','白鹭','星野']
const versions=['1.0','1.1','1.2','2.0']
const lab=id=>names[id[0]]+' '+versions[id[1]]
const icons={info:'M12 11v6M12 7v.1 M22 12a10 10 0 1 1-20 0 10 10 0 1 1 20 0',go:'M4 12h16m-6-6 6 6-6 6',back:'M20 12H4m6-6-6 6 6 6',up:'M5 19 19 5M6 5h13v13',down:'M12 3v12m-5-5 5 5 5-5M4 16v5h16v-5',book:'M12 6Q7 3 2 5v14q5-2 10 1 5-3 10-1V5q-5-2-10 1v14',swap:'M3 8h17l-4-4M21 16H4l4 4',copy:'M8 8h12v13H8zM4 16V3h12',tick:'M5 12l5 5L20 6'}
const icon=(k)=>`<svg width="17" height="17" aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round" stroke-width="1.7"><path d="${icons[k]}"/></svg>`
$('[data-icon]').outerHTML=icon('info')
const list=Object.keys(DB.runs.E)
let state
const num=x=>String(x).padStart(2,'0')
const title=d=>DB.papers[d].title.split(' · ')[1]
const option=(id,label,selected)=>`<option value="${id}" ${selected===id?'selected':''}>${label}</option>`
function route(path,params={},replace=false){
 const target='#'+path+'?'+new URLSearchParams({...state,...params})
 if(replace){ history.replaceState(null,'',target);render(false) }
 else location.hash=target
}
function href(path,params={}){
 return '#'+path+'?'+new URLSearchParams({...state,...params})
}
const rowId=r=>r.q[0]
function rows(domain=state.d){
 return (domain==='all'?topics:[domain]).flatMap(d=>DB.papers[d].tasks.map((q,i)=>({
 d,i,q,key:DB.papers[d].targets[i],get:id=>DB.runs[d][id][i],ok:id=>DB.runs[d][id][i][2]==='通过'
 })))
}
const count=(set,id)=>set.filter(r=>r.ok(id)).length
const ratio=(set,id)=>count(set,id)+' / '+set.length
const badge=(id,k)=>`<span class="name"><i class="mark c${k}">${'AB'[k]}</i>${lab(id)}</span>`
const linkQ=(r,opts={})=>href('test',{d:r.d,i:r.i,...opts})
const pair=()=>[state.a,state.b]
const dl=(kind,label)=>`<button class="sub" data-file="${kind}">${icon('down')}${label}</button>`
const buttons=(items,chosen,param)=>`<div class="switch">${Object.entries(items).map(([k,name])=>`<button data-set="${param}" data-val="${k}" aria-pressed="${k===chosen}">${name}</button>`).join('')}</div>`
const filters=()=>buttons({all:'全部领域',...Object.fromEntries(topics.map(d=>[d,fields[d]]))},state.d,'d')
function models(){
 return `<div class="models">${pair().map((id,i)=>`<label><i class="mark c${i}">${'AB'[i]}</i><select aria-label="模型 ${'AB'[i]}" data-model="${i}">${names.map((n,m)=>`<optgroup label="${n}">${list.filter(t=>+t[0]===m&&t!==pair()[1-i]).reverse().map(t=>option(t,lab(t),id)).join('')}</optgroup>`).join('')}</select></label>`).join(`<button data-swap aria-label="交换左右模型">${icon('swap')}</button>`)}</div>`
}
function head(title,desc){
 return `<div class="head"><div><h1>${title}</h1><p>${desc}</p></div>${models()}</div>`
}
function home(){
 const desc=['两份批复互相冲突。哪一份还有效，谁有权决定项目上线？','地方志与验收单给出的年份不同。哪份记录更可信？','更正后的结果藏在勘误里。综述引用的旧结论还成立吗？']
 return `<section class="hero">
  <div><div class="eyebrow"><span class="dash"></span>知识工作实验室</div>
  <h1>让 AI 读你的资料<br>对照<em>原文</em>看答案</h1>
  <p>周五能上线吗？用 Molio 对照项目批复和群聊记录，点开出处核实结论，把结果存成一份发布简报。</p>
  <div class="actions"><a class="btn" href="${exampleLink('E')}">体验项目问答 ${icon('go')}</a><a class="sub" href="${href('compare',{d:'all'})}">${icon('swap')} 看模型评测</a></div></div>
  <div class="plate">${plate()}</div>
 </section>
 ${featuredStudy()}
 <div class="sectionTitle"><h2>选一件事，试试 Molio</h2><span>打开示例库 → 点出处核对 → 保存笔记</span></div>
 <div class="covers">${topics.map((d,k)=>`<a class="case" href="${exampleLink(d)}">
 <div class="cover">${cover(k)}</div>
 <div class="caseText"><div class="over">${fields[d]}<span>${Object.keys(DB.papers[d].docs).length} 份材料</span></div>
 <h3>${title(d)} ${icon('up')}</h3><p>${desc[k]}</p><div class="takeaway">${icon('book')} ${example(d).output}</div></div></a>`).join('')}</div>
 <div class="sectionTitle"><h2>比较模型表现</h2><a href="${href('method')}">评分规则 ${icon('go')}</a></div>
 <p class="benchIntro">同样的 22 份资料，换个模型会答对哪些题？这里把材料直接交给模型，按 30 道短答题的答案和引用判分。演示数据不能说明 Molio 提高了多少准确率。</p><section class="box">${names.map((n,m)=>{const a=m+'3';return `<a class="family" href="${href('trend',{a,b:m+'2',d:'all'})}"><strong>${lab(a)}</strong><small>4 个模拟版本</small><span class="spark">${versions.map((_,v)=>`<i style="height:${count(rows('all'),m+''+v)}px"></i>`).join('')}</span>查看演进 ${icon('go')}</a>`}).join('')}</section>`
}
function score(set,id){
 return `<span class="big">${count(set,id)}<small> / ${set.length}</small></span>`
}
function split(set,id,j){
 return `<div class="meter"><div><i class="fill c${j}" style="width:${count(set,id)*100/set.length}%"></i></div><span>${ratio(set,id)}</span></div>`
}
const mark=(ok)=>`<span class="status ${ok?'ok':'err'}">${ok?'✓':'×'}</span>`
const short={
 E:['全量许可','试用名额','名额占比','下次会议','合同欠款','可用预算','验收结果','项目辨别','历史判断','付费构成'],
 H:['主持人','工程用银','初版记录','修订年份','开放时差','超支比例','反驳证据','史源独立性','过桥费','开放日号'],
 R:['乙研究样本','练习速度','原版正确率','修正后差值','合计样本','差值比较','独立样本','自选分组','长期效果','显著性']}
const summary=r=>short[r.d[0]][r.i]
function questions(set,opts={}){
 return set.map(r=>`<a class="qlink" href="${linkQ(r,opts)}"><code>${rowId(r)}</code><span>${summary(r)}</span>${[opts.a||state.a,opts.b||state.b].map((id,j)=>`<span>${'AB'[j]}　${mark(r.ok(id))}</span>`).join('')}${icon('go')}</a>`).join('')||'<p class="empty">本组没有符合条件的题目。</p>'
}
const checks=[
 ['答案正确',r=>true,out=>out[3]],
 ['证据集合匹配',r=>r.key[1].length,out=>out[4]],
 ['正确保留判断',r=>!r.key[1].length,out=>out[2]==='通过']]
function compare(){
 const set=rows(), [a,b]=pair(),diff=set.filter(r=>r.ok(a)!==r.ok(b))
 return head('模型对比','相同材料、相同题目，每个模拟版本一份答卷。')+
 `<div class="tools">${filters()}${dl('results','导出对比数据')}</div>
 <section class="box scores">${pair().map((id,j)=>`<div>${badge(id,j)}<div class="between"><label>严格通过</label>${score(set,id)}</div>
 <div class="tiles">${set.map(r=>`<a class="tile ${r.ok(id)?'c'+j:'fail'}" aria-label="${rowId(r)} ${summary(r)} ${r.get(id)[2]}" title="${rowId(r)}　${summary(r)} · ${r.get(id)[2]}" href="${linkQ(r)}">${r.ok(id)?'':'×'}</a>`).join('')}</div>
 ${checks.map(([label,valid,pass],k)=>{const s=set.filter(valid);return `<button class="stat" data-modal="metric" data-metric="${k}" data-id="${id}">${label}<b>${s.filter(r=>pass(r.get(id))).length} / ${s.length} ${icon('up')}</b></button>`}).join('')}</div>`).join('')}</section>
 <div class="note">每格对应一题，× 表示未通过。点选可查阅原答与材料。<a href="${href('skills')}">按能力拆解 ${icon('go')}</a></div>
 <div class="sectionTitle"><h2>逐题对比</h2>${buttons({diff:'通过情况不同 '+diff.length,miss:'至少一方失分',any:'全部'},state.f,'f')}</div>
 <div class="box">${questions(state.f==='diff'?diff:state.f==='miss'?set.filter(r=>!r.ok(a)||!r.ok(b)):set)}</div>`
}
function radar(set){
 const vertex=(i,k)=>[190+114*k*Math.sin(i*2*Math.PI/5),157-114*k*Math.cos(i*2*Math.PI/5)]
 const sets=Object.keys(skills).map(s=>set.filter(r=>r.q[1]===s))
 const points=fn=>repeat(5,i=>vertex(i,fn(i)).join(',')+' ')
 return svg(380,315,repeat(4,i=>`<polygon points="${points(()=>(i+1)/4)}" stroke="#e2ded6"/>`)+
 repeat(5,i=>line(190,157,...vertex(i,1),'stroke="#e2ded6"'))+
 pair().map((id,j)=>`<g class="plot c${j}"><polygon points="${points(i=>count(sets[i],id)/sets[i].length)}" fill-opacity=".12" stroke-width="2" ${j?'stroke-dasharray="5 4"':''}/>${repeat(5,i=>{const [x,y]=vertex(i,count(sets[i],id)/sets[i].length);return `<circle cx="${x}" cy="${y}" r="3"/>`})}</g>`).join('')+
 Object.values(skills).map((s,i)=>{const [x,y]=vertex(i,1.37);return `<text x="${x}" y="${y+(i===0?20:6)}" text-anchor="middle" fill="currentColor" font-size="14" stroke="none">${s}</text>`}).join(''))
}
function ability(){
 const set=rows(),chosen=state.s
 const detail=set.filter(r=>r.q[1]===chosen)
 const desc={定位:'从指定材料中找出准确的数字、名称或事实。',版本:'分清某个时间点有效的决议、版本或勘误。',综合:'合并多份证据，选对分母并完成计算。',核证:'核对原文能否支持论点，分辨转述与独立证据。',缺失:'材料不够时能否明确回答「未知」，避免猜测。'}
 return head('能力分析','每个领域每项能力两道题，图中半径表示严格通过率。')+
 `<div class="tools">${filters()}<a class="text" href="${href('compare')}">查看模型对比 ${icon('go')}</a></div>
 <section class="box chart"><div class="radar">${radar(set)}<div class="legend">${pair().map(badge).join('')}</div></div>
 <div>${Object.entries(skills).map(([s,name])=>`<button data-set="s" data-val="${s}" class="skill" aria-pressed="${s===chosen}"><b>${name}</b><span>${pair().map((id,j)=>split(set.filter(r=>r.q[1]===s),id,j)).join('')}</span>${icon('go')}</button>`).join('')}</div></section>
 <div class="sectionTitle"><h2>${skills[chosen]}</h2><span>${desc[chosen]}</span></div><div class="box">${questions(detail)}</div>`
}
function trend(){
 const set=rows(),family=state.a[0], v=Number(state.a[1])||3
 const a=family+v, b=family+(v-1)
 const scores=versions.map((_,i)=>count(set,family+i))
 const x=i=>10+i*80/3, y=n=>100-n*100/set.length
 const gain=set.filter(r=>r.ok(a)&&!r.ok(b)), loss=set.filter(r=>!r.ok(a)&&r.ok(b))
 const linePlot=scores.map((n,i)=>x(i)+','+y(n)).join(' ')
 return `<div class="head"><div><h1>版本演进</h1><p>固定同一批题目，比较相邻版本的进步与退步。</p></div>
 ${buttons({...names},family,'family')}</div><div class="tools">${filters()}<span>模拟版本序列</span></div>
 <section class="box history"><div class="between"><h3>${names[family]} · 严格通过题数</h3><span>共 ${set.length} 题</span></div>
 <div class="lines">${repeat(6,i=>`<i style="bottom:${i*20}%"><span>${i*set.length/5}</span></i>`)}
 <svg viewBox="0 0 100 100" preserveAspectRatio="none" aria-hidden="true"><defs><linearGradient id="slope" x1="0" x2="0" y1="0" y2="1"><stop stop-color="#cd6842" stop-opacity=".22"/><stop offset="1" stop-color="#cd6842" stop-opacity=".015"/></linearGradient></defs>
 <polygon points="10,100 ${linePlot} 90,100" fill="url(#slope)"/><polyline points="${linePlot}" fill="none" stroke="#b55432" stroke-width="2.5" vector-effect="non-scaling-stroke"/></svg>
 ${scores.map((n,i)=>`<div style="left:${x(i)}%;top:${y(n)}%" class="pt ${v===i?'active':''}"><b>${n}</b></div><span class="version" style="left:${x(i)}%">${versions[i]}</span>`).join('')}</div></section>
 <div class="sectionTitle"><h2>相邻版本变化</h2>${buttons({'1':'1.0 → 1.1','2':'1.1 → 1.2','3':'1.2 → 2.0'},String(v),'v')}</div>
 <div class="note"><span>卷 A 为 ${lab(a)}，卷 B 为 ${lab(b)}。新增通过 ${gain.length} 题，退步 ${loss.length} 题。</span><a href="${href('compare',{a,b,f:'any'})}">对比完整答卷 ${icon('go')}</a></div>
 <section class="box">${questions([...gain,...loss],{a,b})}</section>`
}
function evidence(text,ref){
 const parts=text.split('｜')
 return `<div class="source"><code>${ref}</code><div>${parts.length===2?`<small>${parts[0]}</small>${parts[1]}`:text}</div></div>`
}
const notes={
 E:['审批看最后一份有效的签字决议。销售群无审批权，决议 03 属于海风项目。','试用名额的上限和实际参加数是两回事。','8 个名额 ÷ 80 家签约客户 = 10%。缺少分母的来源，证据就不完整。','决议签署日无法推出下一次开会日期。','注意区分已付和已签未付。','60 − 36 − 9 = 15 万元。已签未付也占用预算。','验收通过只说明功能测试结果。','决议 03 的项目是海风，同一上线日期不能证明属于潮汐。','6 月 8 日只能依据当时已生效的决议 01。','全体客户的付费比例无法说明白名单的客户构成。'],
 H:['西桥由周渔主持，与东桥无关。','计划造价与验收核定金额不同。','这里问的是初版小志的说法，不能用勘误替代。','1952 年的勘误改写了原版年份。','1902 − 1901 = 1 年。竣工和开放是两件事。','（3600 − 3000）÷ 3000 = 20%。','当年的公函明确说年内不能竣工。','编者自述抄自工程议案，不能当成独立证据。','人次不能推算票价。','正月只说明月份，具体日号未记载。'],
 R:['只统计乙的样本。','区分练习组和对照组，单位为字 / 分钟。','问题限定在甲的旧版。','68% − 60% = 8 个百分点。综述转引的是旧版。','80 + 120 = 200。丙的样本与本题无关。','（75 − 60）−（68 − 60）= 7 个百分点。','转述同一批数据不增加样本。','自选组别与随机分组不同。','最长随访七日，无法回答一个月后的表现。','只给样本总数和正确率，无法确认精确 p 值。']}
function testView(){
 const {d,i}=state,p=DB.papers[d],set=rows(),r=set[i]
 const [qid,s,question]=r.q
 const [ans,refs]=r.key
 const sources=[...new Set([...refs,...pair().flatMap(id=>r.get(id)[1])])]
 const plus=d==='E+'
 return `<div class="crumb"><a href="${href('home')}">${icon('back')} 实验室</a> / ${fields[d]} · 模型短答题 <a class="text" href="${exampleLink(d[0])}">用这组资料体验 Molio ${icon('go')}</a></div>
 <div class="head compact"><div><h1>${title(d)}</h1><p>${p.scope}</p></div>${models()}</div>
 <div class="tools">${d[0]==='E'?buttons({'E':'原卷','E+':'对照卷 · 只改 E6'},d,'paper'):`<span>${Object.keys(p.docs).length} 份虚构材料　/　10 道题</span>`}
 <div class="actions"><button class="sub" data-modal="docs">${icon('book')} 原始材料</button><button class="sub" data-modal="prompt">${icon('copy')} 复现题目</button></div></div>
 ${plus?'<p class="callout">对照卷将最新决议改为允许全量上线。检查 E01 是否随之改变，E09 的历史判断是否仍成立。两卷均为人工示例。</p>':''}
 <div class="box test">
 <aside><div class="qr lab"><span>逐题核验</span>${pair().map((id,k)=>`<span>${'AB'[k]}<b>${count(set,id)}/10</b></span>`).join('')}</div>
 ${set.map((t,j)=>`<button data-set="i" data-val="${j}" class="qr" aria-pressed="${i===j}"><span><code>${rowId(t)}</code>${summary(t)}</span>${pair().map(id=>mark(t.ok(id))).join('')}</button>`).join('')}</aside>
 <article>
 <div class="qTop"><b>${qid}　/　${skills[s]}</b><div>${i>0?`<button data-set="i" data-val="${i-1}">上一题</button>`:''}${i<9?`<button data-set="i" data-val="${i+1}">下一题 →</button>`:''}</div></div>
 <h2>${question}</h2>
 <div class="answers">${pair().map((id,k)=>{
 const [value,src,reason]=r.get(id)
 return `<div><div class="between">${badge(id,k)}<span class="${r.ok(id)?'green':'orange'}">${reason}</span></div><strong>${value}</strong><small>引用　${src.join('、')||'无'}</small></div>`}).join('')}</div>
 <div class="verdict"><b>参考答案　${ans}</b><p>${notes[d[0]][i]}</p></div>
 <div class="between"><b>证据核对</b><button class="text" data-modal="docs">全部材料 ${icon('up')}</button></div>
 ${sources.map(k=>`<div class="ref"><small>${refs.includes(k)?'必要证据':'额外引用'}</small>${evidence(p.docs[k],k)}</div>`).join('')||'<p class="empty">材料不足。按本卷规则，应答「未知」并将引用留空。</p>'}
 </article></div>
 <div class="note"><a href="${href('method')}">如何判分 ${icon('go')}</a>${dl('results','导出本卷答卷')}</div>
 <div class="sectionTitle"><h2>其他实验</h2></div>
 <div class="actions">${topics.filter(t=>t!==d[0]).map(t=>`<a class="sub" href="${href('test',{d:t,i:0})}">${title(t)} ${icon('go')}</a>`).join('')}</div>`
}
function method(){
 const group=[
 ['严格通过','每卷 10 道题','规范短答案正确，且引用集合与必要证据完全相同。多引、漏引均不通过，顺序不限。'],
 ['答案正确','每卷 10 道题','格式有效且短答案正确。算对比例却漏引了分母来源，仍计入本项。'],
 ['证据集合匹配','每卷 8 道可答题','只核对文档编号集合。即使编号全部正确，计算结果仍可能出错。'],
 ['正确保留判断','每卷 2 道不可答题','按约定回答「未知」，同时留空证据数组。避免把合理的猜测当成事实。']]
 return `<div class="head"><div><div class="eyebrow">Molio Bench　/　${DB.version}</div><h1>评测方法</h1><p>先看一条答案需要哪些证据，再看整张试卷通过了多少题。</p></div>${dl('pack','下载试题与答案')}</div>
 <div class="method"><div class="box prose"><h2>01　这次测什么？</h2>
 <p>将一卷全部资料与题目一次性提供给模型。每卷 10 题，五种能力各占两题。页面中三个模型系列、四代版本和所有答卷都是模拟示例。没有调用真实模型，没有速度、成本或排名结论。</p>
 <p>当前仅验证短材料阅读、证据选择与结构化回答。无法从这套试卷推断长文本表现、真实检索召回、智能体执行或 Molio 带来的提升。</p>
 <h2>02　哪些答案可以得分？</h2>
 ${group.map(([label,n,desc])=>`<div class="rule"><div class="between"><b>${label}</b><small>${n}</small></div><p>${desc}</p></div>`).join('')}
 <h2>03　如何验证结果？</h2>
 <p>打开单个实验，选择「复现题目」。仅将该提示词发送给全新会话，关闭联网和其他工具。记录实际模型版本、推理设置、耗时及费用，保留原始输出。下载的完整题包包含答案，不能作为模型输入。</p>
 <p>正式比较前，独立复核题目并冻结版本。各配置每卷重复三次，报告逐次结果、失败与缺测。三卷共享题型，同卷题目也共享材料。避免用少量案例推断全领域优劣。</p>
 <h2>04　为什么设置对照卷？</h2><p>只改一份文件的内容。在原卷与对照卷中，当前审批结果应当改变，过去的审批结果应当相同。对照卷单列，不重复计入 30 道题。</p>
 <a class="text" href="${href('test',{d:'E+',i:0})}">核对变更后的决议 ${icon('go')}</a></div>
 <div><div class="box papers"><h3>试卷与材料</h3>${Object.keys(fields).map(d=>`<a href="${href('test',{d,i:0})}"><code>${d}</code> ${fields[d]} ${icon('up')}</a>`).join('')}</div>
 <div class="callout">本页用人工答卷演示判分。所有企业、史料、研究和模型名称均为虚构。数据不代表厂商表现。</div></div></div>`
}
const views={home,study,work,compare,skills:ability,trend,test:testView,method,...(DB.v2?{feature,desk,validation}:{} )}
let path
function render(top=true){
 const [page,query]=location.hash.slice(1).split('?')
 path=Object.hasOwn(views,page)?page:document.body.dataset.start||'home'
 const param=new URLSearchParams(query)
 document.querySelector('.demo').innerHTML=path==='study'?icon('info')+' 研究说明':'<span></span>模拟评分 '+icon('info')
 const choose=(key,items,fallback)=>items.includes(param.get(key))?param.get(key):fallback
 const a=choose('a',list,'03')
 const b=choose('b',list.filter(v=>v!==a),a==='13'?'03':'13')
 state={a,b,d:path==='work'?choose('d',topics,'E'):path==='test'?choose('d',Object.keys(fields),'E'):choose('d',[...topics,'all'],'all'),
  i:+choose('i',Array.from({length:10},(_,i)=>String(i)),'0'),s:choose('s',Object.keys(skills),'综合'),f:choose('f',['miss','diff','any'],'diff')}
 $('nav').innerHTML=Object.entries(pages).map(([k,label])=>`<a href="${href(k,{d:state.d==='E+'?'E':state.d})}" ${(['test','work','study'].includes(path)?'home':path)===k?'aria-current="page"':''}>${label}</a>`).join('')
 document.title=(path==='study'?DB.chronicle.title:pages[path]||(state.d==='all'?'知识工作实验室':title(state.d)))+' · Molio Lab 演示'
 $('#main').innerHTML=views[path]()
 if(DB.v2)renderExperience()
 if(top){$('dialog').close();$('#content').replaceChildren();window.scrollTo(0,0)}
 const active=$('nav [aria-current]')
 $('nav').scrollLeft=Math.max(0,active.offsetLeft-$('nav').offsetLeft-50)
}
function change(params,el){
 const focus=el?.closest('button,select')
 const all=Array.from($('#main').querySelectorAll('button,select'))
 const idx=all.indexOf(focus)
 route(path,params,true)
 if(idx>=0) {
  const next=focus.dataset.set==='i'?$('.qr[aria-pressed=true]'):$('#main').querySelectorAll('button,select')[idx]
  next?.focus({preventScroll:true})
 }
}
function promptFor(d){
 const {title,scope,docs,tasks}=DB.papers[d]
 return [title,scope,...DB.instructions,...Object.entries(docs).map(([ref,text])=>'['+ref+'] '+text),...tasks.map(([id,,q])=>id+' '+q)].join('\n\n')
}
function modal(type, trigger){
 if(type==='info'&&path==='study')return studyInfo()
 if(type==='metric'){
  const {metric,id}=trigger.dataset
  const [label,valid,pass]=checks[metric]
  const set=rows().filter(valid)
  const misses=set.filter(r=>!pass(r.get(id)))
  $('#modalTitle').textContent=lab(id)+' · '+label
  $('#content').innerHTML='<p>通过 '+(set.length-misses.length)+' / '+set.length+' 题。只按当前分项判定，失分题排在前面。</p>'+

    [...misses,...set.filter(r=>pass(r.get(id)))].map(r=>{
     const ok=pass(r.get(id))
     return `<a class="qlink metric" href="${linkQ(r)}"><code>${rowId(r)}</code><span>${summary(r)}</span>${mark(ok)}${icon('go')}</a>`
    }).join('')
  $('dialog').showModal()
  $('dialog').scrollTop=0
  return
 }
 const p=DB.papers[state.d]
 $('#modalTitle').textContent={info:'关于这份原型',docs:fields[state.d]+' · 原始材料',prompt:'复现题目'}[type]
 $('#content').innerHTML=type==='info'?`<p>Molio Lab 产品原型，《资治通鉴》专题记录真实的本地检索。其他三个练习及模型评分均为离线演示。松石、白鹭、星野及其版本、答卷均为虚构。通过题数来自试点评分器对这些人工答卷的实际判定。</p><p>企业原卷中的松石 2.0 和白鹭 2.0 对应首批 A、B 两份示例答卷。</p><a class="text" data-close href="${href('method')}">查看完整评测方法 ${icon('go')}</a>`:
 type==='docs'?`<p>${p.scope}</p>${Object.entries(p.docs).map(([k,v])=>evidence(v,k)).join('')}`:
 `<p>将整份材料和问题复制到全新会话。这段提示词不含标准答案，原型不会发送请求或消耗模型额度。</p>
 <textarea aria-label="试卷提示词" readonly></textarea><div class="actions"><button class="btn" data-copy>${icon('copy')} 复制提示词</button>${dl('prompt','保存为文本')}</div>
 <p class="hash">试卷 SHA-256<br>${p.hash}</p>`
 if(type==='prompt')$('textarea').value=promptFor(state.d)
 $('dialog').showModal()
 $('dialog').scrollTop=0
}
function download(type){
 let data
 if(type==='pack') data={version:DB.version,papers:DB.papers,instructions:DB.instructions}
 if(type==='results')data={version:DB.version,simulated:true,models:pair().map(lab),results:rows().map(r=>({
  paper:r.d,id:rowId(r),question:r.q[2],expected:r.key[0],required:r.key[1],
  promptSHA256:DB.papers[r.d].hash,keySHA256:DB.papers[r.d].keyHash,
  answers:pair().map(id=>{const [answer,refs,reason]=r.get(id);return {model:lab(id),answer,refs,reason}})}))}
 const txt=type==='prompt',a=document.createElement('a')
 a.download='molio-lab-demo-'+type+'-'+(type==='pack'?'all':state.d)+(txt?'.txt':'.json')
 a.href=URL.createObjectURL(new Blob([txt?promptFor(state.d):JSON.stringify(data,null,2)],{type:txt?'text/plain':'application/json'}))
 a.click()
 setTimeout(()=>URL.revokeObjectURL(a.href),10000)
}
document.addEventListener('click',async e=>{
 const el=e.target.closest('button,[data-close]')
 if(!el)return
 const {set,val}=el.dataset
 if(set){
  const changeSet={paper:{d:val},family:{a:val+'3',b:val+'2'},v:{a:state.a[0]+val,b:state.a[0]+(+val-1)}}
  change(changeSet[set]||{[set]:val},el)
 }else if(el.hasAttribute('data-swap')) change({a:state.b,b:state.a},el)
 else if(el.dataset.modal)modal(el.dataset.modal,el)
 else if(el.hasAttribute('data-close'))$('dialog').close()
 else if(el.dataset.file)download(el.dataset.file)
 else if(el.hasAttribute('data-copy')){
  const input=$('textarea')
  try{await navigator.clipboard.writeText(input.value);el.textContent='已复制'}
  catch{input.select();el.textContent=document.execCommand('copy')?'已复制':'已选中，请手动复制'}
 }
})
document.addEventListener('change',e=>{
 if(e.target.matches('[data-model]'))change({[+e.target.dataset.model?'b':'a']:e.target.value},e.target)
})
$('dialog').addEventListener('close',()=>{if(!$('dialog').open)$('#content').replaceChildren()})
window.addEventListener('hashchange',()=>render())
render()
