import { CleanupAudit } from '../../src/core/storage/audit.js';
import fs from 'node:fs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  openDatabase,
  closeDatabase,
  createVault,
  deleteVault,
  createDesktopConversation,
  upsertMessage,
  listMessages,
  deleteConversation,
} from '../../src/core/db.js';
import { vecBuildVault, queueVaultVecBuild } from '../../src/core/vault-vec.js';

function fixture(t: import('node:test').TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'molio-disk-'));
  const db = openDatabase(join(dir, '.db'));
  t.after(() => {
    closeDatabase();
    rmSync(dir, { recursive: true, force: true });
  });
  return { dir, db };
}

test('unregistering a vault drops its vectors, even when another embedding is finishing', async (t) => {
  const { dir, db } = fixture(t);
  const vault = createVault(db, 'demo', dir);
  writeFileSync(join(dir, 'a.md'), 'hello');
  const embedder = { modelId: 'stub', dispose: async () => {}, embed: async () => [new Float32Array([1])] };
  await vecBuildVault(db, vault.id, dir, embedder);
  const count = () => db.prepare('SELECT count(*) FROM vault_files_vec').pluck().get();
  assert.equal(count(), 1);
  writeFileSync(join(dir, 'b.md'), 'more');
  await vecBuildVault(db, vault.id, dir, {
    ...embedder,
    embed: async () => {
      deleteVault(db, vault.id);
      assert.equal(count(), 0);
      return embedder.embed();
    },
  });
  assert.equal(count(), 0);
});

test('large outputs share a compressed copy until the last referencing message is removed', (t) => {
  const { db } = fixture(t);
  const a = createDesktopConversation(db),
    b = createDesktopConversation(db);
  const result = '文件内容'.repeat(10000);
  for (const c of [a, b]) {
    upsertMessage(db, c.id, {
      id: c.id,
      role: 'assistant',
      content: 'hello',
      timestamp: 1,
      tools: [{ id: c.id, input: {}, name: 'Read', status: 'done', result }],
    });
  }
  assert.ok(Number(db.prepare('SELECT max(length(events_json)) FROM messages').pluck().get()) < 1024);
  const count = () => db.prepare('SELECT count(*) FROM tool_payloads').pluck().get();
  assert.equal(count(), 1);
  deleteConversation(db, a.id);
  assert.equal(listMessages(db, b.id)[0]?.tools?.[0]?.result, result);
  upsertMessage(db, b.id, { id: b.id, role: 'assistant', content: 'updated', timestamp: 2 });
  assert.equal(count(), 0);
  assert.equal(db.pragma('auto_vacuum', { simple: true }), 2);
});

test('a moved DB preserves the offline vault registry and never falls back to an empty DB', (t) => {
  const { dir, db } = fixture(t);
  const root = join(dir, '.db');
  const to = join(dir, 'Molio-Database');
  const { mkdirSync, renameSync, existsSync, readFileSync } = fs;
  mkdirSync(to);
  createVault(db, 'demo', dir);
  closeDatabase();
  renameSync(join(root, 'app.sqlite'), join(to, 'app.sqlite'));
  writeFileSync(join(root, 'database-location.json'), JSON.stringify({ dir: to }));
  const moved = openDatabase(root);
  assert.equal(moved.prepare('select count(*) from vaults').pluck().get(), 1);
  createVault(moved, 'another', join(dir, 'other'));
  assert.equal(JSON.parse(readFileSync(join(root, 'vaults.json'), 'utf8')).vaults.length, 2);
  closeDatabase();
  renameSync(to, to + '-offline');
  assert.throws(() => openDatabase(root), /迁移/);
  assert.equal(existsSync(join(root, 'app.sqlite')), false);
});

test('manual cleanup upgrades legacy DBs without changing sparse FTS rowids', async (t) => {
  const { dir, db } = fixture(t);
  const { Sweep } = await import('../../src/core/storage/files.js');
  const { reclaimDatabase } = await import('../../src/core/storage/database.js');
  const { indexVaultFile, removeVaultFile } = await import('../../src/core/vault-search.js');
  db.exec('PRAGMA auto_vacuum=NONE; VACUUM;');
  const { id } = createVault(db, 'demo', dir);
  for (const file of ['one.md', 'two.md']) {
    writeFileSync(join(dir, file), 'wiki data');
    indexVaultFile(db, id, dir, file);
  }
  removeVaultFile(db, id, 'one.md');
  db.exec('CREATE TABLE scratch(x); INSERT INTO scratch VALUES (zeroblob(2000000)); DROP TABLE scratch');
  const audit = new CleanupAudit(join(db.name, '..'), 'database', { trigger: 'manual' });
  audit.write('begin');
  const sweep = new Sweep(Date.now(), () => true, false, undefined, audit);
  await reclaimDatabase(db, sweep, true, () => false);
  assert.equal(db.pragma('auto_vacuum', { simple: true }), 2);
  assert.ok(sweep.bytes > 1024 * 1024);
  assert.equal(
    db
      .prepare('SELECT s.file_path FROM vault_files_state s JOIN vault_files_fts f ON s.rowid=f.rowid')
      .pluck()
      .get(),
    'two.md',
  );
  removeVaultFile(db, id, 'two.md');
  assert.equal(db.prepare('select count(*) from vault_files_fts').pluck().get(), 0);
});

test('a vault removed during a yielding FTS build leaves no orphan rows', async (t) => {
  const { dir, db } = fixture(t);
  const { reindexVault } = await import('../../src/core/vault-search.js');
  const { id } = createVault(db, 'book', dir);
  for (let i = 0; i < 4; i++) writeFileSync(join(dir, i + '.md'), 'hello');
  const build = reindexVault(db, id, dir, { yieldEvery: 1 });
  deleteVault(db, id);
  await build;
  assert.equal(db.prepare('SELECT count(*) FROM vault_files_state').pluck().get(), 0);
  assert.equal(db.prepare('SELECT count(*) FROM vault_files_fts').pluck().get(), 0);
});

test('queue skips vector jobs when the vault was removed before their turn', async (t) => {
  const { dir, db } = fixture(t);
  const { id } = createVault(db, 'book', dir);
  const work = queueVaultVecBuild(db, id, async () => {
    assert.fail('deleted vault must not reindex');
  });
  deleteVault(db, id);
  await work;
});

test('legacy compaction refuses to drop unknown columns and keeps chat messages', async (t) => {
  const { db } = fixture(t);
  const { Sweep } = await import('../../src/core/storage/files.js');
  const { reclaimDatabase } = await import('../../src/core/storage/database.js');
  const chat = createDesktopConversation(db);
  upsertMessage(db, chat.id, { id: 'keep', role: 'user', content: 'hello', timestamp: 1 });
  db.exec(`PRAGMA auto_vacuum=NONE; VACUUM;
    ALTER TABLE vault_files_state ADD COLUMN future_field TEXT;
    INSERT INTO vault_files_state(vault_id,file_path,mtime,size,future_field) VALUES ('v','note.md',0,1,'keep');
    CREATE TABLE scratch(x); INSERT INTO scratch VALUES (zeroblob(2000000)); DROP TABLE scratch;`);
  t.mock.method(fs.promises, 'statfs', async () => ({ bavail: 5000, bsize: 1024 ** 2 }));
  const audit = new CleanupAudit(join(db.name, '..'), 'database', { trigger: 'manual' });
  audit.write('begin');
  const sweep = new Sweep(Date.now(), () => true, false, undefined, audit);
  await assert.rejects(
    reclaimDatabase(db, sweep, true, () => false),
    /Unexpected index schema/,
  );
  assert.equal(db.prepare('SELECT future_field FROM vault_files_state').pluck().get(), 'keep');
  assert.equal(listMessages(db, chat.id)[0]?.content, 'hello');
  assert.equal(db.pragma('auto_vacuum', { simple: true }), 0);
});

test('legacy compaction preserves unknown generated columns', async (t) => {
  const { db } = fixture(t);
  const { Sweep } = await import('../../src/core/storage/files.js');
  const { reclaimDatabase } = await import('../../src/core/storage/database.js');
  db.exec(`PRAGMA auto_vacuum=NONE; VACUUM;
    ALTER TABLE vault_files_state ADD COLUMN future_key TEXT GENERATED ALWAYS AS (lower(file_path)) VIRTUAL;
    CREATE TABLE scratch(x); INSERT INTO scratch VALUES (zeroblob(2000000)); DROP TABLE scratch;`);
  t.mock.method(fs.promises, 'statfs', async () => ({ bavail: 5000, bsize: 1024 ** 2 }));
  const audit = new CleanupAudit(join(db.name, '..'), 'database', { trigger: 'manual' });
  audit.write('begin');
  const sweep = new Sweep(Date.now(), () => true, false, undefined, audit);
  await assert.rejects(
    reclaimDatabase(db, sweep, true, () => false),
    /Unexpected index schema/,
  );
  assert.doesNotThrow(() => db.prepare('SELECT future_key FROM vault_files_state'));
});

test('audited maintenance removes only orphan vectors and preserves live indexes, chats and files', async (t) => {
  const { db, dir } = fixture(t);
  const { StorageCleanupService } = await import('../../src/core/storage/service.js');
  const service = new StorageCleanupService(
    db,
    { hasActiveTurn: () => false, getRunInfo: () => null, onRunFinished: undefined },
    dir,
  );
  t.after(() => service.stop());
  const { id } = createVault(db, 'live', dir);
  const chat = createDesktopConversation(db);
  upsertMessage(db, chat.id, { id: 'msg', role: 'user', content: 'confidential chat', timestamp: 1 });
  writeFileSync(join(dir, 'a.md'), 'keep private notes');
  const insert = db.prepare(
    "INSERT INTO vault_files_vec(vault_id,file_path,model,mtime,size,chunks,vector) VALUES(?,?,'stub',1,1,1,zeroblob(8))",
  );
  insert.run(id, 'a.md');
  for (let i = 0; i < 513; i++) insert.run('removed', 'old-' + i + '.md');
  await service.clean(false);
  const receipt = await service.clean(true, Date.now(), 'database');
  assert.ok(receipt);
  assert.deepEqual(db.prepare('SELECT vault_id FROM vault_files_vec').pluck().all(), [id]);
  assert.equal(listMessages(db, chat.id)[0]?.content, 'confidential chat');
  assert.equal(fs.readFileSync(join(dir, 'a.md'), 'utf8'), 'keep private notes');
  assert.equal(db.pragma('integrity_check', { simple: true }), 'ok');
  const log = fs.readFileSync(join(dir, '.db/storage-audit/daemon.jsonl'), 'utf8');
  assert.doesNotMatch(log, /confidential chat|keep private notes/);
  const events = log
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line))
    .filter((row) => row.action === 'prune-orphan-index');
  assert.deepEqual(
    events.map((row) => row.event),
    ['intent', 'deleted', 'intent', 'deleted'],
  );
  assert.deepEqual([events[1].rows, events[3].rows], [512, 1]);
  assert.equal(events[0].rows[0].file_path, 'old-0.md');
  assert.ok(events[0].rows.every((row: { vault_id: string }) => row.vault_id === 'removed'));
});
