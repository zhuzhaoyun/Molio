// 2026-12-16. Freeze questions, acceptable locations and the two-slot rule before scoring.
import {readFileSync,writeFileSync} from 'node:fs'
import {execFileSync} from 'node:child_process'
import {join} from 'node:path'
import assert from 'node:assert/strict'
import {TransformersEmbedder} from '../../../../apps/daemon/dist/src/core/vault-vec.js'
import {isVecModelPresent,vecModelsRoot} from '../../../../apps/daemon/dist/src/core/vec-preload.js'
import {digest,selectPassages} from '../grounding.mjs'
import {createSearch} from './engine.mjs'
const root=new URL('../../../archive/',import.meta.url)
const names=execFileSync('git',['ls-files','*.md'],{cwd:root,encoding:'utf8'}).trim().split('\n').filter(s=>!s.includes('/')&&!s.includes('quiz'))
assert.equal(names.length,16)
const files=names.map(name=>readFileSync(new URL(name,root),'utf8').split('\n'))
const cases=[
 ['早期在网页端点开 PDF 能不能看正文',1,[9,'无任何打开途径']],
 ['在 PDF 右键菜单里选择全部会选多少页',3,[19,'当前页'],[38,'当前页']],
 ['复制 PDF 文字到富文本编辑器时为什么排版错乱',3,[11,'透明样式']],
 ['多窗口为什么还需要保留单实例锁',5,[43,'端口冲突']],
 ['后退和前进图标不可用时如何显示',8,[20,'opacity']],
 ['同一个知识库能重复打开多少个图谱标签',9,[12,'至多一个']],
 ['切到图谱标签后左边的文件列表还在吗',9,[22,'保留左侧文件树']],
 ['冷启动基线的测量次数和统计方法是什么',10,[204,'中位数']],
 ['拖入文件时哪些目录受到保护',11,[41,'docling_output']],
 ['为什么取消了视频制作依赖的预下载',14,[7,'不再是内置技能']],
 ['已有知识库用一次基线提交记录入库状态有哪些问题',16,[16,'无法区分']],
 ['源文件改了错别字但长度不变，怎么判断它已更新',16,[95,'mtime']],
 ['图谱交互方案评审会议的出席人数'],
 ['多窗口功能在南宁培训班的满意度'],
 ['给纸质版 PDF 操作手册印了多少册'],
 ['图谱标签图标设计师的工号']
]
const read=file=>readFileSync(new URL(file,import.meta.url))
for(const [q,v,...targets] of cases)for(const [line,key] of targets)assert.ok(files[v-1][line-1].includes(key),q)
const model=new TransformersEmbedder()
assert.ok(isVecModelPresent())
const weights=digest(readFileSync(join(vecModelsRoot(),model.modelId,'onnx/model_quantized.onnx')))
const baseline=JSON.parse(read('rerank.json'))
assert.equal(weights,baseline.plan.weights)
const plan={names,weights,script:digest(read('paired.mjs')),archive:digest(JSON.stringify(files)),engine:digest(read('engine.mjs')),lexical:digest(read('../grounding.mjs')),previous:digest(read('rerank.json'))}
console.log(plan.script,plan.archive)
function combine(lex,dense){
 const result=[]
 for(const hit of [dense[0],lex[0],dense[1],lex[1]]){
  if(hit&&!result.some(p=>p.vol===hit.vol&&p.line===hit.line&&p.start===hit.start))result.push(hit)
  if(result.length===2)break
 }
 return result
}
const search=createSearch(files)
const slices=[]
files.forEach((lines,j)=>lines.forEach((line,i)=>{
 if(!line.trim()||line.startsWith('#'))return
 for(let start=0;;start+=270){
  slices.push({vol:j+1,line:i+1,start,text:line.slice(start,start+350)})
  if(start+350>=line.length)break
 }
}))
const results=[],times=[]
const begin=performance.now()
try{
 for(let i=0;i<slices.length;i+=32){
  const batch=slices.slice(i,i+32)
  const vectors=await model.embed(batch.map(p=>p.text))
  batch.forEach((p,k)=>p.vector=vectors[k])
 }
 const indexMs=performance.now()-begin
 for(const [q,v,...targets] of cases){
  const t=performance.now()
  const candidates=search(q).candidates
  const lex=selectPassages(files,candidates,q)
  const [vector]=await model.embed([q])
  const dense=slices.filter(p=>candidates.includes(p.vol)).map(p=>({...p,score:p.vector.reduce((s,x,i)=>s+x*vector[i],0)}))
   .sort((a,b)=>b.score-a.score||a.vol-b.vol||a.line-b.line||a.start-b.start).slice(0,2)
  const pair=combine(lex,dense)
  times.push(performance.now()-t)
  const methods=[lex,dense,pair].map(top=>({
   rank:v?top.findIndex(h=>h.vol===v&&targets.some(([line,key])=>line===h.line&&h.text.includes(key)))+1:null,
   top:top.map(h=>[h.vol,h.line,h.start])
  }))
  results.push({q,v:v??null,targets,methods,inPool:v?candidates.includes(v):null})
 }
 times.sort((a,b)=>a-b)
 const timing={indexMs:Math.round(indexMs),queryMedianMs:Math.round((times[7]+times[8])/2),maxRSSKiB:process.resourceUsage().maxRSS}
 const file=new URL('paired.json',import.meta.url)
 const record={plan,windows:slices.length,results}
 if(process.argv.includes('--check')){
  const {timing:prior,...old}=JSON.parse(read('paired.json'))
  assert.deepEqual(record,old)
 }else writeFileSync(file,JSON.stringify({...record,timing},null,2)+'\n')
 console.log(timing,slices.length,results.map(r=>r.methods.map(m=>m.rank)),results.filter(r=>r.inPool).length)
}finally{await model.dispose()}
