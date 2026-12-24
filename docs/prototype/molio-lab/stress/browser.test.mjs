import {test} from 'node:test'
import assert from 'node:assert/strict'
import {createRequire} from 'node:module'
import {pathToFileURL} from 'node:url'
import {readFileSync} from 'node:fs'
import {packets} from './trial.mjs'
import {cases,taskFor} from './cases.mjs'
const require=createRequire(new URL('../../../../apps/web/package.json',import.meta.url))
const {chromium}=require('@playwright/test')
const {unzipSync,strFromU8}=require('fflate')
const home=process.env.LAB_HOME?pathToFileURL(process.env.LAB_HOME):new URL('../../../../apps/landing-page/index.html',import.meta.url)
test('offline controls, per-file provenance, isolated downloads and narrow screens',async t=>{
 const browser=await chromium.launch()
 t.after(()=>browser.close())
 const page=await browser.newPage({offline:true,viewport:{width:1360,height:960}})
 const errors=[]
 page.on('pageerror',e=>errors.push(e.message))
 page.on('request',r=>{if(/^https?:/.test(r.url()))errors.push(r.url())})
 page.setDefaultTimeout(4000)
 const el=s=>page.locator(s)
 const click=s=>el(s).click()
 const shot=async name=>{if(process.env.LAB_SCREENSHOTS)await page.screenshot({path:'/private/tmp/stress-'+name+'.png'})}
 await page.goto(new URL('lab/index.html',home).href)
 await page.getByTestId('enterprise-stress').click()
 await el('#refs button').first().waitFor()
 await shot('wide')
 for(const c of cases){
  await click('nav [href="#'+c.id+'"]')
  await el('nav [aria-current][href="#'+c.id+'"]').waitFor()
  assert.equal(await el('#status').evaluate(n=>n.classList.contains('miss')),['time','policy'].includes(c.id))
  for(const [i,side] of c.sides.entries()){
   await click('[data-side="'+i+'"]')
   assert.equal(await el('#answer').textContent(),side.answer)
   assert.equal(await el('#request').textContent(),taskFor(c,side))
   await click('[data-mode="1"]')
   assert.equal(await el('#status').evaluate(n=>n.classList.contains('miss')),false)
   for(const [id,quote] of side.quotes){
    await click('#refs [data-doc="'+id+'"]')
    assert.equal(await el('#source mark').first().textContent(),quote)
    assert.equal(await el('#path').textContent(),side.files.find(d=>d.id===id).path)
   }
   if(c.id==='missing'&&i){
    assert.match(await el('#finding').textContent(),/库缺少/)
    assert.equal(await el('[data-doc="E14"]').count(),0)
   }
   await click('#hits summary')
   assert.equal(await el('#terms>div').count(),9)
   const first=el('#terms button').first()
   const id=await first.getAttribute('data-doc')
   await first.click()
   assert.equal(await el('#source').textContent(),side.files.find(d=>d.id===id).md)
   await click('[data-mode="0"]')
   assert.equal(await el('#terms>div').count(),7)
   await click('#hits summary')
   await click('#see-packet')
   assert.ok(await el('#packet').isVisible())
   const input=packets[c.id+'-'+i].content
   assert.equal(await el('#packet').textContent(),input)
   const textFile=page.waitForEvent('download')
   await click('#save-packet')
   assert.equal(readFileSync(await (await textFile).path(),'utf8'),input)
   await click('#packet-title')
   const download=page.waitForEvent('download')
   await click('#download')
   const zip=await download
   assert.match(zip.suggestedFilename(),/^青屿软件-[1-4]-[12]\.zip$/)
   const archive=unzipSync(readFileSync(await zip.path()))
   assert.equal(Object.keys(archive).length,side.files.length)
   for(const d of side.files)assert.equal(strFromU8(archive['青屿软件/'+d.path]),d.md)
  }
 }
 for(const width of [320,390,768,920,1280]){
  await page.setViewportSize({width,height:900})
  for(const c of cases){
   await click('nav [href="#'+c.id+'"]')
   await el('nav [aria-current][href="#'+c.id+'"]').waitFor()
   await click('#hits summary')
   assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),c.id+' '+width)
   if(width===390&&c.id==='policy'){await page.evaluate(()=>window.scrollTo(0,0));await shot('mobile')}
  }
 }
 await click('header a[href="compare.html"]')
 await page.getByTestId('stress-test').click()
 await el('#refs button').first().waitFor()
 await click('header a[href="compare.html"]')
 await click('a[href="stress.html#missing"]')
 await el('[href="#missing"][aria-current]').waitFor()
 assert.match(await el('#answer').textContent(),/资料不足/)
 assert.deepEqual(errors,[])
})
