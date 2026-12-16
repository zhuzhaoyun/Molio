export const source='https://github.com/JY0284/zizhitongjian'
export const title='唐太宗为什么推倒魏徵的碑，又下令重立？'
export const lead='魏徵去世时，太宗写下碑文。同一年，他又让人把碑推倒。两年后，他从辽东归来，下令复碑。要读懂这三次决定，得先分开两件事。太宗信不信魏徵推荐的人？他还需不需要魏徵当面说一个“不”字？'
export const answer='推碑前，魏徵过去的荐举引起太宗猜疑，又有人说他把谏辞给起居郎看。复碑前，太宗后悔亲征，想起魏徵或许能拦住自己。《通鉴》把复碑写在这声感叹之后，却没有在此处记载对旧日猜疑的重新裁断。'
export const follow='太宗身边，真的没人劝过他吗？'
export const reply='有。褚遂良上疏劝他别亲自远行，太宗没有听。郑元也当面说过路途和粮运的困难。把这两段放回去，问题就变了。太宗怀念的，或许是一个能让他改变决定的人。'
export const insight='同样是劝阻，方向却反了。644 年，太宗追悔先前听了魏徵的话，放弃追击薛延陀。645 年，他又遗憾魏徵没能劝住辽东之行。两次说的是不同的事。把它们放在一起，才能看出他对同一个人、同一种直言的评价，怎样随着决定的结果而改变。'
export const bound='“若在”只是一句事后设想。我们知道有人劝过，也知道太宗没听，却无法证明魏徵在世一定能改变决定。'
export const cards=[
 {id:'trust',year:642,vol:196,line:89,label:'用魏徵安定人心',quote:'方今群臣，忠直无逾魏徵，我遣傅太子，用绝天下之疑。',note:'太子李承乾失德，魏王李泰受宠。太宗任命魏徵为太子太师，公开说明想借他的声望消除疑虑。',limit:'这是任命的公开理由，不能由此断定储位争议就此平息。'},
 {id:'raise',year:643,vol:196,line:131,label:'亲撰碑文',quote:'上自制碑文，并为书石。',note:'太宗曾指着衡山公主，想把她嫁给魏徵之子叔玉。魏徵死后，他亲撰碑文，写下碑字，又向侍臣感叹自己失去了一面镜子。',limit:'原文说的是议婚，尚不能称为已经成婚。'},
 {id:'fall',year:643,vol:197,line:61,label:'疑心与推碑',quote:'及正伦以罪黜，君集谋反诛，上始疑徵阿党。又有言徵自录前后谏辞以示起居郎褚遂良者，上愈不悦，乃罢叔玉尚玉，而踣所撰碑。',note:'魏徵举荐过杜正伦和侯君集。杜遭贬，侯被诛，太宗开始怀疑魏徵偏袒同党。又有人称魏徵曾把谏辞给褚遂良看。接着，书中写到罢婚与推碑。',limit:'“疑”没有坐实结党，“又有言”也没有指明谁告发。把褚遂良写成告发人，会读反他的角色。',variant:'底本作“尚玉”，维基文库点校本作“尚主”。据卷 196 的议婚记载理解为取消婚约。保留底本文字。'},
 {id:'regret',year:644,vol:197,line:89,label:'听劝之后也后悔',quote:'魏徵谏而止，使至今为患。用陛下之策，北鄙安矣。”上曰：“然。此诚征之失；朕寻悔之而不欲言，恐塞良谋故也。”',note:'讨论高丽时，朝臣提起太宗从前听魏徵之谏，没有继续追击薛延陀。太宗认同那次进谏有失，说自己后来后悔，却怕堵住进言之路而没有说。',limit:'644 年是这段对话的编年位置。被追述的是另一件往事，不能把它当成 643 年推碑的直接原因。',variant:'此处本地底本记作“李世”，点校本作“李世勣”。本段只取双方讨论的内容。'},
 {id:'warn',year:644,vol:197,line:91,label:'褚遂良明确劝过',quote:'以天下之君，轻行远举，皆愚臣之所甚忧也。”上不听。',note:'褚遂良担忧新太子年幼，主张太宗不要亲自远行。太宗没有采纳。他在上一年出现在谏辞传言里，这次则是直接上疏的人。',limit:'他劝阻的是亲征，不能据此说他反对一切出征安排。',variant:'下文底本作“时君臣多谏”，点校本作“時群臣多諫”。本段以实名上疏和“上不听”为据。'},
 {id:'advice',year:644,vol:197,line:133,label:'被问及时的另一种提醒',quote:'辽东道远，粮运艰阻；东夷善守城，攻之不可猝下。',note:'太宗召见有相关经历的郑元，郑元在答问中提出困难。太宗回应说今日与隋朝不同。',limit:'这是应询提出的警告，不能直接算作请求取消行程的奏疏。'},
 {id:'return',year:645,vol:198,line:53,label:'悔恨与复碑',quote:'上以不能成功，深悔之，叹曰：“魏徵若在，不使我有是行也！”命驰驿祀征以少牢，复立所制碑，召其妻子诣行在，劳赐之。',note:'太宗对辽东之行的结果不满意。他感叹魏徵若在会阻止此行，随后下令致祭、复碑，并慰问魏徵家人。',limit:'本条没有交代恢复婚约或重审旧案。复碑不能单独证明此前所有疑虑都已消除。'}
].map(c=>({...c,url:'https://zh.wikisource.org/wiki/資治通鑑/卷'+c.vol}))
export const first=['trust','raise','fall','return']
export const later=['warn','advice','regret']
export const keys=['唐太宗为什么推倒魏徵的碑','魏征','魏徵','自制碑文','踣所撰碑','魏徵若在','复立所制碑','谏征高丽','褚遂良上疏','辽东道远','魏徵谏而止']
export const lookups=['推碑与复碑','两次后悔']
export const files=['推碑与复碑.md','两次后悔.md']
export const citation=c=>'卷 '+c.vol+' · '+c.year+' 年条 · 实验库第 '+c.line+' 行'
const name=c=>c.year+'年-'+c.label
function section(c){
 return ['## '+c.year+'　'+c.label,c.note,'> '+c.quote,'['+citation(c)+']('+c.url+')　·　[['+name(c)+']]','解读边界　'+c.limit,c.variant||''].filter(Boolean).join('\n\n')
}
const footer=blob=>['## 复核方式','[底本]('+source+') 的 data.json 古文栏按卷生成 Markdown，行号对应本次实验库。外链供异文对读。Git blob 为 '+blob+'。','Molio CLI 离线模块完成字面搜索、读写与再检索。Codex 选词、选段、解读和写作，未逐字通读全书。摘录不代表其他版本。'].join('\n\n')
export function notes(selected,blob){
 const get=ids=>ids.map(id=>selected.find(c=>c.id===id))
 const out={}
 for(const c of selected){
  out[name(c)+'.md']=['# '+c.label,citation(c),'## 底本段落','> '+c.text,'## 解读',c.note,c.limit,c.variant,'[对读同卷]('+c.url+')','[['+(first.includes(c.id)?'推碑与复碑':'两次后悔')+']]'].filter(Boolean).join('\n\n')+'\n'
 }
 out[files[0]]=['# '+title,lead,answer,...get(first).map(section),footer(blob)].join('\n\n')+'\n'
 out[files[1]]=['# '+follow,'接着读 [[推碑与复碑]] 时，有一句值得再问。太宗说“魏徵若在”，当时还在的人说了什么？',reply,...get(later).map(section),'## 把两次后悔放在一起',insight,'对读 [[645年-悔恨与复碑]]。'+bound,footer(blob)].join('\n\n')+'\n'
 return out
}

export function standalone(md){
 return files.map(name=>md[name].replace(/　·　\[\[[^\]]+\]\]/g,'').replace(/\[\[([^\]]+)\]\]/g,'《$1》')).join('\n---\n\n')
}
