// Offline review copy of the homepage section and all three Lab issues.
import {createRequire} from 'node:module'
import {createHash} from 'node:crypto'
import {readFileSync,writeFileSync,mkdirSync,readdirSync} from 'node:fs'
import {join} from 'node:path'
import assert from 'node:assert/strict'
const {zipSync,strToU8}=createRequire(new URL('../../../apps/web/package.json',import.meta.url))('fflate')
const root=new URL('../../../apps/landing-page/',import.meta.url)
const read=name=>readFileSync(new URL(name,root),'utf8').replaceAll('\r\n','\n')
const output=process.argv[2]
assert.ok(output,'Pass an output directory')
const logo='data:image/png;base64,'+readFileSync(new URL('images/home/logo-mark.png',root)).toString('base64')
const section=read('index.html').match(/<section class="home-section" id="lab"[\s\S]*?<\/section>/)[0]
const home=`<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:; style-src 'unsafe-inline'">
<title>Molio 首页 · 实验室精选预览</title><style>
${read('styles.css')}
${read('home.css')}
body.home .caption{display:flex;align-items:center;gap:10px;margin:4vw auto 28px;color:var(--home-ink-2)}
body.home .caption b{font:bold 26px Georgia,serif;color:var(--home-ink)}
</style></head><body class="home"><main><div class="home-container caption"><img alt="" width="32" height="32" src="${logo}"><b>Molio</b>　官网精选预览</div>${section}</main></body></html>`
const hash=value=>"'sha256-"+createHash('sha256').update(value).digest('base64')+"'"
const script=read('lab/issue-01.js')+'\n'+read('lab/lab.js')
assert.doesNotMatch(script,/<\/script/i)
const css=read('lab/lab.css')
const models=read('lab/models.html')
 .replace("script-src 'self'; style-src 'self'","script-src "+hash(script)+"; style-src "+hash(css))
 .replace(/<link rel="stylesheet"[^>]+>/,()=>'<style>'+css+'</style>')
 .replace(/<script defer[^>]+><\/script>/g,'')
 .replace('../images/home/logo-mark.png',logo)
 .replace('</body>',()=>'<script>'+script+'</script></body>')
const entries={'index.html':home,'lab/index.html':read('lab/index.html'),'lab/models.html':models}
for(const file of ['research','writing','decision','compare','stress','trial'])entries['lab/'+file+'.html']=read('lab/'+file+'.html')
entries['README.md']=readFileSync(new URL('官网试验.md',import.meta.url),'utf8').replaceAll('\r\n','\n')
for(const name of ['stress/responses.json','v2/paired.json','v2/rerank.json']){
 entries[name.split('/').pop()]=readFileSync(new URL(name,import.meta.url),'utf8').replaceAll('\r\n','\n')
}
for(const name of readdirSync(new URL('lab/reports/',root)).sort()){
 if(name.endsWith('.html'))entries['lab/reports/'+name]=read('lab/reports/'+name)
}
mkdirSync(join(output,'lab','reports'),{recursive:true})
for(const [name,text] of Object.entries(entries))writeFileSync(join(output,name),text)
writeFileSync(join(output,'Molio-Lab.zip'),zipSync(Object.fromEntries(Object.entries(entries).map(([n,t])=>[n,strToU8(t)])),{mtime:new Date(2026,11,17)}))
