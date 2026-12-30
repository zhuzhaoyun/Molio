import {find,read} from './vault.mjs'
import {digest} from '../grounding.mjs'
const [, ,term,path]=process.argv
const hits=await find(term)
console.log(JSON.stringify({hits,sha:digest(await read(path))}))
