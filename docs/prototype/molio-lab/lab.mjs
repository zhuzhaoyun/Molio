import {parseArgs} from 'node:util'
import {fileURLToPath} from 'node:url'
import {resolve,join} from 'node:path'
import {makePlan,replay} from './automation/protocol.mjs'
import {execute,prepare,readGroup,confirmation} from './automation/runner.mjs'
import {emit} from './automation/report.mjs'
import {stage} from './automation/stage.mjs'

const usage=`Molio Lab · Node 24
  pnpm lab bank --out 目录                 导出五领域试行卷和离线练习页
  pnpm lab replay                         从已有记录重算两套试卷，完全离线
  pnpm lab plan --models glm:glm-5.4,deepseek:deepseek-flash --out .artifacts/lab-next
    [--suite both|evidence|history|standard|local-history|enterprise|research|writing|crossdoc] [--rounds 1|2|3] [--max-tokens 16384] [--thinking default|disabled]
  pnpm lab run --out 计划目录 --confirm 计划确认码    会调用 API 并使用额度
  pnpm lab report --out 计划目录                    从检查点重新评分，离线
  pnpm lab stage --out 报告目录 --id 2026-12-15-history   仅更新仓库内的官网报告与目录`

async function main() {
  const [command,...args]=process.argv.slice(2)
  if(!command||command==='--help')return console.log(usage)
  const options=new Map([['bank',[]],['replay',[]],['plan',['models','suite','rounds','max-tokens','thinking']],['run',['confirm']],['stage',['id']],['report',[]]])
  if(!options.has(command))throw Error(usage)
  const {values:v}=parseArgs({args,options:Object.fromEntries(['out',...options.get(command)].map(k=>[k,{type:'string'}]))})
  if(command!=='replay'&&!v.out)throw Error('请指定 --out 目录')
  const dir=resolve(v.out||'.artifacts/molio-lab/replay')
  if(command==='bank'){
    const {exportBank}=await import('../../molio-bench/export.mjs')
    return exportBank(dir)
  }
  if(command==='plan'){
    const plan=makePlan({models:v.models?.split(','),suite:v.suite,rounds:Number(v.rounds??1),
      maxTokens:Number(v['max-tokens']??16384),thinking:v.thinking})
    prepare(dir,plan)
    console.log('仅生成计划，尚未发出任何请求。',join(dir,'plan.json'))
    console.table(plan.jobs.map(({round,target,id})=>({round,target,id})))
    console.log('最多调用',plan.jobs.length,'次，每次输出上限',plan.maxTokens,'token，总输出上限',plan.jobs.length*plan.maxTokens,'token。输入另计。')
    console.log('思考设置',plan.thinking,'· 调用确认码',confirmation(plan))
    return
  }
  if(command==='stage'){
    const dest=fileURLToPath(new URL('../../../apps/landing-page/lab/reports/',import.meta.url))
    console.log('本地官网报告已生成，未发布。',stage(dir,v.id,dest))
    return
  }
  const groups=command==='replay'?replay():[command==='report'?readGroup(dir):await execute(dir,v.confirm,{
    notify:(n,j,state)=>console.log(n,j.target,j.id,state)
  })]
  const analysis=emit(dir,groups)
  const runs=analysis.flatMap(g=>g.runs)
  console.table(runs.map(({round,target,name,status,totals})=>({round,target,name,status,correct:totals?.correct??'—',cited:totals?.cited??'—',pass:totals?.pass??'—'})))
  console.log('完整交卷',runs.filter(r=>r.totals).length,'/',runs.length,'· 报告',join(dir,'report.html'))
  if(command!=='replay'&&runs.some(r=>!r.totals))process.exitCode=2
}
main().catch(error=>{
  console.error(error.code==='EEXIST'?'已有计划或运行记录，请另选输出目录。':error.message)
  process.exitCode=1
})
