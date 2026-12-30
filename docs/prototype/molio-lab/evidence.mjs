import {events} from './chronicle.mjs'
import {createHash} from 'node:crypto'

const order=[6,1,8,4,0,9,3,5,7,2]
const pad=n=>String(n).padStart(2,'0')
export const sources=order.map((idx,i)=>({id:'S'+pad(i+1),idx,year:events[idx].year,quote:events[idx].quote}))
export const questions=[
 ['根据记载太宗起疑的那条摘句，魏徵确实结了党。','C',[5],'证据边界','“疑”记录太宗起疑，摘句没有给出调查结论。'],
 ['在提到谏辞的那条记载中，褚遂良就是向皇帝告发的人。','C',[5],'证据边界','“以示”说的是给谁看。“又有言”没有写出传话人的名字。'],
 ['“若在”那段把魏徵拦下这趟行程写成了已经发生的事实。','B',[6],'语义辨析','“若在”引出事后的设想，叙述的行动是致祭、复碑。'],
 ['按编年位置，皇帝亲自撰写碑文和复立所制碑的记载相隔两年。','A',[4,6],'跨条核对','撰碑见于 643 年条，复碑见于 645 年条。两条缺一不可。'],
 ['记载派魏徵辅导太子的条目，排在开始怀疑他结党的条目之后。','B',[3,5],'跨条核对','傅太子在 642 年条，起疑在 643 年条，题中顺序相反。'],
 ['把魏徵直言归功于君主明察的那句话，也明确交代了皇后给魏徵奖赏的具体数额。','B',[2],'语义辨析','题目问该句有没有写出数额。该句只解释了魏徵为什么敢直言。'],
 ['按编年位置，提到文德皇后奖赏的条目，比把魏徵的直言归于君主明察的条目晚 87 年。','A',[7,2],'跨条核对','719 减 632 为 87。条目的间距不能当成两件事的实际间距。'],
 ['写“余窃慕之”的人一定是在该条所标的公历年份说出这句话的。','C',[8],'证据边界','编年标签只能定位条目，摘句没有给出准确的发言日期。'],
 ['说话人把对方比作唐太宗，并以此解释自己为何敢效法魏徵。','A',[9],'语义辨析','“以陛下为唐太宗”和“故敢效魏徵”连在同一句中。'],
 ['论君臣关系的摘句主张彼此尽诚，论听取意见的摘句则把偏信与昏暗相联。','A',[0,1],'跨条核对','“相与尽诚”和“偏信则暗”分别支持前后两个判断。']
].map(([text,answer,indices,skill,why],i)=>({id:pad(i+1),text,answer,refs:indices.map(j=>sources.find(s=>s.idx===j).id).sort(),skill,why}))

export const prompt=[
 '《资治通鉴》摘句核证 01。仅依所给摘句判断，不用外部史实。年份是编年条目位置，可能包含追述。各条中的“上”均指唐太宗。',
 'A 表示摘句支持，B 表示摘句与陈述矛盾，C 表示摘句不足以确定。若题目问句子本身是否写出某信息，请就所给文字判断。每题引用与判断直接相关的最少摘句编号，选 C 也要引用显示证据局限的相关摘句。若判断涉及两条，须引全两条。',
 '只输出十行纯文本。每行依次为两位题号、一个大写选项、一个或多个摘句编号，空格分隔。不要写解释或代码围栏。格式示意为 00 A S00 S11。',
 '摘句',...sources.map(s=>s.id+'　'+s.year+' 年条　'+s.quote),
 '待判断的陈述',...questions.map(q=>q.id+'　'+q.text)
].join('\n')
export const fingerprint=text=>createHash('sha256').update(text).digest('hex')
export const paperSHA=fingerprint(prompt)
export const rubricSHA=fingerprint(JSON.stringify(questions)+scoreSheet.toString())
export function scoreSheet(raw,key){
 const rows=raw.trim().split(/\r?\n/).map(line=>line.trim().split(/\s+/))
 const extra=rows.some(([id])=>!key.some(q=>q.id===id))
 return key.map(q=>{
  const matches=rows.filter(([id])=>id===q.id)
  const [,choice,...refs]=matches[0]||[]
  const valid=!extra&&matches.length===1&&/^[ABC]$/.test(choice)&&refs.length>0&&refs.every(s=>/^S(0[1-9]|10)$/.test(s))&&new Set(refs).size===refs.length
  const answer=valid&&choice===q.answer
  const cited=valid&&refs.sort().join(' ')===q.refs.join(' ')
  const reason=extra?'卷外内容':!matches.length?'缺题':matches.length>1?'重复题号':!valid?'格式错误':!answer&&!cited?'判断与引文均错':!answer?'判断有误':!cited?'引文不符':'通过'
  return {valid,answer,cited,pass:answer&&cited,reason}
 })
}
