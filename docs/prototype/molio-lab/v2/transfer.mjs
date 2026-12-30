// Frozen B and D, new corpus. No model API or personal files.
import {readdirSync,readFileSync,writeFileSync,mkdtempSync,rmSync,mkdirSync} from 'node:fs'
import {join} from 'node:path'
import {tmpdir} from 'node:os'
import assert from 'node:assert/strict'
import {grams,selectPassages,digest} from '../grounding.mjs'
import {createSearch} from './engine.mjs'
import {openDatabase} from '../../../../apps/daemon/dist/src/core/db.js'
import {searchVaultFiles,ensureVaultIndexed} from '../../../../apps/daemon/dist/src/core/vault-search.js'
import {TransformersEmbedder,vecBuildVault,createVecSide} from '../../../../apps/daemon/dist/src/core/vault-vec.js'
import {isVecModelPresent,vecModelsRoot} from '../../../../apps/daemon/dist/src/core/vec-preload.js'

const tasks=[
 ['图纸数据提取要依次经过哪三个层次','drawing-data-extraction',3,'图像级、图形级、语义级'],
 ['红楼梦判词里的咏絮才用了谁的典故','hongloumeng-knowledge-graph',6,'谢道韫'],
 ['知识工程绿皮书的内容按几个维度组织','knowledge-engineering-green-paper',11,'六个维度'],
 ['知识图谱工具里，页面链接和本体定义有什么差别','knowledge-graph-building-tools',2,'表达能力和使用方式不同'],
 ['维基数据的条目用哪种编号来标识','knowledge-graph-resource-sites',3,'Q 编号'],
 ['本地知识库第一步怎么判断工具有没有把数据留给我','local-knowledge-base',3,'开放格式'],
 ['明史资料库的索引说核对过多少条引文','mingshi-people-and-institutions',6,'3,209 条'],
 ['Obsidian 把每条笔记存成什么样的文件','molio-vs-obsidian',2,'.md 文件'],
 ['找黑曜石平替时能不能完整沿用原先的插件生态','obsidian-alternative',3,'插件体系与 Obsidian 不同'],
 ['哪类本体负责约束智能体执行操作','ontology-modeling-guide',10,'Agent 本体'],
 ['自己的资料做成知识库后为什么只靠相似度还会漏答案','own-materials-to-knowledge-base',2,'相似的块'],
 ['三国演义人物图谱里有多少个人物组织势力实体','sanguo-people-graph',2,'157 个'],
 ['史记里鸿门宴分散在哪三篇传记中','shiji-knowledge-system',4,'留侯世家'],
 ['网页剪藏会保留标题列表和代码吗','web-clipper-guide',9,'代码块'],
 ['公众号排版用的核心引擎是哪一个','wechat-formatting',3,'doocs/md'],
 ['休谟对因果关系的看法为什么震动了康德','western-philosophy-history-map',10,'习惯性联想'],
 ['两个地方都叫项目却不是同一件事，助手会遇到什么困难','workbuddy-obsidian-knowledge-base',11,'同名不同物'],
 ['安禄山原来叫什么名字','zizhitongjian-people-graph',11,'阿荦山']
]
const missing=['王仁皎展览预约的截止日期','云桥西区审批会议的主持人','西堤雨量计检修工单编号','知识图谱工具测评作者的办公楼门牌号']
const dir=new URL('../../../../apps/landing-page/blog/',import.meta.url)
const files=readdirSync(dir).filter(n=>n.endsWith('.html')&&n!=='index.html').sort()
const texts=files.map(file=>[...readFileSync(new URL(file,dir),'utf8').matchAll(/<p\b[^>]*>([\s\S]*?)<\/p>/ig)].map(m=>m[1].replace(/<[^>]+>/g,'').trim()))
assert.equal(files.length,19)
const old=JSON.parse(readFileSync(new URL('verification.json',import.meta.url)))
for(const [name,path] of [['baseline','../grounding.mjs'],['engine','engine.mjs']])assert.equal(digest(readFileSync(new URL(path,import.meta.url))),old.plan[name])
const cases=tasks.map(([q,f,i,key])=>{
 const v=files.indexOf(f+'.html')+1
 assert.ok(texts[v-1][i].includes(key),q)
 return {q,v,line:i+1,key}
}).concat(missing.map(q=>({q})))
const plan={files,corpusSHA:digest(JSON.stringify(texts)),scriptSHA:digest(readFileSync(new URL(import.meta.url))),engine:old.plan.engine,baseline:old.plan.baseline,paragraphs:texts.flat().length}
console.log(plan.corpusSHA,plan.scriptSHA,plan.paragraphs)
const root=mkdtempSync(join(tmpdir(),'molio-articles-'))
const vault=join(root,'books')
mkdirSync(vault)
const id='public-posts'
texts.forEach((lines,i)=>writeFileSync(join(vault,String(i+1).padStart(2,'0')+'.md'),lines.join('\n')))
const db=openDatabase(root)
assert.ok(isVecModelPresent())
const embedder=new TransformersEmbedder()
assert.equal(digest(readFileSync(join(vecModelsRoot(),embedder.modelId,'onnx/model_quantized.onnx'))),old.plan.modelSHA)
const rows=[]
try{
 db.prepare('INSERT INTO vaults (id,name,path,created_at) VALUES (?,?,?,?)').run(id,id,vault,Date.now())
 await ensureVaultIndexed(db,id,vault)
 assert.equal((await vecBuildVault(db,id,vault,embedder)).indexed,files.length)
 const vec=createVecSide(db,id,vault,embedder)
 const lookup=async(q,limit,hybrid)=>{
  let ready=false
  const checked={async search(q,n){const answer=await vec.search(q,n);ready=answer.available;return answer}}
  const {results}=await searchVaultFiles(db,id,vault,q,limit,hybrid?{vec:checked}:{})
  if(hybrid)assert.ok(ready)
  return results.map(r=>Number(r.fileName.slice(0,2)))
 }
 const index=createSearch(texts)
 for(const c of cases){
  const a=await lookup(c.q,5,true),b=new Set(a)
  for(const g of grams(c.q,2))for(const i of await lookup(g,100,false))b.add(i)
  const d=index(c.q).candidates
  const arms=[a,[...b],d].map(pool=>{
   const hits=selectPassages(texts,pool,c.q)
   const rank=c.v?hits.findIndex(p=>p.vol===c.v&&p.line===c.line&&p.text.includes(c.key))+1:null
   return {count:pool.length,rank,inPool:c.v?pool.includes(c.v):null,top:hits.map(p=>[p.vol,p.line,p.start])}
  })
  rows.push({...c,arms})
 }
}finally{
 db.close()
 await embedder.dispose()
 rmSync(root,{recursive:true,force:true})
}
const out=new URL('transfer.json',import.meta.url)
if(process.argv.includes('--check'))assert.deepEqual(JSON.parse(readFileSync(out)),{plan,rows})
else writeFileSync(out,JSON.stringify({plan,rows},null,2)+'\n')
console.table(rows.map(r=>[r.q,...r.arms.map(a=>r.v?a.rank:a.top.length)]))
