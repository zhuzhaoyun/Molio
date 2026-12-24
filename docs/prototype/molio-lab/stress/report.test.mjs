import {test} from 'node:test'
import assert from 'node:assert/strict'
import {execFileSync} from 'node:child_process'
import {fileURLToPath,pathToFileURL} from 'node:url'
import {createRequire} from 'node:module'
import {readFileSync} from 'node:fs'
import {makeTrial,packets,targets} from './trial.mjs'
import {report,rows} from './review.mjs'
import {audit} from './audit.mjs'
const {chromium}=createRequire(new URL('../../../../apps/web/package.json',import.meta.url))('@playwright/test')
const home=process.env.LAB_HOME?pathToFileURL(process.env.LAB_HOME):new URL('../../../../apps/landing-page/index.html',import.meta.url)
test('all 16 completed requests stay matched to frozen inputs, notes and source excerpts',()=>{
 execFileSync(process.execPath,[fileURLToPath(new URL('report.mjs',import.meta.url)),'--check'])
 const {plan}=makeTrial()
 assert.equal(rows.length,16)
 for(const [i,r] of rows.entries()){
  assert.equal(r.result.reported,plan.jobs[i].target.split(':')[1])
  assert.equal(r.result.stop,'end_turn')
  assert.ok(r.result.output<=plan.maxTokens)
  for(const excerpt of r.excerpts)assert.ok(r.result.raw.includes(excerpt))
 }
 const a=JSON.parse(readFileSync(new URL('responses.json',import.meta.url)))
 if(process.env.LAB_HOME)assert.deepEqual(JSON.parse(readFileSync(new URL('responses.json',home))),a)
 a.results.reverse()
 assert.throws(()=>audit(a))
 assert.equal(report[3].sides[1].answers[1].verdict,'依据不足')
 assert.equal(report[0].sides[1].answers[0].verdict,'前后矛盾')
})
test('offline report shows each original, trace and both comparison axes at narrow widths',async t=>{
 const browser=await chromium.launch()
 t.after(()=>browser.close())
 const p=await browser.newPage({offline:true,viewport:{width:1360,height:960}})
 p.setDefaultTimeout(4500)
 const errors=[]
 p.on('pageerror',e=>errors.push(e.message))
 p.on('request',r=>{if(/^https?:/.test(r.url()))errors.push(r.url())})
 const el=s=>p.locator(s)
 const click=s=>el(s).click()
 const shot=async name=>{if(process.env.LAB_SCREENSHOTS)await p.screenshot({path:'/private/tmp/trial-'+name+'.png'})}
 await p.goto(new URL('lab/index.html',home).href)
 await p.getByTestId('enterprise-trial').click()
 await el('#topics [href="#missing"][aria-current]').waitFor()
 await shot('wide')
 const seen=new Set()
 for(const c of report){
  await click('#topics [href="#'+c.id+'"]')
  await el('#topics [href="#'+c.id+'"][aria-current]').waitFor()
  for(const n of [0,1,2,3]){
   await click('[data-choice="'+n+'"]')
   const cards=el('article')
   assert.equal(await cards.count(),2)
   for(const k of [0,1]){
    const arm=c.id+'-'+(n<2?n:k)
    const target=targets[n<2?k:n-2]
    const card=cards.nth(k)
    assert.equal(await card.getAttribute('data-model'),target)
    assert.equal(await card.getAttribute('data-arm'),arm)
    const item=rows.find(r=>r.target===target&&r.arm===arm)
    assert.deepEqual(await card.locator('blockquote').allTextContents(),item.excerpts)
    assert.equal(await card.locator('.original pre').textContent(),item.result.raw)
    assert.equal(await card.locator('.input pre').textContent(),packets[arm].content)
    assert.equal(await card.locator('.quote').count(),item.quotes.length)
    seen.add(arm+target)
   }
  }
  assert.equal(await el('#back').getAttribute('href'),'stress.html#'+c.id)
 }
 assert.equal(seen.size,16)
 await click('#back')
 await el('#trial-link[href="trial.html#missing"]').waitFor()
 await click('#trial-link')
 await el('#topics [href="#missing"][aria-current]').waitFor()
 await click('article:last-child .original summary')
 await click('article:last-child .check summary')
 await click('article:last-child .input summary')
 for(const width of [320,390,780,810,1360]){
  await p.setViewportSize({width,height:900})
  await p.evaluate(()=>window.scrollTo(0,0))
  assert.ok(await p.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),String(width))
  if(width===390)await shot('mobile')
 }
 assert.deepEqual(errors,[])
})
