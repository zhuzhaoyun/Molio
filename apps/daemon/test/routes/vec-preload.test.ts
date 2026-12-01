/**
 * /api/vec-preload 路由测试（切片③）。routes 薄壳：状态形状、闸、start/dismiss
 * 行为；行为本体在 core/vec-preload.ts（其单测在 test/core/vec-preload.test.ts）。
 */
import { describe, it, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Hono } from 'hono';
import { openDatabase, createVault, closeDatabase } from '../../src/core/db.js';
import { vecPreloadRoutes } from '../../src/routes/vec-preload.js';
import { getVecPreload, initVecPreload, __resetVecPreloadForTest, __setVecModelsRootForTest } from '../../src/core/vec-preload.js';
import { vecBuildVault, type Embedder } from '../../src/core/vault-vec.js';
import { setTimeout as delay } from 'node:timers/promises';

describe('/api/vec-preload 路由', () => {
  let vaultDir: string;
  let dataDir: string;
  let vaultId: string;
  let app: Hono;
  let db: ReturnType<typeof openDatabase>;
  const savedEnv = { vec: process.env.MOLIO_VEC_DISABLED, data: process.env.MOLIO_DATA_DIR };

  let modelsRoot: string;

  before(() => {
    vaultDir = join(mkdtempSync(join(tmpdir(), 'molio-vpr-v-')), 'vault');
    mkdirSync(vaultDir, { recursive: true });
    dataDir = mkdtempSync(join(tmpdir(), 'molio-vpr-data-'));
    // 隔离真实 ~/.molio/models：本机一旦跑过真机冒烟（模型已落位），status 的
    // presence 判定就会翻 ready，idle 断言全红——路由测试必须与机器状态无关。
    modelsRoot = mkdtempSync(join(tmpdir(), 'molio-vpr-models-'));
  });

  beforeEach(() => {
    delete process.env.MOLIO_VEC_DISABLED;
    process.env.MOLIO_DATA_DIR = dataDir;
    rmSync(join(dataDir, 'config.json'), { force: true }); // 用例间清持久化（dismiss 会落盘）
    __setVecModelsRootForTest(modelsRoot);
    __resetVecPreloadForTest();
    db = openDatabase(mkdtempSync(join(tmpdir(), 'molio-vpr-db-')));
    initVecPreload({ listVaults: () => [], ensureIndex: async () => {} });
    const root = new Hono();
    root.route('/api/vec-preload', vecPreloadRoutes(db));
    app = root;
    const vault = createVault(db, 'vpr', vaultDir, '');
    vaultId = vault.id;
  });

  after(() => {
    closeDatabase();
    __setVecModelsRootForTest(null);
    __resetVecPreloadForTest();
    if (savedEnv.vec === undefined) delete process.env.MOLIO_VEC_DISABLED;
    else process.env.MOLIO_VEC_DISABLED = savedEnv.vec;
    if (savedEnv.data === undefined) delete process.env.MOLIO_DATA_DIR;
    else process.env.MOLIO_DATA_DIR = savedEnv.data;
    rmSync(dataDir, { recursive: true, force: true });
    rmSync(vaultDir, { recursive: true, force: true });
  });

  async function getJson(path: string): Promise<Record<string, unknown>> {
    const res = await app.request(path);
    assert.equal(res.status, 200);
    return res.json() as Promise<Record<string, unknown>>;
  }

  it('idle＋无向量行 → index.state=pending', async () => {
    const body = await getJson(`/api/vec-preload/status?vaultId=${vaultId}`);
    assert.equal(body.state, 'idle');
    assert.deepEqual(body.index, { state: 'pending' });
  });

  it('有向量行 → index.state=done', async () => {
    writeFileSync(join(vaultDir, 'a.md'), '内容DONE', 'utf-8');
    db.prepare("INSERT INTO vault_files_state (vault_id, file_path, mtime, size) VALUES (?, 'a.md', 1, 1)").run(vaultId);
    db.prepare(
      "INSERT INTO vault_files_vec (vault_id, file_path, model, mtime, size, chunks, vector) VALUES (?, 'a.md', 'stub', 1, 1, 1, ?)",
    ).run(vaultId, Buffer.alloc(16));
    const body = await getJson(`/api/vec-preload/status?vaultId=${vaultId}`);
    assert.deepEqual(body.index, { state: 'done' });
  });

  it('建索引进度中 → index.state=building（processed/total 实时）', async () => {
    writeFileSync(join(vaultDir, 'b.md'), '内容BUILD', 'utf-8');
    db.prepare("INSERT INTO vault_files_state (vault_id, file_path, mtime, size) VALUES (?, 'b.md', 1, 1)").run(vaultId);
    let release: () => void = () => {};
    const gate = new Promise<void>((r) => { release = r; });
    const gated: Embedder = {
      modelId: 'gated',
      async embed(texts: string[]) {
        await gate; // 嵌入卡住 → 构建保持 active，给 status 一个观察窗
        return texts.map(() => {
          const v = new Float32Array(4);
          v[0] = 1;
          return v;
        });
      },
      async dispose() { /* noop */ },
    };
    const building = vecBuildVault(db, vaultId, vaultDir, gated);
    void building.catch(() => {});
    let body: Record<string, unknown> = {};
    for (let i = 0; i < 100; i++) {
      body = await getJson(`/api/vec-preload/status?vaultId=${vaultId}`);
      if ((body.index as { state: string })?.state === 'building') break;
      await delay(5);
    }
    assert.deepEqual(body.index, { state: 'building', processed: 0, indexed: 0, total: 1 });
    release();
    await building.catch(() => {});
    const done = await getJson(`/api/vec-preload/status?vaultId=${vaultId}`);
    assert.deepEqual(done.index, { state: 'done' });
  });

  it('dismiss → status.state=dismissed', async () => {
    getVecPreload().dismiss();
    const body = await getJson(`/api/vec-preload/status?vaultId=${vaultId}`);
    assert.equal(body.state, 'dismissed');
  });

  it('MOLIO_VEC_DISABLED=1 → status=disabled 且 POST start=409', async () => {
    process.env.MOLIO_VEC_DISABLED = '1';
    const body = await getJson(`/api/vec-preload/status?vaultId=${vaultId}`);
    assert.equal(body.state, 'disabled');
    const res = await app.request('/api/vec-preload/start', { method: 'POST' });
    assert.equal(res.status, 409);
  });

  it('POST start → 202 且假下载器被调；dismiss/undismiss → ok', async () => {
    const calls: unknown[] = [];
    initVecPreload({
      listVaults: () => [],
      ensureIndex: async () => {},
      __download: async (opts) => {
        calls.push(opts);
        opts?.onProgress?.(100, 'fake done');
      },
    });
    const res = await app.request('/api/vec-preload/start', { method: 'POST' });
    assert.equal(res.status, 202);
    await getVecPreload().__idleForTest();
    assert.equal(calls.length, 1);
    const d = await app.request('/api/vec-preload/dismiss', { method: 'POST' });
    assert.equal(d.status, 200);
    const u = await app.request('/api/vec-preload/undismiss', { method: 'POST' });
    assert.equal(u.status, 200);
    const body = await getJson('/api/vec-preload/status');
    assert.equal(body.state, 'idle'); // 文件不在 → idle（假下载器不落真文件）
  });
});
