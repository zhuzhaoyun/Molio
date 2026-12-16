import {test} from 'node:test'
import assert from 'node:assert/strict'
import {createRequire} from 'node:module'
import {readFileSync} from 'node:fs'
import {pathToFileURL} from 'node:url'
import {zip} from './library.mjs'
import {outputs} from './story.mjs'
const {chromium}=createRequire(new URL('../../../../apps/web/package.json',import.meta.url))('@playwright/test')
const home=process.env.LAB_HOME?pathToFileURL(process.env.LAB_HOME):new URL('../../../../apps/landing-page/index.html',import.meta.url)
test('writing issue · trace, download, local notes, reset and narrow layout',async t=>{
 const browser=await chromium.launch()
 t.after(()=>browser.close())
 const p=await browser.newPage({offline:true,viewport:{width:1320,height:870}})
 p.setDefaultTimeout(4000)
 const by=s=>p.locator(s)
 const errors=[]
 const shot=async name=>{if(process.env.LAB_SCREENSHOTS)await p.screenshot({path:'/private/tmp/writing-'+name+'.png'})}
 const download=async s=>{
  const promise=p.waitForEvent('download')
  await by(s).click()
  return readFileSync(await (await promise).path())
 }
 await p.goto(home.href+'#lab')
 await p.getByTestId('lab-writing').click()
 await p.waitForURL('**/lab/writing.html')
 p.on('pageerror',e=>errors.push(e.message))
 p.on('request',r=>{if(/^https?:/.test(r.url()))errors.push(r.url())})
 p.on('console',e=>{if(e.type()==='error')errors.push(e.text())})
 await shot('top')
 assert.equal(await by('#matches label').count(),9)
 await by('#turn summary').click()
 assert.match(await by('#turn details').innerText(),/644 年/)
 const notes=zip.unzipSync(await download('#pack'))
 assert.equal(Object.keys(notes).length,6)
 const trace=JSON.parse(readFileSync(new URL('./record.json',import.meta.url)))
 for(const [name,md] of Object.entries(outputs(trace.cards)))assert.equal(zip.strFromU8(notes['写作笔记库/'+name]),md)
 for(const file of Object.values(notes)){
  for(const [,link] of zip.strFromU8(file).matchAll(/\[\[(.*?)\]\]/g))assert.ok(Object.keys(notes).some(n=>n.endsWith('/'+link+'.md')))
 }
 await by('.ticket a[href="#desk"]').click()
 const sample=(await download('#export')).toString()
 assert.match(sample,/哪些收藏，找得到就够了/)
 const [,line]=sample.match(/新稿\/当初为什么收藏这篇文章？.md · 第 (\d+) 行/)
 assert.ok(zip.strFromU8(notes['写作笔记库/新稿/当初为什么收藏这篇文章？.md']).split('\n')[Number(line)-1].includes('菜谱'))
 await shot('desk')
 await by('#filter').fill('找不到的句子')
 assert.equal(await by('#matches input:checked').count(),1)
 assert.match(await by('#matches').innerText(),/没找到/)
 const file=(name,text)=>({name,mimeType:'text/plain',buffer:Buffer.from(text)})
 const files=by('#files')
 await files.setInputFiles([file('片段.md','第一行\n\n<img src="https://example.org/a">旧记录'),file('新的.txt','下一行')])
 await by('#matches label').nth(2).waitFor()
 assert.equal(await by('#matches img').count(),0)
 assert.ok(await by('#export').isDisabled())
 await by('#filter').fill('旧记录')
 await by('#matches input').check()
 await by('#topic').fill('重看旧记录')
 await by('#thought').fill('我记得有一个反例')
 const brief=(await download('#export')).toString()
 assert.match(brief,/片段.md · 第 3 行/)
 assert.match(brief,/一个反例/)
 assert.doesNotMatch(brief,/魏徵|菜谱|<img|下一行/)
 await files.setInputFiles(file('bad.html','hello'))
 await p.waitForFunction(()=>document.querySelector('#notice').textContent.includes('原内容保留'))
 assert.equal(await by('#draft').textContent(),brief)
 await files.setInputFiles(file('替换.md','甲'.repeat(800)))
 await p.waitForFunction(()=>document.querySelector('#matches').textContent.includes('替换.md'))
 assert.doesNotMatch(await by('#draft').innerText(),/旧记录|反例/)
 for(const width of [820,390,320]){
  await p.setViewportSize({width,height:800})
  assert.equal(await p.evaluate(()=>document.documentElement.scrollWidth),width)
 }
 await by('#reset').click()
 assert.doesNotMatch(await by('#desk').innerText(),/甲甲|替换.md/)
 assert.match(await by('#draft').innerText(),/菜谱/)
 await p.setViewportSize({width:390,height:844})
 await p.evaluate(()=>scrollTo(0,0))
 await shot('mobile')
 assert.deepEqual(errors,[])
 await by('footer a[href="research.html"]').click()
 await by('footer a[href="writing.html#turn"]').click()
 assert.ok(p.url().endsWith('writing.html#turn'))
})
