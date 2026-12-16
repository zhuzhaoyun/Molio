// The sample vault contains only source documents. Keep authored examples,
// evaluation keys and generated notes outside the input corpus.
import {createRequire} from 'node:module'
const {zipSync,strToU8}=createRequire(new URL('../../../apps/web/package.json',import.meta.url))('fflate')

const examples={
 E:{
  vault:'青屿软件',output:'潮汐项目发布简报',question:'周五能全量上线吗？',
  request:'请核对「潮汐」项目 6 月 12 日的上线范围。以发布委员会最新签字决议为准，说明功能验收、销售意见和其他项目的决议是否会改变结论。',
  template:'请对照库里的会议纪要、审批文件和群聊记录，核实【项目】在【日期】获批的范围。按时间列出决定的变化，区分建议和正式批准，给出一段可以发给团队的简报。',
  files:['决议 01','签约客户台账','预算批复','支出台账','功能验收日报','决议 02','销售群消息','海风项目决议'],
  initial:['E1','E2','E3','E4'], periods:['截至 6 月 8 日','截至 6 月 11 日'],
  action:'加入后续 4 份文件', compare:0,
  preview:[['按目前批复，可以全量上线。','发布委员会在 6 月 1 日签字批准了 6 月 12 日全量上线。当前资料只到 6 月 8 日。',['E1']]],
  result:[
   ['不能全量上线。','6 月 10 日，发布委员会撤销了原批复。周五仅允许白名单客户试用，上限 8 家。',['E6','E1']],
   ['测试通过不等于发布获批。','验收人员和销售提出过上线建议，但都无权变更决议。6 月 11 日的全量批准属于「海风」项目。',['E5','E7','E8']]
  ],
  hint:'核对 6 月 10 日的决议，再向团队同步最新范围。'
 },
 H:{
  vault:'临川镇志',output:'东桥建成年代考证',question:'东桥究竟在哪一年建成？',
  request:'请为展馆写一段东桥年代说明，分清计划竣工、实际竣工和开放通行的年份，说明地方志的说法能否独立验证。',
  template:'请对照库中关于【事件】的不同记录，区分计划、实际发生与后人转述。找出互相抄引的来源，说明哪份直接证据最可靠，并写一段可供发表的说明。',
  files:['东桥工程议案','开工簿','汛期公函','东桥验收原件','通行账','临川小志初版','小志勘误','西桥验收单'],
  initial:['H1','H6'],periods:['议案与小志','加入原始档案后'],
  action:'补入 6 份档案',compare:7,
  preview:[['暂时无法确认竣工年份。','小志写的是 1900 年，却注明它抄自工程议案。两份资料指向同一个计划，没有独立的竣工证明。',['H6','H1']]],
  result:[
   ['东桥于 1901 年建成。','验收原件记载当年九月竣工。次年正月才对公众开放。',['H4','H5']],
   ['1900 年是计划年份。','汛期公函说明工程停工。初版小志沿用了议案的计划年份，1952 年的勘误才把它改为 1901 年。',['H3','H6','H7']]
  ],
  hint:'点开验收原件，核实展板上该写哪一年。'
 },
 R:{
  vault:'阅读研究',output:'七日回忆研究摘要',question:'练习能让正确率提高 18 个百分点吗？',
  request:'请为读书会核对甲研究七日回忆正确率的组间差。优先采用勘误，注明计算过程、其他研究是否可以直接比较，以及随访期限。',
  template:'请核查【研究主张】在原论文、勘误与综述中的表述差异。按最新数据重新计算关键指标，区分研究设计和随访时间，写一份简短摘要，并指出现有证据不支持哪些推断。',
  files:['甲预印本','甲勘误','乙正式论文','丙正式论文','丁综述','甲补充材料'],
  initial:['R1','R5'],periods:['预印本与综述','加入勘误后'],
  action:'加入勘误等 4 份资料',compare:3,
  preview:[['按预印本，两组相差 18 个百分点。','练习组 78%，对照组 60%。综述沿用同一批数据，没有独立重复验证。',['R1','R5']]],
  result:[
   ['修正后相差 8 个百分点。','甲研究把练习组正确率从 78% 更正为 68%，对照组仍为 60%。综述引用了旧数字。',['R2','R1','R5']],
   ['不能据此断言长期有效。','甲最长只跟踪七日。乙由参与者自选组别，丙只测当日阅读速度，不能用来验证同一个长期效果。',['R6','R3','R4']]
  ],
  hint:'打开勘误，对照练习组和对照组的数值。'
 }
}
export function sampleVaults(papers){
 for(const [id,item] of Object.entries(examples)){
  const files={}
  item.files.forEach((name,index)=>{
   const ref=id+(index+1)
   files[item.vault+'/'+ref+'-'+name+'.md']=strToU8('# '+name+'\n\n'+papers[id].docs[ref]+'\n')
  })
  item.zip=Buffer.from(zipSync(files,{mtime:new Date(2026,11,15)})).toString('base64')
 }
 return examples
}
