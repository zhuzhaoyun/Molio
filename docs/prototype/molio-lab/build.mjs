// Rebuild the offline prototype from the pilot benchmark and synthetic answers.
import {readFileSync, writeFileSync} from 'node:fs'
import assert from 'node:assert/strict'
import {groundingResult} from './grounding-result.mjs'
import {prompt as trialPrompt,paperSHA,rubricSHA,sources,questions,scoreSheet} from './evidence.mjs'
import * as chronicle from './chronicle.mjs'
import {createRequire} from 'node:module'
import {join} from 'node:path'
import {sampleVaults} from './examples.mjs'
import {grade, cases, prompt, version} from '../../molio-bench/bench.mjs'

const read = path => readFileSync(new URL(path,import.meta.url),'utf8')
const key = JSON.parse(read('../../molio-bench/key.json'))
const papers = {...cases, 'E+':structuredClone(cases.E)}
papers['E+'].docs.E6 = prompt('E+').split('[E6] ')[1].split('\n')[0]
const demo = ['a','b'].map(name=>JSON.parse(read('../../molio-bench/demo-'+name+'.json')))
// For each paper, one character per missed question (0 = question 10).
// These are deliberate mistakes illustrating regressions, not model observations.
const plans = [
  ['13560 34789 46790','1360 358 469','130 57 49','13 58 490'],
  ['1260 25790 34568','260 2570 458','60 270 48','60 270 8'],
  ['24680 14568 25789','2468 456 2578','268 46 258','268 6 25']
]
const mistakes = {
 E:[['是','E1'],['80','E2'],['10','E6'],['2026-06-12','E1'],['36','E4'],['24','E3 E4'],['E7','E7'],['潮汐','E7'],['否','E6'],['5','E2']],
 H:[['周渔','H8'],['3000','H1'],['1901','H7'],['1900','H6'],['2','H1 H5'],['20','H4'],['H8','H8'],['是','H1 H6'],['1','H5'],['1','H5']],
 R:[['80','R1'],['240','R4'],['68','R2'],['18','R1'],['300','R1 R3 R4'],['3','R1 R3'],['是','R5'],['R1','R1'],['68','R2'],['0.05','R3']]
}
const data={version,examples:sampleVaults(papers),papers,runs:{},instructions:prompt('E').split('\n\n').slice(2,4)}
for (const [id,paper] of Object.entries(papers)) {
  const domain=id[0]
  const pos='EHR'.indexOf(domain)
  const runs=data.runs[id]={}
  const ref=grade(id,{})
  paper.hash=ref.promptSHA256
  paper.keyHash=ref.keySHA256
  paper.targets=ref.rows.map(r=>[r.expected,r.required])
  plans.forEach((variants,m)=>variants.forEach((plan,v)=>{
    const answers={}
    paper.tasks.forEach(([qid],i)=>{
      let [answer,refs]=key[qid]
      if (plan.split(' ')[pos].includes(String((i+1)%10))) [answer,refs]=mistakes[domain][i]
      answers[qid]={answer,refs:refs?refs.split(' '):[]}
    })
    if(domain==='E' && v===3 && m<2) Object.assign(answers,demo[m])
    if (id==='E+' && (m===1 || (m===2 && v>=2))) answers.E01={answer:'是',refs:['E6']}
    const result=grade(id,answers)
    runs[m+''+v]=result.rows.map(r=>[r.submitted.answer,r.submitted.refs,r.reason,r.correct,r.matches])
  }))
}
const {zipSync,strToU8}=createRequire(new URL('../../../apps/web/package.json',import.meta.url))('fflate')
const stats=JSON.parse(read('chronicle-run.json'))
const noteFiles=chronicle.notes(stats)
const pack=Buffer.from(zipSync(Object.fromEntries(Object.entries(noteFiles).map(([k,v])=>['魏徵碑专题/'+k,strToU8(v)])),{mtime:new Date(2026,11,15)}))
data.chronicle={...chronicle,stats,md:chronicle.report(stats),zip:pack.toString('base64')}
const answers=JSON.parse(read('answers.json'))
for(const r of answers.flat()){
 assert.equal(r.paperSHA,paperSHA)
 assert.equal(r.rubricSHA,rubricSHA)
}
const search=['retrieval-run.json','retrieval-split.json'].map(file=>JSON.parse(read(file)))
for(const name of ['blob','modelSHA','probesSHA','chunkChars','maxChunks'])assert.equal(search[0][name],search[1][name])
assert.equal(search[0].blob,stats.blob)
data.trial={prompt:trialPrompt,paperSHA,rubricSHA,sources,questions,answers,search}
data.grounding=groundingResult()
assert.equal(data.grounding.blob,stats.blob)
const logo=readFileSync(new URL('../homepage-redesign-assets/logo.png',import.meta.url)).toString('base64')
const scripts=scoreSheet.toString()+'\n'+read('review.js')+'\n'+read('grounding-view.js')+'\n'+read('study.js')+'\n'+read('work.js')+'\n'+read('app.js')
const styles=read('style.css')+'\n'+read('chronicle.css')+'\n'+read('grounding.css')
const output = read('shell.html').replace('LOGO_DATA',logo)
  .replace('/*CSS*/',()=>styles)
  .replace('/*DATA*/',()=>JSON.stringify(data).replaceAll('<','\\u003c'))
  .replace('/*ART*/',()=>read('art.js')).replace('/*APP*/',()=>scripts)
writeFileSync(new URL('../2026-12-15-molio-lab.html',import.meta.url),output)

if(process.argv[2] && process.argv[2]!=='--v2'&&!process.argv.includes('--review-only')){
 const dir=process.argv[2]
 writeFileSync(join(dir,'molio-chronicle.html'),output.replace('<body>','<body data-start="study">'))
 writeFileSync(join(dir,'molio-grounding.html'),output.replace('<body>','<body data-start="study" data-view="6">'))
 writeFileSync(join(dir,'Molio问答对照.json'),JSON.stringify(data.grounding,null,2))
 writeFileSync(join(dir,'molio-evidence.html'),output.replace('<body>','<body data-start="study" data-view="5">'))
 writeFileSync(join(dir,'molio-retrieval.html'),output.replace('<body>','<body data-start="study" data-view="4">'))
 writeFileSync(join(dir,'史料核证试卷.txt'),trialPrompt)
 writeFileSync(join(dir,'史料实测记录.json'),JSON.stringify(data.trial,null,2))
 writeFileSync(join(dir,'魏徵碑研究报告.md'),data.chronicle.md)
 writeFileSync(join(dir,'魏徵碑专题.zip'),pack)
}

if(process.argv.includes('--v2')){
 const {buildExperience}=await import('./v2/build.mjs')
 buildExperience(data,logo,scripts,styles,process.argv[2]==='--v2'?undefined:process.argv[2])
}
