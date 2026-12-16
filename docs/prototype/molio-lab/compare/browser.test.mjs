import {test} from 'node:test'
import assert from 'node:assert/strict'
import {createRequire} from 'node:module'
import {pathToFileURL} from 'node:url'
import {readFileSync} from 'node:fs'
const {chromium}=createRequire(new URL('../../../../apps/web/package.json',import.meta.url))('@playwright/test')
const hub=process.env.LAB_HOME?new URL('lab/index.html',pathToFileURL(process.env.LAB_HOME)):new URL('../../../../apps/landing-page/lab/index.html',import.meta.url)
test('open both comparison axes, inspect literal and broken records, verify offline use',async t=>{
 const browser=await chromium.launch()
 t.after(()=>browser.close())
 const p=await browser.newPage({offline:true,viewport:{width:1330,height:940}})
 const errors=[]
 p.on('pageerror',e=>errors.push(e.message))
 p.on('request',r=>{if(/^https?:/.test(r.url()))errors.push(r.url())})
 p.setDefaultTimeout(3500)
 await p.goto(hub.href)
 await p.getByTestId('enterprise-compare').click()
 await p.waitForURL('**/lab/compare.html')
 if(process.env.LAB_SCREENSHOTS)await p.screenshot({path:'/private/tmp/molioscenarios-compare.png'})
 const get=s=>p.locator(s)
 for(const [index,pair] of [[0,['1','2']],[1,['0','3']],[2,['0','1']],[3,['3','2']]]){
  await get('[data-pair="'+index+'"]').click()
  assert.deepEqual(await get('article:visible').evaluateAll(nodes=>nodes.map(n=>n.dataset.i)),pair)
 }
 await get('#expand').click()
 assert.equal(await get('.memo[open]:visible').count(),2)
 assert.match(await get('[data-i="3"]').innerText(),/解析失败/)
 const original=JSON.parse(readFileSync(new URL('responses.json',import.meta.url))).results[3].raw
 assert.equal(await get('[data-i="3"] pre').textContent(),original)
 await get('[data-pair="0"]').click()
 await get('[data-i="1"] .citations>summary').click()
 assert.match(await get('[data-i="1"] .citations').innerText(),/仅空白差异/)
 for(const width of [320,390,810]){
  await p.setViewportSize({width,height:840})
  assert.equal(await p.evaluate(()=>document.documentElement.scrollWidth),width)
 }
 await get('header a[href="decision.html#review"]').click()
 await get('a[href="compare.html"]').click()
 await p.waitForURL('**/lab/compare.html')
 assert.deepEqual(errors,[])
})
