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

// ─── 切片③：makeVecWarmupAdapter（dismissed 动态闸＋串行队列） ─────────────
import { setTimeout as vdelay } from 'node:timers/promises';
import { makeVecWarmupAdapter } from '../../src/knowledge-services.js';
import { getVecPreload, __resetVecPreloadForTest } from '../../src/core/vec-preload.js';
import type { Embedder } from '../../src/core/vault-vec.js';
import { getInflight } from '../../src/core/vault-search.js';

describe('makeVecWarmupAdapter（切片③）', () => {
  let savedDataDir: string | undefined;

  beforeEach(() => {
    savedDataDir = process.env.MOLIO_DATA_DIR;
    process.env.MOLIO_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'molio-swp-cfg-'));
    __resetVecPreloadForTest();
  });
  // 每个用例自清理（放用例尾部 finally；node:test 无 per-describe afterEach 已声明则用之）
  function trackingStub(): Embedder & { embedCalls: number } {
    let calls = 0;
    return {
      modelId: 'stub',
      get embedCalls() { return calls; },
      async embed(texts: string[]) {
        calls += texts.length;
        await vdelay(3);
        return texts.map(() => {
          const v = new Float32Array(4);
          v[0] = 1;
          return v;
        });
      },
      async dispose() { /* noop */ },
    };
  }

  test('dismissed → warmup 早退不构建；undismiss → 构建', async () => {
    try {
      fs.writeFileSync(path.join(vaultDir, 'a.md'), '内容标记ADAPT1', 'utf-8');
      db.prepare(
        'INSERT INTO vault_files_vec (vault_id, file_path, model, mtime, size, chunks, vector) VALUES (?,?,?,?,?,?,?)',
      ).run(V, 'a.md', 'stub', 1, 1, 1, Buffer.alloc(16)); // 已语义化库
      const stub = trackingStub();
      const adapter = makeVecWarmupAdapter(db, { getEmbedder: () => stub });
      getVecPreload().dismiss();
      await adapter(V, vaultDir, () => false);
      assert.equal(stub.embedCalls, 0, 'dismissed must skip warmup entirely');
      assert.equal(getInflight(db, V, 'vec'), undefined);
      getVecPreload().undismiss();
      await adapter(V, vaultDir, () => false);
      assert.ok(stub.embedCalls > 0, 'undismiss must build');
    } finally {
      __resetVecPreloadForTest();
      if (savedDataDir === undefined) delete process.env.MOLIO_DATA_DIR;
      else process.env.MOLIO_DATA_DIR = savedDataDir;
    }
  });

  test('两库并发 warmup 经队列串行（embed 不重叠）', async () => {
    try {
      const dir2 = fs.mkdtempSync(path.join(os.tmpdir(), 'molio-swp2-'));
      fs.writeFileSync(path.join(dir2, 'b.md'), '内容B', 'utf-8');
      db.prepare("INSERT INTO vaults (id, name, path, created_at) VALUES ('v2','库2',?,?)")
        .run(dir2, Date.now());
      fs.writeFileSync(path.join(vaultDir, 'a.md'), '内容A', 'utf-8');
      let running = 0;
      let overlap = false;
      const stub: Embedder = {
        modelId: 'stub',
        async embed(texts: string[]) {
          running++;
          if (running > 1) overlap = true;
          await vdelay(3);
          running--;
          return texts.map(() => {
            const v = new Float32Array(4);
            v[0] = 1;
            return v;
          });
        },
        async dispose() { /* noop */ },
      };
      const adapter = makeVecWarmupAdapter(db, { getEmbedder: () => stub });
      await Promise.all([adapter(V, vaultDir, () => false), adapter('v2', dir2, () => false)]);
      assert.equal(overlap, false, 'warmups must serialize via queueVecBuild');
      fs.rmSync(dir2, { recursive: true, force: true });
    } finally {
      __resetVecPreloadForTest();
      if (savedDataDir === undefined) delete process.env.MOLIO_DATA_DIR;
      else process.env.MOLIO_DATA_DIR = savedDataDir;
    }
  });
});
