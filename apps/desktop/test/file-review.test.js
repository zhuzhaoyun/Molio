import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  rename,
  realpath,
  mkdtemp,
  writeFile,
  readFile,
  mkdir,
  readdir,
  rm,
  symlink,
  link,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { FileReview } from '../src/file-review.js';

async function setup(t, options) {
  const dir = await mkdtemp(path.join(tmpdir(), 'molio-review-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const root = path.join(await realpath(dir), 'vault');
  await mkdir(root);
  const storage = path.join(dir, 'history');
  const broker = new FileReview(storage, options);
  const context = { root, vaultId: 'v', runId: 'r', owner: 1, messageId: 'm' };
  const preview = (ops) => broker.preview(context, ops);
  const file = (name) => path.join(root, name);
  return { file, root, broker, preview, context, storage };
}

test('OCR cleanup: deny, approve just the 500 files, then restore after restart', async (t) => {
  const { file, broker, preview, context, storage } = await setup(t);
  await mkdir(file('merged'));
  for (let i = 0; i < 72; i++) await writeFile(file('source' + i + '.md'), String(i));
  for (let i = 0; i < 500; i++) await writeFile(file('merged/' + i + '.md'), String(i));
  await writeFile(file('manifest.json'), '{}');
  async function verifyFixture() {
    assert.equal((await readdir(context.root)).length, 74);
    assert.equal((await readdir(file('merged'))).length, 500);
    assert.equal(await readFile(file('manifest.json'), 'utf8'), '{}');
    for (let i = 0; i < 72; i++) assert.equal(await readFile(file('source' + i + '.md'), 'utf8'), String(i));
    for (let i = 0; i < 500; i++)
      assert.equal(await readFile(file('merged/' + i + '.md'), 'utf8'), String(i));
  }
  const ops = [
    { op: 'remove', path: 'merged' },
    { op: 'remove', path: 'manifest.json' },
  ];
  const p = await preview(ops);
  assert.equal(p.groups[0].files.length, 500);
  await broker.decide(context, p.id, [], async () => assert.fail());
  await verifyFixture();
  const q = await preview(ops);
  const b = await broker.decide(context, q.id, [0], async () => true);
  assert.equal(b.count, 500);
  assert.equal((await readdir(context.root)).length, 73);
  assert.equal(await readFile(file('manifest.json'), 'utf8'), '{}');
  await assert.rejects(readFile(file('merged/0.md')), /ENOENT/);
  await assert.rejects(broker.decide(context, q.id, [0], async () => true));
  const fresh = new FileReview(storage);
  await fresh.restore(context, b.id, async () => true);
  await verifyFixture();
  await assert.rejects(fresh.restore(context, b.id, async () => true));
});

test('no path escapes, control files, hard links, aliases or overlapping actions', async (t) => {
  const { file, preview } = await setup(t);
  await mkdir(file('nested'));
  await writeFile(file('a.md'), 'abc');
  await link(file('a.md'), file('b.md'));
  await symlink(file('nested'), file('alias'), 'junction');
  for (const name of [
    '../other',
    'C:/x',
    '\\\\share',
    'x:ads',
    './',
    'CON',
    'folder.',
    'a.md',
    '.git',
    'alias',
    'nested/..',
    '.claude',
    'external',
    'evil\u202e.txt',
  ]) {
    await assert.rejects(preview([{ op: 'remove', path: name }]), name);
  }
  await assert.rejects(preview([{ op: 'write', path: 'test.exe', content: 'test' }]));
  await assert.rejects(
    preview([
      { op: 'remove', path: 'nested' },
      { op: 'write', path: 'nested/test.md', content: 'x' },
    ]),
  );
});

test('approval scope expires and directory mutation while awaiting confirmation blocks the batch', async (t) => {
  let now = 1;
  const { file, preview, broker, context } = await setup(t, { now: () => now });
  await mkdir(file('docs'));
  await writeFile(file('docs/a.md'), 'user');
  const p = await preview([{ op: 'remove', path: 'docs' }]);
  await assert.rejects(broker.decide({ ...context, owner: 2 }, p.id, [0], async () => true));
  await assert.rejects(
    broker.decide(context, p.id, [0], async () => {
      await writeFile(file('docs/new.md'), 'not approved');
      return true;
    }),
  );
  const q = await preview([{ op: 'remove', path: 'docs' }]);
  now += 16 * 60 * 1000;
  await assert.rejects(broker.decide(context, q.id, [0], async () => true));
  assert.equal(await readFile(file('docs/a.md'), 'utf8'), 'user');
});

test('backup capacity failure preserves old version, restore refuses a later edit', async (t) => {
  const { file, preview, broker, context, storage } = await setup(t, { quota: 1 });
  await writeFile(file('a.md'), 'user');
  const ops = [{ op: 'write', path: 'a.md', content: 'new' }];
  const p = await preview(ops);
  await assert.rejects(broker.decide(context, p.id, [0], async () => true));
  assert.equal(await readFile(file('a.md'), 'utf8'), 'user');
  const fresh = new FileReview(storage);
  const q = await fresh.preview(context, ops);
  const b = await fresh.decide(context, q.id, [0], async () => true);
  assert.equal(await readFile(file('a.md'), 'utf8'), 'new');
  await writeFile(file('a.md'), 'later');
  await assert.rejects(fresh.restore(context, b.id, async () => true));
  assert.equal(await readFile(file('a.md'), 'utf8'), 'later');
});

test('rejects overlapping commits, concurrent edit before restore and replay', async (t) => {
  const { file, preview, broker, context } = await setup(t);
  await writeFile(file('source.md'), 'a');
  const p = await preview([
    { op: 'move', path: 'source.md', to: 'moved.md' },
    { op: 'write', path: 'new.md', content: 'draft' },
  ]);
  const b = await broker.decide(context, p.id, [0, 1], async () => {
    await assert.rejects(broker.decide(context, p.id, [0], async () => true));
    return true;
  });
  assert.equal(await readFile(file('new.md'), 'utf8'), 'draft');
  assert.equal(await readFile(file('moved.md'), 'utf8'), 'a');
  await writeFile(file('source.md'), 'later');
  await assert.rejects(broker.restore(context, b.id, async () => true));
  assert.equal(await readFile(file('new.md'), 'utf8'), 'draft');
  assert.equal(await readFile(file('source.md'), 'utf8'), 'later');
});

test('a replaced parent cannot receive restored files, even if a path still exists', async (t) => {
  const { file, preview, broker, context } = await setup(t);
  await mkdir(file('dir'));
  await writeFile(file('dir/a.md'), 'abc');
  const p = await preview([{ op: 'remove', path: 'dir/a.md' }]);
  const b = await broker.decide(context, p.id, [0], async () => true);
  await rename(file('dir'), file('old-dir'));
  await mkdir(file('dir'));
  await assert.rejects(broker.restore(context, b.id, async () => true));
});

test('a reused persisted message cannot authorize the same proposal twice', async (t) => {
  const { file, preview, broker, context } = await setup(t);
  const ops = [{ op: 'write', path: 'new.md', content: 'generated' }];
  const p = await preview(ops);
  await broker.decide(context, p.id, [0], async () => true);
  const q = await preview(ops);
  await assert.rejects(broker.decide(context, q.id, [0], async () => true));
  assert.equal(await readFile(file('new.md'), 'utf8'), 'generated');
});

test('expires recovery after 30 days and leaves the original untouched on refusal', async (t) => {
  let now = 0;
  const { file, preview, broker, context } = await setup(t, { now: () => now });
  await writeFile(file('a.md'), 'user');
  const ops = [{ op: 'remove', path: 'a.md' }];
  const p = await preview(ops);
  assert.equal(await broker.decide(context, p.id, [0], async () => false), null);
  assert.equal(await readFile(file('a.md'), 'utf8'), 'user');
  const q = await preview(ops);
  const b = await broker.decide(context, q.id, [0], async () => true);
  now += 31 * 86400000;
  await assert.rejects(broker.restore(context, b.id, async () => true));
});

test('a new file with identical bytes is still a different file on undo', async (t) => {
  const { file, broker, preview, context } = await setup(t);
  const p = await preview([{ op: 'write', path: 'new.md', content: 'same' }]);
  const b = await broker.decide(context, p.id, [0], async () => true);
  await rename(file('new.md'), file('kept.md'));
  await writeFile(file('new.md'), 'same');
  await assert.rejects(broker.restore(context, b.id, async () => true));
  assert.equal(await readFile(file('new.md'), 'utf8'), 'same');
});

test('after a crash, quarantine the batch and keep the archive until reviewed', async (t) => {
  const { file, broker, preview, context, storage } = await setup(t);
  await writeFile(file('one.md'), 'original');
  const p = await preview([{ op: 'remove', path: 'one.md' }]);
  const b = await broker.decide(context, p.id, [0], async () => true);
  const journal = path.join(storage, b.id, 'batch.json');
  const batch = JSON.parse(await readFile(journal, 'utf8'));
  await writeFile(journal, JSON.stringify({ ...batch, state: 'applying' }));
  const fresh = new FileReview(storage, { now: () => Date.now() + 100 * 86400000 });
  assert.equal((await fresh.history())[0].state, 'needs_review');
  const q = await fresh.preview(context, [{ op: 'write', path: 'other.md', content: 'blocked' }]);
  await assert.rejects(
    fresh.decide(context, q.id, [0], async () => true),
    /未完成/,
  );
  assert.equal(await readFile(path.join(storage, b.id, batch.steps[0].backup), 'utf8'), 'original');
  await assert.rejects(readFile(file('other.md')), /ENOENT/);
});

test('corrupt backup prevents a partial restore', async (t) => {
  const { file, broker, preview, context, storage } = await setup(t);
  await writeFile(file('one.md'), 'original');
  const p = await preview([
    { op: 'remove', path: 'one.md' },
    { op: 'write', path: 'two.md', content: 'second' },
  ]);
  const b = await broker.decide(context, p.id, [0, 1], async () => true);
  const dir = path.join(storage, b.id);
  const batch = JSON.parse(await readFile(path.join(dir, 'batch.json'), 'utf8'));
  await writeFile(path.join(dir, batch.steps[0].backup), 'bad');
  await assert.rejects(
    broker.restore(context, b.id, async () => true),
    /校验/,
  );
  assert.equal(await readFile(file('two.md'), 'utf8'), 'second');
});

test('blocking drafts midway rolls back completed steps and leaves the next file untouched', async (t) => {
  const { file, preview, broker, context, storage } = await setup(t);
  await writeFile(file('first.md'), 'old');
  await writeFile(file('second.md'), 'still here');
  const p = await preview([
    { op: 'write', path: 'first.md', content: 'new' },
    { op: 'remove', path: 'second.md' },
  ]);
  const { existsSync } = await import('node:fs');
  const journal = path.join(storage, p.id, 'completed.jsonl');
  broker.isReadOnly = () => existsSync(journal);
  await assert.rejects(
    broker.decide(context, p.id, [0, 1], async () => true),
    /禁止执行 AI 文件草稿.*不改变运行时权限/,
  );
  assert.equal((await broker.history())[0].state, 'rolled_back');
  assert.equal(await readFile(file('first.md'), 'utf8'), 'old');
  assert.equal(await readFile(file('second.md'), 'utf8'), 'still here');
  assert.equal(JSON.parse(await readFile(journal, 'utf8')).step, 0);
});

test('an interrupted batch freezes other restores in the same root', async (t) => {
  const { file, preview, broker, context, storage } = await setup(t);
  const first = await preview([{ op: 'write', path: 'one.md', content: 'first' }]);
  const batch = await broker.decide(context, first.id, [0], async () => true);
  const other = { ...context, messageId: 'next' };
  const second = await broker.preview(other, [{ op: 'write', path: 'two.md', content: 'second' }]);
  const b = await broker.decide(other, second.id, [0], async () => true);
  const journal = path.join(storage, b.id, 'batch.json');
  const entry = JSON.parse(await readFile(journal, 'utf8'));
  await writeFile(journal, JSON.stringify({ ...entry, state: 'restoring' }));
  const fresh = new FileReview(storage);
  await assert.rejects(
    fresh.restore(context, batch.id, async () => true),
    /未完成/,
  );
  assert.equal(await readFile(file('one.md'), 'utf8'), 'first');
});

test('discarding a closed window invalidates its pending manifest', async (t) => {
  const { preview, broker, context } = await setup(t);
  const p = await preview([{ op: 'write', path: 'new.md', content: 'draft' }]);
  broker.discard(context.owner);
  await assert.rejects(
    broker.decide(context, p.id, [0], async () => true),
    /失效/,
  );
});

test('idle expiry respects the 30 day window and retains interrupted recovery records', async t => {
  let now = Date.now();
  const { file, broker, preview, context, storage } = await setup(t, {now:()=>now});
  const ids = [];
  for (const name of ['a.md','b.md']) {
    context.messageId = name;
    await writeFile(file(name),'text');
    const p = await preview([{op:'remove',path:name}]);
    ids.push((await broker.decide(context,p.id,[0],async()=>true)).id);
  }
  const record = path.join(storage,ids[1],'batch.json');
  const log = JSON.parse(await readFile(record,'utf8'));
  await writeFile(record,JSON.stringify({...log,state:'applying'}));
  // Only an identical original makes the first batch redundant.
  await writeFile(file('a.md'),'text');
  now += 29*86400000;
  await broker.pruneExpired();
  assert.equal((await broker.history()).find(r => r.id===ids[0]).state,'committed');
  now += 2*86400000;
  await broker.pruneExpired();
  assert.equal((await broker.history()).find(r => r.id===ids[0]).state,'expired');
  now += 60*86400000;
  await broker.pruneExpired();
  assert.deepEqual((await broker.history()).map(r => r.state),['needs_review']);
  const trace = await readFile(path.join(storage,'..','storage-audit','desktop.jsonl'),'utf8');
  const deleted = trace.trim().split('\n').map(JSON.parse).filter(r=>r.event==='deleted');
  assert.equal(deleted.length,4);
  assert.equal(deleted[0].kept,file('a.md'));
  assert.ok(deleted.every(r=>r.batchId===ids[0]));
  assert.equal(await readFile(path.join(storage,ids[1],log.steps[0].backup),'utf8'),'text');
});

test('safety: maintenance must not destroy the sole original after a removal or overwrite', async (t) => {
  let now = Date.now();
  const { file, broker, preview, context, storage } = await setup(t, { now: () => now });
  await writeFile(file('one.md'), 'only copy');
  await writeFile(file('two.md'), 'previous version');
  const p = await preview([{ op: 'remove', path: 'one.md' }, { op: 'write', path: 'two.md', content: 'new' }]);
  await broker.decide(context, p.id, [0,1], async () => true);
  const dir = path.join(storage, p.id);
  const batch = JSON.parse(await readFile(path.join(dir, 'batch.json'), 'utf8'));
  now += 100 * 86400000;
  await broker.pruneExpired();
  assert.equal(await readFile(path.join(dir,batch.steps[0].backup),'utf8'),'only copy');
  assert.equal(await readFile(path.join(dir,batch.steps[1].backup),'utf8'),'previous version');
  assert.equal(await readFile(file('two.md'),'utf8'),'new');
  const trace = await readFile(path.join(storage,'..','storage-audit','desktop.jsonl'),'utf8');
  assert.match(trace,/original-or-backup-unverified/);
  assert.doesNotMatch(trace,/previous version|only copy|"deleted"/);
});

test('expiry refuses a self-referencing batch and rechecks a restored original after intent',async t=>{
  let now=Date.now();
  const {file,broker,preview,context,storage}=await setup(t,{now:()=>now});
  await writeFile(file('only.md'),'original');
  const p=await preview([{op:'remove',path:'only.md'}]);
  await broker.decide(context,p.id,[0],async()=>true);
  const dir=path.join(storage,p.id);
  const record=path.join(dir,'batch.json');
  const data=await readFile(record,'utf8');
  const log=JSON.parse(data);
  const backup=path.join(dir,log.steps[0].backup);
  const fs=await import('node:fs');
  const root=fs.lstatSync(dir,{bigint:true});
  log.root=dir;
  log.rootId=String(root.dev)+':'+root.ino;
  log.steps[0].name=log.steps[0].backup;
  await writeFile(record,JSON.stringify(log));
  now+=31*86400000;
  await broker.pruneExpired();
  assert.equal(await readFile(backup,'utf8'),'original');
  await writeFile(record,data);
  await writeFile(file('only.md'),'original');
  const events=[];
  await assert.rejects(broker.pruneExpired((event,details)=>{
    events.push(event);
    if(event==='intent' && details.file===backup) fs.writeFileSync(file('only.md'),'replacement');
  }),/已变化/);
  assert.deepEqual(events,['intent','failed']);
  assert.equal(await readFile(backup,'utf8'),'original');
});

test('an edited completion journal is retained even after the record expires', async (t) => {
  let now = Date.now();
  const { broker, preview, context, storage } = await setup(t, { now: () => now });
  const p = await preview([{ op: 'write', path: 'new.md', content: 'added' }]);
  await broker.decide(context, p.id, [0], async () => true);
  const file = path.join(storage, p.id, 'completed.jsonl');
  await writeFile(file, 'my notes');
  now += 91 * 86400000;
  await broker.pruneExpired();
  assert.equal(await readFile(file, 'utf8'), 'my notes');
  assert.equal((await broker.history())[0].state, 'expired');
});
