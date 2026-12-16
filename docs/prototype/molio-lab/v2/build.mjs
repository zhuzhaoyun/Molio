import {readFileSync,writeFileSync,mkdirSync} from 'node:fs'
import {join} from 'node:path'
import {createRequire} from 'node:module'
import {libraries} from './fixtures.mjs'
import {createSearch} from './engine.mjs'
import {selectPassages,grams,digest} from '../grounding.mjs'
const {zipSync,strToU8}=createRequire(new URL('../../../../apps/web/package.json',import.meta.url))('fflate')
const read=name=>readFileSync(new URL(name,import.meta.url),'utf8')
const pack=entries=>Buffer.from(zipSync(Object.fromEntries(entries.map(([name,text])=>[name,strToU8(text)])),{mtime:new Date(2026,11,15)}))
const docs=['产品需求','评测规范','检索验证']
const extras=['评审记录.html','产品评审.md']
const recordName='Molio-Lab-检索记录.json'
export function reviewPack(bodies,html,records){
 return pack([...extras.map(name=>[name,read(name)]),...docs.map((name,i)=>[name+'.md',bodies[i]]),['Molio-Lab-V2.html',html],[recordName,records]])
}
export function buildExperience(data,logo,app,css,dir){
 const verification=JSON.parse(read('verification.json')),control=JSON.parse(read('control.json'))
 if(control.base!==digest(read('verification.json')))throw Error('Mismatched control set')
 for(const [name,file] of Object.entries({fixtures:'fixtures.mjs',engine:'engine.mjs',baseline:'../grounding.mjs',script:'verify.mjs'})){
  if(verification.plan[name]!==digest(read(file)))throw Error('Re-run verification for '+file)
 }
 const {refs}=data.grounding
 const history={id:'history',name:'通鉴十则',type:'历史研究',title:'李晟的哪位同僚提出异议？',summary:'阅读魏徵专题的十段摘录，试着从凤翔的一次对话找回人名与出处。',
 docs:refs.map(r=>['卷 '+r.vol+' · 第 '+r.line+' 行',r.text]),
 tasks:refs.map((r,i)=>[r.question.split('？')[0],i+1,r.answer])}
 const samples=[history,...libraries].map(lib=>{
  const zip=pack(lib.docs.map(([name,text],i)=>[lib.name+'/'+String(i+1).padStart(2,'0')+' '+name+'.md','# '+name+'\n\n'+text+'\n']))
  return {...lib,zip:zip.toString('base64')}
 })
 const transfer=JSON.parse(read('transfer.json')),rerank=JSON.parse(read('rerank.json'))
 if(transfer.plan.scriptSHA!==digest(read('transfer.mjs'))||rerank.plan.script!==digest(read('rerank.mjs'))||
    rerank.plan.blog!==transfer.plan.corpusSHA||rerank.plan.weights!==verification.plan.modelSHA||
    transfer.plan.engine!==verification.plan.engine||transfer.plan.baseline!==verification.plan.baseline)
   throw Error('Mismatched paragraph tests')
 const v2={samples,verification,control,transfer,rerank}
 const html=read('../shell.html').replace('LOGO_DATA',logo)
 .replace('<body>','<body data-start="feature" class="v2">')
 .replace('/*CSS*/',()=>css+'\n'+read('design.css'))
 .replace('/*DATA*/',()=>JSON.stringify({...data,v2}).replaceAll('<','\\u003c'))
 .replace('/*ART*/',()=>read('../art.js'))
 .replace('/*APP*/',()=>[createSearch,grams,selectPassages,read('flow.js'),read('transfer-view.js'),read('desk.js'),app].join('\n'))
 writeFileSync(new URL('../../2026-12-15-molio-lab-v2.html',import.meta.url),html)
 if(dir){
  mkdirSync(dir,{recursive:true})
  writeFileSync(join(dir,'Molio-Lab-V2.html'),html)
  const records=JSON.stringify({verification,control,transfer,rerank},null,2)
  writeFileSync(join(dir,recordName),records)
  for(const name of extras)writeFileSync(join(dir,name),read(name))
  const bodies=docs.map(name=>read(name+'.md'))
  docs.forEach((name,i)=>writeFileSync(join(dir,name+'.md'),bodies[i]))
  writeFileSync(join(dir,'Molio-Lab-V2.zip'),reviewPack(bodies,html,records))
 }
}
