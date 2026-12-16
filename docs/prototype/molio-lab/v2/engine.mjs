// Same pure retrieval code runs in the evaluation harness and the browser.
// No references, targets or model answers are indexed.
export function createSearch(files){
 const postings=new Map()
 const terms=(s,n)=>{
  const out=new Set()
  for(const token of s.toLowerCase().match(/[\p{L}\p{N}]+/gu)||[]){
   for(let i=0;i<=token.length-n;i++)out.add(token.slice(i,i+n))
  }
  return [...out]
 }
 files.forEach((lines,id)=>{
  for(const key of terms(lines.join('\n'),2)){
   if(!postings.has(key))postings.set(key,[])
   postings.get(key).push(id)
  }
 })
 return function search(query){
  const scores=new Map()
  const pairs=[]
  for(const key of terms(query,2)){
   const docs=postings.get(key)
   if(!docs)continue
   const weight=1+Math.log((files.length+1)/(docs.length+1))
   for(const id of docs)scores.set(id,(scores.get(id)||0)+weight)
   pairs.push([key,weight])
  }
  const ids=[...scores.keys()].sort((a,b)=>scores.get(b)-scores.get(a)||a-b).slice(0,12)
  const ranked=[]
  const single=terms(query,1),long=terms(query,3)
  for(const id of ids){
   for(const [i,line] of files[id].entries()){
    if(!line.trim()||line.startsWith('#'))continue
    for(let start=0;;start+=270){
     const text=line.slice(start,start+350),s=text.toLowerCase()
     const matches=pairs.filter(([key])=>s.includes(key))
     if(matches.length){
      const score=(matches.reduce((a,[,w])=>a+w,0)+long.filter(t=>s.includes(t)).length*3+single.filter(t=>s.includes(t)).length*.15)/(1+Math.sqrt(text.length/350)*.25)
      ranked.push({vol:id+1,line:i+1,start,text,score:Math.round(score*1000),matches:matches.map(([key])=>key)})
     }
     if(start+350>=line.length)break
    }
   }
  }
  ranked.sort((a,b)=>b.score-a.score||a.vol-b.vol||a.line-b.line||a.start-b.start)
  return {candidates:ids.map(id=>id+1),passages:ranked.slice(0,2)}
 }
}
