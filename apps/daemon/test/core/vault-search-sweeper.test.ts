import { test, describe, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { openDatabase, setActiveVaultId } from '../../src/core/db.js';
import { VaultIndexSweeper } from '../../src/core/vault-search.js';

let vaultDir: string;
let db: ReturnType<typeof openDatabase>;
const V = 'v1';
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

beforeEach(() => {
  vaultDir = fs.mkdtempSync(path.join(os.tmpdir(), 'molio-swp-'));
  db = openDatabase(fs.mkdtempSync(path.join(os.tmpdir(), 'molio-swp-db-')));
  db.prepare('INSERT INTO vaults (id, name, path, created_at) VALUES (?,?,?,?)')
    .run(V, '库', vaultDir, Date.now());
});
const hit = (q: string): boolean =>
  !!db.prepare('SELECT 1 FROM vault_files_fts WHERE vault_files_fts MATCH ? AND vault_id=?')
    .get(`"${q}"`, V);

describe('VaultIndexSweeper', () => {
  test('agent/外部直写的新文件经防抖 sweep 后可搜', async () => {
    const sw = new VaultIndexSweeper(db, { debounceMs: 20 });
    fs.writeFileSync(path.join(vaultDir, 'agent-write.md'), '智能体直写的内容标记QWERTY', 'utf-8');
    sw.scheduleVault(V);
    await sleep(80);
    assert.equal(hit('内容标记QWERTY'), true);
    sw.stop();
  });

  test('同 vault 连续触发合并为一次 sweep（不叠加定时器）', async () => {
    const sw = new VaultIndexSweeper(db, { debounceMs: 30 });
    for (let i = 0; i < 5; i++) {
      fs.writeFileSync(path.join(vaultDir, `burst${i}.md`), `连发内容标记${i}ZXCV`, 'utf-8');
      sw.scheduleVault(V);
      await sleep(5);
    }
    await sleep(120);
    assert.equal(hit('连发内容标记'), true);
    sw.stop();
  });

  test('sweepVaultNow 立即生效；未知 vault 不抛', async () => {
    const sw = new VaultIndexSweeper(db, { debounceMs: 20 });
    fs.writeFileSync(path.join(vaultDir, 'now.md'), '立即扫内容标记ASDF', 'utf-8');
    await sw.sweepVaultNow(V);
    assert.equal(hit('立即扫内容标记ASDF'), true);
    await sw.sweepVaultNow('ghost-vault'); // 不抛即可
    sw.stop();
  });

  test('stop 后不再扫', async () => {
    const sw = new VaultIndexSweeper(db, { debounceMs: 20 });
    sw.stop();
    fs.writeFileSync(path.join(vaultDir, 'late.md'), '停止后写入POIUK', 'utf-8');
    sw.scheduleVault(V);
    await sleep(80);
    assert.equal(hit('停止后写入POIUK'), false);
    sw.stop();
  });

  test('scheduleAll 覆盖 vaults 表全部 vault', async () => {
    fs.writeFileSync(path.join(vaultDir, 'all.md'), '全量预索引标记QAZWS', 'utf-8');
    const sw = new VaultIndexSweeper(db, { debounceMs: 20 });
    sw.scheduleAll();
    await sleep(120);
    assert.equal(hit('全量预索引标记QAZWS'), true);
    sw.stop();
  });

  test('多库 scheduleAll 优先激活库并串行完成全部库索引', async () => {
    const vaultDir2 = fs.mkdtempSync(path.join(os.tmpdir(), 'molio-swp2-'));
    try {
      db.prepare('INSERT INTO vaults (id, name, path, created_at) VALUES (?,?,?,?)')
        .run('v2', '库2', vaultDir2, Date.now());
      setActiveVaultId(db, 'v2');
      fs.writeFileSync(path.join(vaultDir, 'v1doc.md'), '第一库标记UIOP', 'utf-8');
      fs.writeFileSync(path.join(vaultDir2, 'v2doc.md'), '第二库激活优先HJKL', 'utf-8');

      const sw = new VaultIndexSweeper(db, { debounceMs: 15 });
      sw.scheduleAll();
      await sleep(150);
      assert.equal(hit('第一库标记UIOP'), true);
      const hitV2 = !!db.prepare('SELECT 1 FROM vault_files_fts WHERE vault_files_fts MATCH ? AND vault_id=?')
        .get('"第二库激活优先HJKL"', 'v2');
      assert.equal(hitV2, true);
      sw.stop();
    } finally {
      fs.rmSync(vaultDir2, { recursive: true, force: true });
    }
  });
});

describe('VaultIndexSweeper × vecWarmup（切片② 向量新鲜度）', () => {
  const insertVecRow = (): void => {
    db.prepare(
      'INSERT INTO vault_files_vec (vault_id, file_path, model, mtime, size, chunks, vector) VALUES (?,?,?,?,?,?,?)',
    ).run(V, 'a.md', 'stub', 1, 1, 1, Buffer.alloc(16));
  };

  test('vec 表有行的库：sweep 触发 warmup，拿到 vaultId/path/shouldStop', async () => {
    fs.writeFileSync(path.join(vaultDir, 'a.md'), '内容标记VEC1', 'utf-8');
    insertVecRow();
    const calls: Array<[string, string, boolean]> = [];
    const sw = new VaultIndexSweeper(db, {
      debounceMs: 20,
      vecWarmup: async (vaultId, vaultPath, shouldStop) => {
        calls.push([vaultId, vaultPath, shouldStop()]);
      },
    });
    sw.scheduleVault(V);
    await sleep(120);
    assert.deepEqual(calls, [[V, vaultDir, false]]);
    sw.stop();
  });

  test('vec 表空的库：不触发 warmup（空表=从未语义化，不主动全库嵌入）', async () => {
    fs.writeFileSync(path.join(vaultDir, 'a.md'), '内容标记VEC2', 'utf-8');
    const calls: unknown[] = [];
    const sw = new VaultIndexSweeper(db, {
      debounceMs: 20,
      vecWarmup: async () => { calls.push(1); },
    });
    sw.scheduleVault(V);
    await sleep(120);
    assert.deepEqual(calls, []);
    sw.stop();
  });

  test('warmup reject → sweep 本身照常完成，fts 不受牵连', async () => {
    fs.writeFileSync(path.join(vaultDir, 'a.md'), '内容标记VEC3', 'utf-8');
    insertVecRow();
    const sw = new VaultIndexSweeper(db, {
      debounceMs: 20,
      vecWarmup: async () => { throw new Error('embedder exploded'); },
    });
    await sw.sweepVaultNow(V); // resolve 即通过（未处理 rejection 会炸测试进程）
    assert.equal(hit('内容标记VEC3'), true);
    sw.stop();
  });

  test('stop() 后不再触发 warmup', async () => {
    insertVecRow();
    const calls: unknown[] = [];
    const sw = new VaultIndexSweeper(db, {
      debounceMs: 20,
      vecWarmup: async () => { calls.push(1); },
    });
    sw.scheduleVault(V);
    sw.stop();
    await sleep(80);
    assert.deepEqual(calls, []);
  });
});
