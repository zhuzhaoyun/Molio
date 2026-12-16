import {resolve} from 'node:path'
import {pathToFileURL} from 'node:url'
import assert from 'node:assert/strict'
import {plan,prompt,confirm} from './protocol.mjs'
import {packetRunner} from '../automation/packets.mjs'

export const {prepare,run}=packetRunner(plan,{all:prompt('all'),selected:prompt('selected')})
if(process.argv[1]&&pathToFileURL(resolve(process.argv[1])).href===import.meta.url){
 const [command,dir,token]=process.argv.slice(2)
 assert.ok(dir)
 if(command==='prepare'){
  prepare(dir)
  console.log(plan.jobs.map(j=>[j.target,j.arm,j.files,j.characters]),confirm)
 }else if(command==='run')await run(dir,token,process.env)
 else throw Error('使用 prepare 或 run')
}
