// Diagnostic on blog cases and a preselected second corpus. Same files,
// candidate order and window budget. Only the paragraph scorer changes.
import {readFileSync,readdirSync,writeFileSync} from 'node:fs'
import {join} from 'node:path'
import assert from 'node:assert/strict'
import {TransformersEmbedder} from '../../../../apps/daemon/dist/src/core/vault-vec.js'
import {isVecModelPresent,vecModelsRoot} from '../../../../apps/daemon/dist/src/core/vec-preload.js'
import {digest,selectPassages} from '../grounding.mjs'
import {createSearch} from './engine.mjs'
const read=url=>readFileSync(url,'utf8')
const source=new URL('../../../../apps/landing-page/blog/',import.meta.url)
const prior=JSON.parse(read(new URL('transfer.json',import.meta.url)))
const posts=prior.plan.files.map(f=>[...read(new URL(f,source)).matchAll(/<p\b[^>]*>([\s\S]*?)<\/p>/ig)].map(m=>m[1].replace(/<[^>]+>/g,'').trim()))
assert.equal(digest(JSON.stringify(posts)),prior.plan.corpusSHA)
const docs=new URL('../../../',import.meta.url)
const names=readdirSync(docs).filter(f=>/^2026-09.*\.md$/.test(f)).sort()
assert.equal(names.length,15)
const files=names.map(f=>read(new URL(f,docs)).split('\n'))
const tasks=[
 ['面向大模型的站点说明应该突出产品还是资源',1,13,'以资源为主体'],
 ['旧版商品详情页的原始 HTML 为什么看不到内容',2,27,'纯客户端渲染'],
 ['官网链接分散在两个主机有什么后果',4,19,'权重被劈成两份'],
 ['不同助手各自保存的记忆目录为什么难以一起搜索',6,32,'无法统一检索'],
 ['同一批页面在必应和谷歌的收录表现有什么不同',7,15,'Bing 给了排名'],
 ['中文短词自动加链接为什么容易连错',8,19,'中文没有'],
 ['桌面测试的导航循环里现在还包括运行时吗',9,17,'主导航移除'],
 ['Markdown 强调解析时哪些符号算标点',10,11,'Unicode 的 P + S'],
 ['偶发失败的测试单独跑时真正执行了多长时间',11,16,'0.3'],
 ['知识库切到新文件后为什么还停留在旧的滚动位置',12,20,'复用同一个 DOM'],
 ['桌面端端到端构建和测试要多久',14,11,'15–25 分钟'],
 ['国内网络下打包程序下载时报错的实际原因是什么',15,15,'直连 GitHub 普遍超时']
].map(([q,v,line,key])=>({q,v,line,key}))
for(const t of tasks)assert.ok(files[t.v-1][t.line-1].includes(t.key))
const model=new TransformersEmbedder()
assert.ok(isVecModelPresent())
const weights=digest(readFileSync(join(vecModelsRoot(),model.modelId,'onnx/model_quantized.onnx')))
assert.equal(weights,JSON.parse(read(new URL('verification.json',import.meta.url))).plan.modelSHA)
const plan={weights,script:digest(readFileSync(new URL(import.meta.url))),names,docs:digest(JSON.stringify(files)),blog:prior.plan.corpusSHA}
console.log(plan.script,plan.docs)
async function compare(texts,queries){
 const search=createSearch(texts)
 const slices=[]
 texts.forEach((lines,j)=>lines.forEach((line,i)=>{
  if(!line.trim()||line.startsWith('#'))return
  for(let start=0;;start+=270){
   slices.push({vol:j+1,line:i+1,start,text:line.slice(start,start+350)})
   if(start+350>=line.length)break
  }
 }))
 for(let i=0;i<slices.length;i+=32){
  const batch=slices.slice(i,i+32)
  const vectors=await model.embed(batch.map(p=>p.text))
  batch.forEach((p,k)=>p.vector=vectors[k])
 }
 const results=[]
 for(const {q,v,line,key,arms} of queries){
  const candidates=search(q).candidates
  const lex=selectPassages(texts,candidates,q)
  const [vec]=await model.embed([q])
  const dense=slices.filter(p=>candidates.includes(p.vol)).map(p=>({...p,score:p.vector.reduce((s,x,i)=>s+x*vec[i],0)}))
   .sort((a,b)=>b.score-a.score||a.vol-b.vol||a.line-b.line||a.start-b.start).slice(0,2)
  const methods=[lex,dense].map(pairs=>({rank:v?pairs.findIndex(p=>p.vol===v&&p.line===line&&p.text.includes(key))+1:null,top:pairs.map(p=>[p.vol,p.line,p.start])}))
  if(arms)assert.deepEqual(methods[0].top,arms[2].top)
  results.push({q,...(v?{v,line,key}:{}),count:candidates.length,inPool:v?candidates.includes(v):null,methods})
 }
 console.log(slices.length,results.map(r=>r.methods.map(m=>m.rank)))
 return {windows:slices.length,results}
}
try{
 const output={plan,docs:await compare(files,tasks),blog:await compare(posts,prior.rows)}
 const url=new URL('rerank.json',import.meta.url)
 if(process.argv.includes('--check'))assert.deepEqual(output,JSON.parse(read(url)))
 else writeFileSync(url,JSON.stringify(output,null,2)+'\n')
}finally{await model.dispose()}
