// Before the hub was introduced, these hashes belonged to the model reader.
function legacy(){
 if(/^#(?:method|(?:q|try)(?:0[1-9]|10))$/.test(location.hash)){
  location.replace('models.html'+location.hash)
 }
}
legacy()
window.addEventListener('hashchange',legacy)
const get=id=>document.getElementById(id)
const dialog=get('sample')
const body=get('body')
function add(tag,text){
 const node=document.createElement(tag)
 node.textContent=text
 body.append(node)
}
function openSample(id){
 const item=samples[id]
 get('sampleTitle').textContent='预览'+item.label
 get('try').textContent=item.action+' →'
 get('try').href=item.next
 body.replaceChildren()
 add('small',item.hint)
 // Render only plain text and the heading/quote markers in these three local exports.
 for(const line of item.md.split('\n')){
  if(!line.trim()||line==='>')continue
  if(line==='---'){add('hr','');continue}
  const [,marker,text]=/^(#{1,3}|>) (.*)/.exec(line)||[null,null,line]
  add(({'#':'h3','##':'h4','###':'h4','>':'blockquote'})[marker]||'p',text.replace(/\[([^\]]+)\]\(https:\/\/[^)]+\)/g,'$1'))
 }
 get('save').onclick=()=>{
  const a=document.createElement('a')
  const url=URL.createObjectURL(new Blob([item.md],{type:'text/markdown;charset=utf-8'}))
  a.href=url
  a.download=item.file+'.md'
  a.click()
  setTimeout(()=>URL.revokeObjectURL(url),30000)
 }
 dialog.showModal()
 body.scrollTop=0
}
for(const b of document.querySelectorAll('[data-preview]'))b.onclick=()=>openSample(b.dataset.preview)
get('close').onclick=get('try').onclick=()=>dialog.close()
dialog.addEventListener('click',e=>{
 if(e.target!==dialog)return
 const r=dialog.getBoundingClientRect()
 if(e.clientX<r.left||e.clientX>r.right||e.clientY<r.top||e.clientY>r.bottom)dialog.close()
})
