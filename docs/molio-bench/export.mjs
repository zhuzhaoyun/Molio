import {readFileSync,writeFileSync,mkdirSync} from 'node:fs'
import {join,dirname} from 'node:path'
import {createRequire} from 'node:module'
import {bank,writing,bankSHA,version,checkAnswer} from './standard.mjs'
const {zipSync,strToU8}=createRequire(new URL('../../apps/web/package.json',import.meta.url))('fflate')
const read=name=>readFileSync(new URL(name,import.meta.url),'utf8')
export function exportBank(dir){
  const entries={}
  entries['题库练习.html']=read('workbook.html')
    .replace('/*DATA*/',()=>JSON.stringify({bank,writing,bankSHA}).replaceAll('<','\\u003c')+';')
    .replace('/*GRADE*/',()=>checkAnswer.toString())
  entries['进展总览.md']=read('进展总览.md')
  entries['使用说明.md']=read('使用说明.md')
  entries['评审专用/参考答案.json']=JSON.stringify({version,bankSHA,bank,writing},null,2)
  entries['评审专用/长文判据.md']=['# '+writing.id,writing.rule,...writing.criteria.flatMap(([name,...levels])=>['## '+name,...levels.map((s,i)=>'- '+i+' 分　'+s)])].join('\n\n')
  for(const p of bank){
    entries['试卷/'+p.code+'-'+p.name+'.txt']=p.prompt
    for(const [id,text] of Object.entries(p.docs))entries['纯材料/'+p.code+'/'+id+'.md']=text+'\n'
  }
  entries['试卷/W-LONG-01.txt']=writing.prompt
  for(const [name,text] of Object.entries(entries)){
    const path=join(dir,name)
    mkdirSync(dirname(path),{recursive:true})
    writeFileSync(path,text)
  }
  const bundle=files=>zipSync(Object.fromEntries(files.map(([n,t])=>[n,strToU8(t)])),{mtime:new Date(2026,11,16)})
  writeFileSync(join(dir,'Molio-Bench-0.2.zip'),bundle(Object.entries(entries)))
  writeFileSync(join(dir,'仅试题.zip'),bundle(Object.entries(entries).filter(([name])=>name.startsWith('试卷/'))))
  console.log('离线题库已生成',join(dir,'题库练习.html'))
}
