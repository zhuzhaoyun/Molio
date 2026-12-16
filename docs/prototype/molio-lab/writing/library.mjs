import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import {createRequire} from 'node:module'
import {notes} from '../field/story.mjs'
import {digest} from '../grounding.mjs'
export const zip=createRequire(new URL('../../../../apps/web/package.json',import.meta.url))('fflate')
const blog=new URL('../../../../apps/landing-page/blog/',import.meta.url)
const read=name=>readFileSync(new URL(name,blog),'utf8').replaceAll('\r\n','\n')
const posts=JSON.parse(read('posts.json')).filter(post=>post.date<='2026-10-24')
const first=JSON.parse(readFileSync(new URL('../field/record.json',import.meta.url)))
export function library(archive){
 const out={}
 for(const {slug,title,date} of posts){
  const html=read(slug+'.html')
  const url='https://molio.cn/blog/'+slug+'.html'
  assert.ok(html.includes(url))
  const article=html.match(/<article\b[^>]*>([\s\S]*?)<\/article>/i)?.[1]??html.match(/<main\b[^>]*>([\s\S]*?)<\/main>/i)[1]
  const lines=Array.from(article.matchAll(/<p\b[^>]*>([\s\S]*?)<\/p>/ig),m=>m[1].replace(/<[^>]*>/g,'').replace(/&nbsp;/g,' ').replace(/&quot;/g,'"').replace(/&amp;/g,'&').replace(/\s+/g,' ').trim()).filter(Boolean)
  assert.ok(lines.length,slug)
  out['旧稿/'+slug+'.md']={title,date,url,md:['# '+title,url,...lines].join('\n\n')+'\n'}
 }
 assert.equal(Object.keys(out).length,19)
 const previous=archive?Object.fromEntries(Object.entries(zip.unzipSync(readFileSync(archive))).map(([p,b])=>[p.replace(/^魏徵碑\//,''),zip.strFromU8(b)])):notes(first.evidence,first.blob)
 for(const {name,sha} of first.saved){
  const md=previous[name]
  assert.equal(digest(md),sha,name)
  out['魏徵碑/'+name]={title:name.slice(0,-3),date:'2026-12-16',md}
 }
 return out
}
