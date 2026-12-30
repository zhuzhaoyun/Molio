import {createHash} from 'node:crypto'
export const digest=text=>createHash('sha256').update(text).digest('hex')
// Keep retrieval independent of the labels. Same subject as the reading
// exercise, but these are new, short, open-response items.
export const prompts=[
 '魏徵被指偏袒亲戚，太宗派谁调查？填全名。',
 '魏徵解释偏信之害时，举了梁武帝偏信谁的例子？填全名。',
 '太宗因魏徵当廷顶撞而发怒，皇后换上什么服装道贺？填原文衣名。',
 '太宗为消除储位疑虑，任命魏徵辅导太子，正式官衔是什么？',
 '魏徵去世后，妻子辞去朝廷所赐的隆重仪仗，用什么车载棺下葬？填原文车名。',
 '太宗怀疑魏徵结党时，有人说魏徵把谏辞给哪位起居郎看？填全名。',
 '太宗从辽东回师后感叹魏徵若在会阻止他，复立碑时下令用哪种祭礼？填原文名称。',
 '王仁皎死后，他的儿子请求把坟修到多高？用原文汉字和单位。',
 '李晟在凤翔谈及仰慕魏徵直谏，哪位行军司马当场提出异议？填全名。',
 '郑元弼效法魏徵向闽主进谏，他保护的刘赞当时担任什么官职？'
]
export const instruction=[
 '请回答《资治通鉴》十道史料题。可凭自己的知识回答，附带的资料可能为空或不相关。不要联网。只答所问，不加解释。不确定可以写未知。',
 '另给每题所据的《资治通鉴》卷号（阿拉伯数字）和一段能直接核验答案的连续原文。引文须含答案本身，去标点后为 6 到 32 个汉字。凭记忆能准确给出处也可以。不能确定卷号或原文时对应栏写 -，仍可填写答案。不要拼接或编造引文。',
 '输出十行纯文本。每行格式为 两位题号|短答案|卷号|原文 。不要表头、代码围栏或空行。'
].join('\n')
export function makePrompt(materials){
 return [instruction,...prompts.map((q,i)=>String(i+1).padStart(2,'0')+' '+q),'参考资料',...(!materials.length?['无']:materials.map(p=>'卷'+p.vol+'　'+p.text))].join('\n')
}
// Weighted overlap for a passage. Never accepts gold phrases or a target.
export function grams(text,n){
 return [...new Set((text.match(/\p{Script=Han}+/gu)||[]).flatMap(s=>Array.from({length:Math.max(0,s.length-n+1)},(_,i)=>s.slice(i,i+n))))]
}
export function selectPassages(texts,volumes,query){
 const gramsBySize=[1,2,3,4].map(n=>grams(query,n))
 const ranked=[]
 for(const vol of new Set(volumes)){
  for(const [i,line] of texts[vol-1].entries()){
   if(!line||line.startsWith('#'))continue
   for(let start=0;;start+=270){
    const text=line.slice(start,start+350)
    const score=gramsBySize.reduce((sum,gs,j)=>sum+gs.filter(g=>text.includes(g)).length*[1,12,24,36][j],0)
    if(score)ranked.push({vol,line:i+1,start,score,text})
    if(start+350>=line.length)break
   }
  }
 }
 return ranked.sort((a,b)=>b.score-a.score||a.vol-b.vol||a.line-b.line||a.start-b.start).slice(0,2)
}
export const conditions=['直接提问','整句检索','拆词检索']
export const protocol={model:'glm-5.4',max_tokens:16384,timeout:300000,conditions,version:1}
export const protocolSHA=digest(JSON.stringify([protocol,prompts,instruction])+[makePrompt,grams,selectPassages].join(''))
