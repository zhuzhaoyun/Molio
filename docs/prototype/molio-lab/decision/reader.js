const {docs,steps,template,question}=model
const $=id=>document.getElementById(id)
const make=(tag,value)=>{const n=document.createElement(tag);n.textContent=value;return n}
const button=(value,action)=>{
 const b=make('button',value)
 b.onclick=action
 return b
}
const download=(name,data,type='text/markdown;charset=utf-8')=>{
 const a=make('a','')
 const url=URL.createObjectURL(new Blob([data],{type}))
 a.href=url
 a.download=name
 a.click()
 setTimeout(()=>URL.revokeObjectURL(url),15000)
}
let index=2,term='签字决议',origin
const step=()=>steps[index]
const currentDocs=()=>docs.slice(0,step().count)
function inspect(id,from){
 const doc=currentDocs().find(d=>d.id===id)
 if(!doc)return
 const area=$('source')
 area.dataset.id=id
 area.replaceChildren(make('small',doc.id+'　/　'+doc.origin),make('h3',doc.name))
 for(const line of doc.lines)area.append(make('p',line))
 area.append(make('small',doc.path))
 for(const b of document.querySelectorAll('[data-ref]'))b.setAttribute('aria-pressed',String(b.dataset.ref===id))
 origin=from
 $('back').hidden=!origin
 if(from){
  const box=$('viewer').getBoundingClientRect()
  if(box.top<0||box.bottom>innerHeight){
   area.focus({preventScroll:true})
   $('viewer').scrollIntoView({block:'center'})
  }
 }
}
$('back').onclick=()=>{
 if(origin?.isConnected){
  origin.focus({preventScroll:true})
  origin.scrollIntoView({block:'center'})
 }
}
function references(ids){
 const group=make('div','')
 group.className='refs row'
 for(const id of ids){
  const d=currentDocs().find(item=>item.id===id)
  const b=button(id+' '+d.name,()=>inspect(id,b))
  b.dataset.ref=id
  b.setAttribute('aria-controls','source')
  b.setAttribute('aria-pressed',String($('source').dataset.id===id))
  group.append(b)
 }
 return group
}
function results(){
 const s=step()
 const entry=s.trace.searches.find(q=>q.term===term)
 for(const b of $('terms').children)b.setAttribute('aria-pressed',String(b.textContent===term))
 const hits=$('hits')
 hits.replaceChildren(make('b','原始材料 · '+entry.sources.length+' 份'))
 if(!entry.sources.length)hits.append(make('p','当前时点没有原件包含这个词。'))
 else hits.append(references(entry.sources))
 hits.append(make('small','另命中 '+entry.excluded.length+' 份旧交接单，已从审批依据中排除。'))
 for(const path of entry.excluded)hits.append(make('small',path))
}
for(const {term:q} of step().trace.searches){
 $('terms').append(button(q,()=>{term=q;results()}))
}
function render(){
 const s=step()
 for(const [i,b] of Array.from($('timeline').children).entries())b.setAttribute('aria-pressed',String(i===index))
 $('advance').textContent=['加入后续 4 份材料 →','查看周一会前情况 →','加入会后签字决议 →','← 对照会前版本'][index]
 $('asof').textContent=s.stamp+'　·　'+s.count+' 份原件'
 $('badge').textContent=s.status
 $('verdict').textContent=s.lead
 $('summary').textContent=s.summary
 $('facts').replaceChildren()
 for(const [heading,text,...refs] of s.facts){
  const section=make('section','')
  section.append(make('h4',heading),make('p',text),references(refs))
  $('facts').append(section)
 }
 $('gap').textContent=s.gap
 $('tasks').replaceChildren(...s.actions.map(text=>make('li',text)))
 $('message').textContent=s.sales
 $('saved').textContent='实验库已写回 '+s.trace.after.length+' 版交接单，新进程逐份读回核对。'
 $('scope').textContent=s.stamp+' · '+s.count+' 份原件。点击文件名可打开全文。切换上方时间，查看每一轮的检索变化。'
 $('viewAll').textContent='全部 '+s.count+' 份 ↓'
 $('allTitle').textContent='展开当时的 '+s.count+' 份原件'
 $('files').replaceChildren(references(currentDocs().map(d=>d.id)))
 $('history').replaceChildren()
 if(!index)$('history').append(make('p','第一轮，库里还没有旧交接单。'))
 for(let i=index-1;i>=0;i--){
  const old=steps[i]
  const li=make('div','')
  li.append(make('small',old.stamp),make('b',old.lead),button('读当时的交接单 ↑',()=>{
   select(i)
   $('review').scrollIntoView()
  }))
  $('history').append(li)
 }
 $('takeLabel').textContent=s.name+' · '+s.stamp+'。压缩包只含当时的 '+s.count+' 份原件，不含交接单或后续材料。'
 $('prompt').textContent='截至 '+s.stamp+'，'+question+' 请核对发布委员会签字决议，列出范围变化、还缺的证据和下一步建议。每项注明文件名和原句，另写一条给销售的内部消息草稿。'
 results()
 inspect(s.focus)
}
function select(i){
 index=i
 render()
 if($('verdict').getBoundingClientRect().bottom>innerHeight)$('timeline').scrollIntoView()
}
for(const [i,s] of steps.entries()){
 const b=button('',()=>select(i))
 b.append(make('small',s.time+'　'+s.clock),make('b',s.name))
 b.dataset.step=i
 $('timeline').append(b)
}
$('start').onclick=()=>select(2)
$('advance').onclick=()=>select(index===3?2:index+1)
$('viewAll').onclick=()=>{$('all').open=true}
$('download').onclick=()=>download(step().path.split('/').pop(),step().memo)
$('template').onclick=()=>download('复审提示词.md',template)
$('trace').onclick=()=>download('检索与写回记录-'+step().name+'.json',JSON.stringify(steps.slice(0,index+1).map(s=>s.trace),null,2),'application/json')
$('pack').onclick=()=>download('青屿软件-'+step().name+'.zip',Uint8Array.from(atob(step().zip),x=>x.charCodeAt(0)),'application/zip')
if(location.hash==='#method')$('method').open=true
document.querySelector('a[href="#method"]').onclick=()=>{$('method').open=true}
render()
