import {test} from 'node:test'
import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import {createHash} from 'node:crypto'
const read = file => readFileSync(new URL('../'+file,import.meta.url),'utf8')
const source = read('lab/issue-01.js')
const issue = JSON.parse(source.split('const issue = ')[1].trim().slice(0,-1))

test('homepage and Lab connect all three tasks, separate results, and return routes',()=>{
 const home = read('index.html')
 const hub=read('lab/index.html')
 for(const suffix of ['','#models'])assert.ok(home.includes('href="lab/index.html'+suffix+'"'))
 for(const name of ['decision','writing','research']){
  assert.ok(home.includes('href="lab/'+name+'.html"'))
  assert.ok(hub.includes('href="'+name+'.html"'))
  assert.ok(hub.includes('data-preview="'+name+'"'))
  const reader=read('lab/'+name+'.html')
  assert.ok(reader.includes('href="index.html"')&&reader.includes('href="models.html#q09"'))
 }
 const story=read('lab/research.html')
 assert.equal(story.match(/data-source="/g).length,7)
 assert.ok(read('lab/models.html').includes('href="#q04"'))
 assert.equal(hub.match(/class="cell /g).length,30)
 for(const [batch,{rows}] of issue.batches.entries())for(const [i,r] of rows.entries()){
  const href='models.html#q'+String(i+1).padStart(2,'0')+'-'+(batch+1)
  assert.ok(hub.includes('class="cell '+(r.pass?'pass':'miss')+'" href="'+href+'"'),href)
 }
 for(const tag of ['style','script']){
  const code=hub.split('<'+tag+'>')[1].split('</'+tag+'>')[0]
  assert.ok(hub.includes(tag+"-src 'sha256-"+createHash('sha256').update(code).digest('base64')+"'"))
 }
 assert.doesNotMatch(hub,/fetch\(|\/Users\/|localStorage|sessionStorage|XMLHttpRequest|api_key/)
 assert.equal(issue.questions.length,10)
 assert.deepEqual(issue.batches.map(b=>b.rows[8].pass),[false,false,true])
 assert.deepEqual(issue.batches.map(b=>b.rows[3].pass),[true,false,false])
 assert.deepEqual(issue.batches[2].rows[7].via,[2])
 assert.deepEqual(issue.first.map(b=>b.status),['输出截断','输出截断','已交卷'])
 assert.doesNotMatch(source,/\/Users\/|auth_token|authorization|api_key|sk-[a-z0-9]{20}/i)
})
test('regrade public answers against the included sources and prompt hashes',()=>{
 const clean = text => text.replace(/[^\p{Script=Han}]/gu,'')
 for(const [k,batch] of issue.batches.entries()){
  assert.equal(createHash('sha256').update(batch.prompt).digest('hex'),batch.promptSHA)
  assert.equal(batch.rows.length,10)
  const raw = batch.raw.trim().split('\n')
  batch.rows.forEach(({answer,vol,quote,pass},i)=>{
   const q = issue.questions[i]
   assert.equal(raw[i],[String(i+1).padStart(2,'0'),answer,vol,quote].join('|'))
   const text = clean(quote)
   assert.equal(pass,answer===q.answer && String(q.vol)===vol && text.length>=6 && text.length<=32 && text.includes(answer) && clean(q.text).includes(text))
   assert.ok(q.passages[k].every(p=>batch.prompt.includes(p.text)))
  })
  assert.equal(batch.rows.filter(r=>r.pass).length,[3,4,7][k])
 }
})

test('the lab links to a static report index, including incomplete requests and comparable batches',()=>{
 const nav=read('lab/index.html')
 assert.ok(nav.includes('href="reports/index.html"'))
 const index=read('lab/reports/index.html')
 const paths=Array.from(index.matchAll(/href="([\d-]+[a-z0-9-]+\.html)"/g),m=>m[1])
 assert.ok(paths.includes('2026-12-15-history.html'))
 for(const path of paths){
  const html=read('lab/reports/'+path)
  assert.doesNotMatch(html,/<script\b|\/Users\/|authorization:|api_key|sk-[a-z0-9]{20}/i)
  if(path==='2026-12-15-history.html'){
   assert.equal(html.match(/class="answer"/g).length,11)
   assert.equal(html.match(/class="warn">输出截断/g).length,3)
   assert.ok(html.includes('原先通过、本次未过　04、05'))
  }
 }
})
