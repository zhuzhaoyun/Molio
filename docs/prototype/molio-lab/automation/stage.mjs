import {mkdirSync,readdirSync,readFileSync,writeFileSync,existsSync,renameSync} from 'node:fs'
import assert from 'node:assert/strict'
import {join} from 'node:path'
import {analyze,render,page} from './report.mjs'

const valid=/^[0-9]{4}-[0-9]{2}-[0-9]{2}-[a-z0-9][a-z0-9-]{0,60}$/

export function stage(dir,id,dest) {
  assert.match(id,valid,'ID 格式示例 2026-12-15-history')
  const record=JSON.parse(readFileSync(join(dir,'report.json'),'utf8'))
  assert.equal(record.version,1)
  const {groups}=record
  const analysis=analyze(groups)
  assert.deepEqual(analysis,record.analysis,'重算结果与报告不符')
  assert.ok(analysis.some(a=>a.runs.some(r=>r.totals)),'没有可计分答卷，保留本地失败记录')
  const content=render(groups,analysis,{site:true})
  mkdirSync(dest,{recursive:true})
  const file=join(dest,id+'.html')
  if(existsSync(file)){
    assert.ok(readFileSync(file,'utf8')===content,'该期已有不同内容，请使用新 ID 保留原记录')
  }else writeFileSync(file,content,{flag:'wx'})
  const names=readdirSync(dest).filter(s=>s.endsWith('.html')&&valid.test(s.slice(0,-5))).sort().reverse()
  const links=names.map(name=>{
    const date=name.slice(0,10)
    return `<a class="row pair" href="${name}"><b>${date}　/　${name.slice(11,-5)}</b><span>查看逐题对照 →</span></a>`
  }).join('')
  const index=page('实测报告',`<main><div class="intro"><a href="../models.html#q09">← 返回史料问答</a>　<a href="../index.html">Molio Lab 首页</a>
    <h1>实测报告</h1><p>按期保留原始答卷、失分原因与未完成记录。每份报告只比较同一组试验中的结果。</p></div>
    <section>${links}</section></main>`)
  writeFileSync(join(dest,'index.html.tmp'),index)
  renameSync(join(dest,'index.html.tmp'),join(dest,'index.html'))
  return file
}
