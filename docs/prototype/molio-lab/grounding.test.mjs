import {test} from 'node:test'
import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import {prompts,makePrompt,grams,selectPassages,digest} from './grounding.mjs'
import {gradeRun} from './grounding-grade.mjs'
import {groundingResult} from './grounding-result.mjs'
const ctx=JSON.parse(readFileSync(new URL('grounding-context.json',import.meta.url)))
test('both retrieval arms read from the same verified corpus and use the same passage budget',()=>{
 assert.equal(ctx.rows.length,10)
 assert.equal(ctx.blob,'83b2bff92cd08406eb1b41455ce908bc03752061')
 for(const [i,row] of ctx.rows.entries()){
  assert.equal(row.query,prompts[i].split('？')[0])
  assert.deepEqual(row.passages.map(a=>a.length),[0,2,2])
  assert.equal(row.whole.length,5)
  assert.ok(row.passages[1].every(p=>row.whole.includes(p.vol)))
  assert.ok(row.terms.every(t=>grams(row.query,2).includes(t)))
  assert.ok(row.expanded>=row.whole.length)
 }
 for(const [i,packet] of ctx.packets.entries()){
  const prompt=makePrompt(packet.materials)
  assert.equal(digest(prompt),packet.sha)
  assert.equal(prompt.length,packet.length)
  assert.equal(prompt.split('参考资料\n')[0],makePrompt([]).split('参考资料\n')[0])
  if(!i)assert.equal(packet.materials.length,0)
 }
})
test('passage ranking does not cross punctuation or access non-candidate volumes',()=>{
 assert.deepEqual(grams('魏徵，出谏魏徵',2),['魏徵','出谏','谏魏'])
 const texts=[['# 太子','太子生病','皇太子','魏徵'],['皇太子魏徵']]
 assert.deepEqual(selectPassages(texts,[1,1],'皇太子魏徵').map(r=>r.text),['皇太子','太子生病'])
})
test('answer-only, citation-only and strict passes are counted independently, even from memory',()=>{
 const ref={vol:192,answer:'温彦博',text:'上使御史大夫温彦博按之，无状。'}
 const score=raw=>gradeRun(raw,[ref],{materials:[]})[0]
 const ok=score('01|温彦博|192|大夫温彦博按之无状')
 assert.ok(ok.pass&&!ok.found)
 assert.ok(score('01|温彦博|-|-').correct)
 assert.ok(!score('01|温彦博|-|-').pass)
 assert.ok(!score('01|温彦博|192|温彦博').pass)
 assert.ok(!score('01|温彦博|192|上使温彦博按之').pass)
 assert.ok(!score('01|温彦博|193|御史大夫温彦博').pass)
 assert.ok(score('01|未知|192|御史大夫温彦博').cited)
 assert.ok(!score('01|未知|192|御史大夫温彦博').pass)
 assert.ok(!score('01|温彦博|192|御史大夫温彦博\n01|未知|-|-').format)
})
test('matched request hashes and cross-question evidence stay visible',()=>{
 const {batches}=groundingResult()
 assert.deepEqual(batches.map(b=>b.totals.direct),[0,2,6])
 assert.deepEqual(batches.map(b=>b.totals.found),[0,2,7])
 assert.deepEqual(batches[2].rows[7].via,[2])
 assert.equal(batches[2].rows[7].direct,false)
})
test('supplemental results use the same three papers without mixing or dropping the original calls',()=>{
 const {batches,first}=groundingResult()
 assert.equal(first.length,3)
 assert.equal(first[0].status,'输出截断')
 assert.equal(first[1].status,'输出截断')
 for(const [i,b] of batches.entries()){
  assert.equal(b.prompt,first[i].prompt)
  assert.equal(b.run.max_tokens,2048)
  assert.equal(b.run.thinking.type,'disabled')
  assert.equal(b.complete,true)
  assert.equal(first[i].run.max_tokens,16384)
 }
 assert.deepEqual(batches.map(b=>b.totals.correct),[7,8,10])
 assert.deepEqual(batches.map(b=>b.totals.pass),[3,4,7])
 const changed=(src,dst)=>batches[src].rows.flatMap((r,i)=>!r.pass&&batches[dst].rows[i].pass?[i+1]:[])
 assert.deepEqual(changed(0,2),[1,6,7,8,9,10])
 assert.deepEqual(changed(2,0),[4,5])
 assert.deepEqual(batches[2].rows.map(r=>r.pass),batches[2].rows.map(r=>r.found))
})
