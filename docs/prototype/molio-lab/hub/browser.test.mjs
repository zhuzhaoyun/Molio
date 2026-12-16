import {test} from 'node:test'
import assert from 'node:assert/strict'
import {createRequire} from 'node:module'
import {readFileSync} from 'node:fs'
import {pathToFileURL,fileURLToPath} from 'node:url'
import {execFileSync} from 'node:child_process'
import {steps,memo} from '../decision/case.mjs'
import {outputs,draft} from '../writing/story.mjs'
import {notes,standalone} from '../field/story.mjs'
const {chromium}=createRequire(new URL('../../../../apps/web/package.json',import.meta.url))('@playwright/test')
const home=process.env.LAB_HOME?pathToFileURL(process.env.LAB_HOME):new URL('../../../../apps/landing-page/index.html',import.meta.url)
const hub=new URL('lab/index.html',home).href
const report=new URL('lab/models.html',home).href
const record=dir=>JSON.parse(readFileSync(new URL('../'+dir+'/record.json',import.meta.url)))
test('Lab hub · native previews, exact artifacts, deep links and time-independent navigation',async t=>{
 execFileSync(process.execPath,[fileURLToPath(new URL('build.mjs',import.meta.url)),'--check'])
 const browser=await chromium.launch()
 t.after(()=>browser.close())
 const p=await browser.newPage({offline:true,viewport:{width:1360,height:890}})
 p.setDefaultTimeout(4000)
 const loc=s=>p.locator(s)
 const click=s=>loc(s).click()
 const shot=async name=>{if(process.env.LAB_SCREENSHOTS)await p.screenshot({path:'/private/tmp/lab-hub-'+name+'.png',fullPage:!name.includes('dialog')})}
 const errors=[]
 p.on('pageerror',e=>errors.push(e.message))
 await p.goto(home.href+'#lab')
 p.on('request',r=>{if(/^https?:/.test(r.url())&&p.url().includes('/lab/'))errors.push(r.url())})
 await p.getByTestId('lab-hub').click()
 await p.waitForURL(hub)
 await shot('wide')
 const field=record('field')
 const expected=[
  ['decision',memo(steps.at(-1)),'#review'],
  ['writing',outputs(record('writing').cards)[draft].replace(/\[\[(.*?)\]\]/g,'《$1》'),'#desk'],
  ['research',standalone(notes(field.evidence,field.blob)),'#reuse']
 ]
 for(const [id,md,section] of expected){
  const opener='[data-preview="'+id+'"]'
  await click(opener)
  assert.equal(await loc('dialog').isVisible(),true)
  assert.equal(await loc('#body').evaluate(n=>n.scrollTop),0)
  assert.match(await loc('#body h3').first().innerText(),new RegExp(md.split('\n')[0].slice(2)))
  if(id==='decision')await shot('dialog')
  const pending=p.waitForEvent('download')
  await click('#save')
  assert.equal(readFileSync(await (await pending).path(),'utf8'),md)
  await p.keyboard.press('Escape')
  assert.ok(await loc('dialog').isHidden())
  assert.ok(await loc(opener).evaluate(n=>document.activeElement===n))
  await click(opener)
  await click('#try')
  await p.waitForURL('**/'+id+'.html'+section)
  await loc(section).waitFor()
  await click('header a[href="index.html"]')
  await p.waitForURL(hub)
  await p.getByTestId('open-'+id).click()
  await p.waitForURL('**/'+id+'.html')
  await click('footer a[href="index.html"]')
 }
 for(const [q,k] of [['04',1],['09',3],['04',2]]){
  await click('.cell[href="models.html#q'+q+'-'+k+'"]')
  await loc('#tabs a[href="#q'+q+'"][aria-current="true"]').waitFor()
  await loc('[data-audit="'+(k-1)+'"][aria-expanded=true]').waitFor()
  assert.equal(await loc('#audit').isVisible(),true)
  await click('header a[href="index.html"]')
 }
 await click('#models a[href="reports/index.html"]')
 await click('a[href="../index.html"]')
 for(const hash of ['#q01','#q09','#try10','#method']){
  await p.goto(hub+hash)
  await p.waitForURL(report+hash)
  await loc(hash==='#method'?'#record':hash==='#try10'?'#query':'#tabs [href="'+hash+'"][aria-current=true]').waitFor()
 }
 await p.goto(hub+'#work')
 await p.setViewportSize({width:320,height:780})
 await click('[data-preview="research"]')
 await shot('dialog-mobile')
 assert.ok(await loc('#sample').evaluate(d=>d.scrollWidth<=d.clientWidth&&d.getBoundingClientRect().bottom<=innerHeight))
 await click('#close')
 for(const width of [320,390,660,881,910,1090,1440]){
  await p.setViewportSize({width,height:820})
  assert.ok(await p.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),'width '+width)
  assert.equal(await loc('.cell').count(),30)
  assert.ok(await loc('article h2').evaluateAll(headings=>headings.every(h=>h.offsetHeight<=parseFloat(getComputedStyle(h).lineHeight)*2+1)),'title wraps at '+width)
  if(width===390)await shot('phone')
 }
 await p.goto(home.href+'#lab')
 await p.getByTestId('lab-models').click()
 await p.waitForURL(hub+'#models')
 assert.deepEqual(errors,[])
})
