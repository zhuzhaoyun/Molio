import {reviewPack} from './build.mjs'
import {test} from 'node:test'
import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import {createRequire} from 'node:module'
import {createSearch} from './engine.mjs'
import {libraries} from './fixtures.mjs'
import {selectPassages} from '../grounding.mjs'
const req=createRequire(new URL('../../../../apps/web/package.json',import.meta.url))
const {chromium}=req('@playwright/test')
const {unzipSync,strFromU8}=req('fflate')
const url=new URL('../../2026-12-15-molio-lab-v2.html',import.meta.url).href
const runs=JSON.parse(readFileSync(new URL('verification.json',import.meta.url)))
const control=JSON.parse(readFileSync(new URL('control.json',import.meta.url)))
test('disjoint volumes, frozen metrics and controlled ranker comparison',()=>{
 const [dev,fresh]=runs.groups
 assert.equal(fresh.rows.filter(r=>dev.rows.some(x=>x.vol===r.vol)).length,0)
 assert.deepEqual(runs.groups.map(g=>[0,1,2].map(k=>g.rows.filter(r=>r.metrics[k].rank).length)),[[2,6,5],[0,10,9],[6,6,6],[6,6,6]])
 for(const g of runs.groups){
  assert.deepEqual(control.groups[g.name].map(r=>!!r.rank),g.rows.map(r=>!!r.metrics[1].rank))
  assert.ok(g.rows.every(r=>r.metrics[2].count<=12))
 }
 for(const l of libraries){
  const files=l.docs.map(d=>[d[1]]),search=createSearch(files)
  for(const [query,doc,word] of l.tasks){
   const hits=selectPassages(files,search(query).candidates,query)
   assert.ok(hits.some(p=>p.vol===doc&&p.text.includes(word)))
  }
 }
})
test('V2 offline from feature through evidence, quote verification, note export and personal files',async t=>{
 const browser=await chromium.launch()
 t.after(()=>browser.close())
 const page=await browser.newPage()
 const errors=[]
 page.on('pageerror',e=>{errors.push(e.message);console.log(e.message)})
 page.on('request',r=>{if(/^https?:/.test(r.url()))errors.push(r.url())})
 page.setDefaultTimeout(3000)
 const el=s=>page.locator(s).first()
 const click=async s=>el(s).click()
 const overflow=async()=>page.evaluate(()=>document.documentElement.scrollWidth-innerWidth)
 const snapshot=async name=>{if(process.env.LAB_SCREENSHOTS)await page.screenshot({path:'/private/tmp/mol-v2-'+name+'.png',fullPage:true})}
 await page.setViewportSize({width:1440,height:920})
 await page.goto(url)
 await el('[data-feature-lab]').waitFor()
 await snapshot('site')
 await click('[data-feature-lab]')
 assert.equal(await el('.gold mark').innerText(),'李叔度')
 await click('[data-item="3"]')
 await click('#groundCheck [href*="desk"]')
 await el('#localQuestion').waitFor()
 assert.match(await el('#localQuestion').inputValue(),/储位/)
 await el('#examplesV2').selectOption('8')
 assert.match(await el('#localOriginal').innerText(),/李叔度/)
 await click('[data-take]')
 assert.ok(await el('[data-record]').isEnabled())
 await el('#localQuote').fill('李叔度说过这句话')
 assert.ok(await el('[data-record]').isDisabled())
 await el('#localQuote').fill('行军司马李叔度曰')
 await click('[data-record]')
 await click('[data-record]')
 assert.equal(await page.locator('[data-read-note]').count(),1)
 await snapshot('desk')
 await click('[data-read-note]')
 const note=page.waitForEvent('download')
 await click('[data-note-export]')
 assert.match(readFileSync(await (await note).path(),'utf8'),/行军司马李叔度曰/)
 await page.keyboard.press('Escape')
 await click('[data-lib="company"]')
 const sample=page.waitForEvent('download')
 await click('[data-download-vault]')
 const files=unzipSync(readFileSync(await (await sample).path()))
 assert.equal(Object.keys(files).length,12)
 assert.ok(Object.values(files).every(x=>!strFromU8(x).includes('参考答案')))
 await click('[data-lib="mine"]')
 await el('#localPick').setInputFiles({name:'个人资料.md',mimeType:'text/markdown',buffer:Buffer.from('# 现场\n云杉项目的交接人在东站 <img src="https://bad.invalid">')})
 await page.waitForFunction(()=>document.querySelector('#loadState')?.textContent.includes('已读取'))
 await el('#localQuestion').fill('云杉项目在哪里交接')
 await click('#localForm button')
 assert.match(await el('#localOriginal').innerText(),/东站/)
 assert.equal(await page.locator('#localOriginal img').count(),0)
 assert.ok(!page.url().includes('云杉'))
 await click('[data-take]')
 await click('[data-record]')
 await el('#localPick').setInputFiles({name:'错误.pdf',mimeType:'application/pdf',buffer:Buffer.from('bad')})
 assert.match(await el('#loadState').innerText(),/未替换/)
 await click('[data-wipe]')
 assert.equal(await page.locator('#localOriginal,[data-read-note]').count(),0)
 await click('nav [href="#validation"]')
 await el('.summaryV2').waitFor()
 await snapshot('validation')
 assert.equal(await page.locator('[data-probe]').count(),12)
 await click('[data-group="science"]')
 await page.waitForFunction(()=>document.querySelectorAll('[data-probe]').length===6)
 for(const id of ['company','science']){
  await click('[data-group="'+id+'"]')
  await click('[data-replay="'+id+'"]')
  assert.match(await el('#replayed').innerText(),/逐题名次与记录一致/)
  assert.equal(await page.locator('#replayed a').count(),6)
 }
 for(const width of [1024,800,768,390,320]){
  await page.setViewportSize({width,height:870})
  for(const [route,selector] of [['feature','.showcase'],['desk?lib=history&item=8','#localOriginal'],['study?tab=6','#groundCheck'],['validation','.vrow']]){
   await page.goto(url+'#'+route)
   await el(selector).waitFor()
   if(width===390)await snapshot('mobile-'+route.split('?')[0])
   assert.equal(await overflow(),0,route+' '+width)
  }
 }
 assert.deepEqual(errors,[])
})
test('the review archive contains every local link used by the Markdown guides',()=>{
 const docs=['产品需求','评测规范','检索验证'].map(k=>readFileSync(new URL(k+'.md',import.meta.url),'utf8'))
 const targets=docs.flatMap(doc=>Array.from(doc.matchAll(/\]\(([^)]+)\)/g),m=>m[1].split('#')[0])).filter(t=>!t.startsWith('https:'))
 const entries=unzipSync(reviewPack(docs,'html','{}'))
 for(const target of targets)assert.ok(entries[target],target)
 assert.equal(strFromU8(entries['Molio-Lab-检索记录.json']),'{}')
})
