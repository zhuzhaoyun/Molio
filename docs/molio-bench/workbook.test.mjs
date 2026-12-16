import {test} from 'node:test'
import assert from 'node:assert/strict'
import {createRequire} from 'node:module'
import {mkdtempSync,readFileSync,rmSync} from 'node:fs'
import {join} from 'node:path'
import {tmpdir} from 'node:os'
import {pathToFileURL} from 'node:url'
import {exportBank} from './export.mjs'
import {bank} from './standard.mjs'
const {chromium}=createRequire(new URL('../../apps/web/package.json',import.meta.url))('@playwright/test')
test('offline workbook checks source selection, preserves attempts and separates long-form review',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'molio-workbook-'))
  t.after(()=>rmSync(dir,{recursive:true,force:true}))
  exportBank(dir)
  const browser=await chromium.launch()
  t.after(()=>browser.close())
  const page=await browser.newPage({offline:true,viewport:{width:1380,height:910}})
  const errors=[]
  page.on('pageerror',e=>errors.push(e.message))
  page.on('request',r=>{if(/^http/.test(r.url()))errors.push(r.url())})
  page.setDefaultTimeout(3000)
  const el=s=>page.locator(s)
  const domain=i=>el('nav button').nth(i).click()
  const grab=async id=>{
    const pending=page.waitForEvent('download')
    await el('#'+id).click()
    return readFileSync(await (await pending).path(),'utf8')
  }
  await page.goto(pathToFileURL(join(dir,'题库练习.html')).href)
  assert.deepEqual(errors,[])
  assert.equal(await el('nav button').count(),6)
  for(const [i,p] of bank.entries()){
    await domain(i)
    assert.equal(await grab('paper'),p.prompt)
    assert.equal(await el('#numbers button').count(),10)
    assert.equal(await el('#docs button').count(),Object.keys(p.docs).length)
  }
  await el('#numbers button').nth(6).click()
  await el('#answer').fill('3')
  for(const id of ['X7','X1','X2','X4'])await el('[data-id="'+id+'"]').click()
  await el('#check').click()
  assert.match(await el('#feedback').innerText(),/依据不符/)
  await el('[data-id=X5]').click()
  assert.ok(await el('#feedback').isHidden())
  await el('#check').click()
  assert.match(await el('#feedback').innerText(),/通过/)
  await domain(0)
  await domain(4)
  assert.equal(await el('#answer').inputValue(),'3')
  assert.ok(JSON.parse(await grab('results')).items[6].result.pass)
  if(process.env.LAB_SCREENSHOTS)await page.screenshot({path:join(tmpdir(),'molio-bench-page.png')})
  await el('#numbers button').nth(8).click()
  await el('#answer').fill('未知')
  await el('#check').click()
  assert.match(await el('#progress').innerText(),/通过 2 题/)
  await domain(5)
  assert.ok(await el('#short').isHidden())
  assert.doesNotMatch(await grab('paper'),/分评阅|判据|W0[1-9]/)
  await el('#essay').fill('标题\n测试用文稿[W3]。')
  for(let i=0;i<5;i++){
    await el('#review select').nth(i).selectOption('1')
    if(i<4)await el('#review input').nth(i).fill('测试评语')
  }
  assert.equal(JSON.parse(await grab('exportEssay')).total,null)
  await el('#review input').last().fill('测试评语')
  await el('#rework').check()
  const saved=JSON.parse(await grab('exportEssay'))
  assert.equal(saved.total,5)
  assert.equal(saved.count,5)
  assert.equal(saved.rework,true)
  for(const width of [768,390,320]){
    await page.setViewportSize({width,height:820})
    for(const i of [5,3,4]){
      await domain(i)
      assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),'overflow '+width+' '+i)
    }
  }
  assert.deepEqual(errors,[])
})
