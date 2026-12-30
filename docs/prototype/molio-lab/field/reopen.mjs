import {find,read} from './vault.mjs'
import {files,lookups} from './story.mjs'
import {digest} from '../grounding.mjs'
import assert from 'node:assert/strict'
const i=Number(process.argv[2])
const hits=await find(lookups[i])
const hit=hits.find(path=>path==='研究/'+files[i])
assert.ok(hit)
const body=await read(hit)
console.log(JSON.stringify({hits,body,sha:digest(body)}))
