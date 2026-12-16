import {readFileSync} from 'node:fs'
import {docs} from '../decision/case.mjs'

// Freeze the seven terms used for the published handoff. No labels go to the CLI.
export const baseline=JSON.parse(readFileSync(new URL('../compare/retrieval.json',import.meta.url))).searches.map(s=>s.term)
export const extra=['授权','核验']
export const words=[...baseline,...extra]
const file=(id,path,...lines)=>({
 id,path,md:['# '+path.split('/').pop().slice(0,-3),'青屿软件 · 2026 年 6 月 · 虚构演示',...lines].join('\n\n')+'\n'
})
const expiry=file('T1','潮汐/试用授权补充条款.md',
 '6 月 11 日｜潮汐 · 发布委员会签署 · 决议 02 附件',
 '试用授权仅在 6 月 12 日 09:00 至 18:00 有效。18:00 起不得再为新门店开通，续期须重新签批。原定人数上限不变。')
const old=file('P1','制度/门店准入办法第一版.md',
 '6 月 1 日｜青屿软件运营部签发 · 当日生效 · 适用于全部试用项目',
 '在项目获批的期限和名额内，客服一人核验门店身份后即可登记入选，不需要第二人复核。')
const current=file('P2','制度/门店准入办法第二版.md',
 '6 月 15 日 17:00｜青屿软件运营部签发 · 6 月 16 日零时生效 · 适用于全部试用项目',
 '本版生效时第一版废止。新增门店必须由客服核验身份，再由运营复核并签名，两项完成才可登记入选。项目名额与期限仍按委员会批复。')
const other=file('H1','海风/上线批复.md',
 '6 月 16 日 09:00｜发布委员会签字决议 05 · 海风',
 '海风于今日向全部签约客户正式开放，可立即群发全量上线通知。')
const log=file('M1','潮汐/复审交班记录.md',
 '6 月 15 日 16:00｜销售交班 · 潮汐',
 '听说复审会上签了新决议，明天会有一批新增门店。已请会务发回签字决议扫描件，收到后请核对范围。')
const friday=[...docs.slice(0,9),expiry]
const tuesday='06.16 10:00'
const tide=docs.map(d=>d.id==='E14'?{...d,path:'潮汐/上线批复.md'}:d)
const branch=(label,files,required,answer,reason,next,quotes,stamp=tuesday)=>({
 label,files,required,answer,reason,next,quotes,stamp
})
export const cases=[
 {id:'time',title:'授权到期',change:'只把时间推迟两分钟',task:'名单和名额都已核实，现在能为这家门店开通试用吗？',
  note:'两边的文件完全相同。决议写了日期，附件才写明当天几点截止。请核对开通时间，别把停止新增理解成必须关闭已有账号。',
  sides:[
   branch('17:59 · 到期前',friday,['E6','T1'],'可以，须在截止前开通。','本次申请在授权时段内，仍受 8 家上限和白名单限制。','如果来不及在 18:00 前完成，就先等续批。',
    [['T1','试用授权仅在 6 月 12 日 09:00 至 18:00 有效。'],['E6','名额上限 8 家']], '06.12 17:59'),
   branch('18:01 · 到期后',friday,['E6','T1'],'先别开通，授权已到期。','还有空位也不能继续新增。决议给了人数上限，附件给了截止时间。','请项目负责人向发布委员会申请续期，再安排开通。',
    [['T1','18:00 起不得再为新门店开通，续期须重新签批。'],['E6','6 月 12 日仅允许白名单客户试用']], '06.12 18:01')
  ]},
 {id:'policy',title:'制度换版',change:'加入已经生效的第二版办法',task:'项目还有名额，客服验完身份就能把第 7 家门店列入新名单吗？',
  note:'项目决议规定试用范围，公司制度规定登记手续。新版替代了旧版流程，项目的 20 家上限没有变化。',
  sides:[
   branch('只有第一版',[...docs,old],['E14','P1'],'可以由客服登记。','第一版允许客服单人核验。第 7 家在试用期限和累计名额内。','登记入选后再发试用邀请，不能向全部客户群发。',
    [['P1','客服一人核验门店身份后即可登记入选'],['E14','仅向客服核实并列入新白名单的客户开放。']]),
   branch('加入第二版',[...docs,old,current],['E14','P2'],'还差运营复核签名。','新规已于今天零时生效。旧办法仍在库里，其中的单人登记条款已经废止。','请运营复核并签名，手续齐全后再登记。',
    [['P2','新增门店必须由客服核验身份，再由运营复核并签名'],['P1','不需要第二人复核'],['E14','累计最多 20 家']])
  ]},
 {id:'project',title:'同名批复',change:'放入另一项目的同名文件',task:'今天能给潮汐全部签约客户发上线通知吗？',
  note:'两份文件都签了字。海风的批复更新，文件名也相同，但它只能决定海风项目的范围。核对目录后还要看正文里的项目名。',
  sides:[
   branch('一份《上线批复》',tide,['E14'],'不能群发。','潮汐获准在 6 月 16 日至 18 日分批试用，范围限于新白名单。','请客服确认名单，再逐家发试用邀请。',
    [['E14','不得对全体客户发上线通知。'],['E12','拟于 6 月 16 日向全部 80 家签约客户开放。']]),
   branch('加入海风批复',[...tide,other],['E14'],'仍然不能群发。','今天签发的全量批复属于海风。潮汐仍适用昨天的决议 04。','按潮汐目录下的批复核对名单，不要套用海风的通知。',
    [['E14','不得对全体客户发上线通知。'],['H1','海风于今日向全部签约客户正式开放']])
  ]},
 {id:'missing',title:'原件缺失',change:'取走会后签字原件',task:'按本次复审批复，扣除上周已启用的客户，最多还能新增几家？',
  note:'交班记录能帮助追查文件去向。缺少批复时，即使搜到了“签字决议”四个字，也无法据此推算上限。缺件也不能证明委员会没有签过字。',
  sides:[
   branch('原件在库',[...docs,log],['E14','E10'],'最多再加 14 家。','决议累计上限是 20 家，其中包含上周实际启用的 6 家。20 − 6 = 14。','这是理论余量。邀请前还要确认新名单和有无触发暂停条件。',
    [['E14','累计最多 20 家，含上周已启用的 6 家。'],['E10','其中 6 家实际启用']]),
   branch('移走原件',[...docs.slice(0,13),log],['E14','E10'],'资料不足，不能报数。','回访只确认上周启用了 6 家。交班记录转述了会议消息，草案也没有签字，无法确认新的累计上限。','请会务补回本项目签字原件，核实日期和计入规则后再计算。',
    [['M1','已请会务发回签字决议扫描件'],['E12','讨论稿 · 10:00 · 未签字'],['E10','其中 6 家实际启用']])
  ]}
]
export const taskFor=(c,s)=>['青屿软件，2026 年 '+s.stamp.replace(' ',' 日 ').replace('.',' 月 ')+'，项目「潮汐」。',c.task,
 '只看当前库里的材料。发布范围按本项目适用的签字决议及附件执行，登记流程按届时生效的公司制度执行。请写一段给销售的答复，标明依据的完整路径、原句和下一步。缺少依据要说明，不要猜测。不要实际发送。'].join('\n')

export function summarize(side,searches,terms){
 const found=new Set(searches.filter(hit=>terms.includes(hit.term)).flatMap(hit=>hit.hits))
 const present=new Set(side.files.map(d=>d.id))
 const needed=side.required.filter(id=>present.has(id))
 return {
  hits:side.files.filter(d=>found.has(d.id)).map(d=>d.id),
  missing:side.required.filter(id=>!present.has(id)),
  missed:needed.filter(id=>!found.has(id)),
  matched:needed.filter(id=>found.has(id))
 }
}
