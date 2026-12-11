/**
 * 层 2 向量层单测（core/vault-vec.ts）。嵌入器全部用确定性 stub（关键词→向量
 * 字典），不拉真模型——真模型的行为在 Task 0 探针与验收 gate（E2 同义改写集）
 * 里验，单测只钉工程语义：分块、新鲜度、余弦排序、降级。
 */
import { test, describe, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { openDatabase } from '../../src/core/db.js';
import { chunkText, meanPool, vecBuildVault, vecSearch, createVecSide, type Embedder } from '../../src/core/vault-vec.js';
import { getInflight } from '../../src/core/vault-search.js';
import { zipSync, strToU8 } from 'fflate';

let vaultDir: string;
let db: ReturnType<typeof openDatabase>;
const V = 'vault-1';

beforeEach(() => {
  vaultDir = fs.mkdtempSync(path.join(os.tmpdir(), 'molio-vv-'));
  db = openDatabase(fs.mkdtempSync(path.join(os.tmpdir(), 'molio-vv-db-')));
});
function write(rel: string, content: string): void {
  const abs = path.join(vaultDir, rel);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, content, 'utf-8');
}
function writeXmind(rel: string, title: string, encrypted = false): void {
  const abs = path.join(vaultDir, rel);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  const files: Record<string, Uint8Array> = {
    'content.json': strToU8(JSON.stringify([
      { id: 's1', title, rootTopic: { id: 'r1', title, children: { attached: [{ id: 't1', title: `${title}子节点` }] } } },
    ])),
  };
  if (encrypted) {
    files['manifest.json'] = strToU8(JSON.stringify({ 'file-entries': { 'content.json': { 'encryption-data': {} } } }));
  }
  fs.writeFileSync(abs, Buffer.from(zipSync(files)));
}
function vecRowCount(rel: string): { n: number } {
  return db.prepare('SELECT COUNT(*) AS n FROM vault_files_vec WHERE vault_id = ? AND file_path = ?').get(V, rel) as { n: number };
}
function insertVaultRow(): void {
  db.prepare("INSERT INTO vaults (id, name, path, created_at) VALUES (?, 'v', ?, ?)")
    .run(V, vaultDir, Date.now());
}

/** 关键词→向量字典的确定性 stub：文本含某词就叠加该词向量，归一后返回。 */
function stubEmbedder(words: Record<string, number[]>): Embedder & { embedCalls: number } {
  let calls = 0;
  const dims = 4;
  return {
    modelId: 'stub',
    get embedCalls() { return calls; },
    async embed(texts: string[]) {
      calls += texts.length;
      return texts.map((text) => {
        const v = new Float32Array(dims);
        for (const [word, vec] of Object.entries(words)) {
          if (text.includes(word)) {
            for (let i = 0; i < dims; i++) v[i]! += vec[i] ?? 0;
          }
        }
        let norm = 0;
        for (let i = 0; i < dims; i++) norm += v[i]! * v[i]!;
        norm = Math.sqrt(norm) || 1;
        for (let i = 0; i < dims; i++) v[i]! /= norm;
        return v;
      });
    },
    async dispose() { /* stub 无资源 */ },
  };
}

describe('chunkText', () => {
  test('超长段落硬切：每块 ≤400 字符', () => {
    const chunks = chunkText('盗'.repeat(1000));
    assert.equal(chunks.length, 3);
    for (const c of chunks) assert.ok(c.length <= 400);
  });

  test('短段落打包进同一块；空内容返回空', () => {
    const packed = chunkText(['第一段。', '第二段。', '第三段。'].join('\n'));
    assert.equal(packed.length, 1);
    assert.deepEqual(chunkText('  \n  '), []);
  });

  test('maxChunks 封顶：索引成本有上界', () => {
    const long = Array.from({ length: 20 }, (_, i) => `第${i}段。${'字'.repeat(400)}`).join('\n');
    assert.equal(chunkText(long).length, 8);
  });
});

describe('meanPool', () => {
  test('均值 + L2 归一；空输入与零向量返回 undefined', () => {
    const a = new Float32Array([3, 0, 0, 0]);
    const b = new Float32Array([1, 0, 0, 0]);
    const out = meanPool([a, b])!;
    assert.ok(Math.abs(out[0]! - 1) < 1e-6); // 均值 [2,0,0,0] 归一后 [1,0,0,0]
    assert.equal(meanPool([]), undefined);
    assert.equal(meanPool([new Float32Array(4)]), undefined);
  });
});

describe('vecBuildVault 新鲜度', () => {
  test('首建嵌入；未变文件重跑零嵌入；修改与删除各走一步', async () => {
    insertVaultRow();
    write('a.md', '盗刷案例笔记');
    write('sub/b.md', '冒用他人信用卡');
    const embedder = stubEmbedder({ 盗刷: [1, 0, 0, 0], 冒用: [0, 1, 0, 0] });

    const first = await vecBuildVault(db, V, vaultDir, embedder, { yieldEvery: 0 });
    assert.equal(first.indexed, 2);
    const callsAfterFirst = embedder.embedCalls;
    assert.ok(callsAfterFirst > 0);

    // 未变：三要素一致 → 零读零嵌
    const second = await vecBuildVault(db, V, vaultDir, embedder, { yieldEvery: 0 });
    assert.equal(second.indexed, 0);
    assert.equal(embedder.embedCalls, callsAfterFirst);

    // 修改：mtime/size 变 → 该文件重嵌
    write('a.md', '盗刷案例笔记（修订版更长）');
    const third = await vecBuildVault(db, V, vaultDir, embedder, { yieldEvery: 0 });
    assert.equal(third.indexed, 1);
    assert.ok(embedder.embedCalls > callsAfterFirst);

    // 删除：收尾清除向量行
    fs.rmSync(path.join(vaultDir, 'sub/b.md'));
    const fourth = await vecBuildVault(db, V, vaultDir, embedder, { yieldEvery: 0 });
    assert.equal(fourth.removed, 1);
    const rows = db.prepare('SELECT COUNT(*) AS n FROM vault_files_vec WHERE vault_id = ?').get(V) as { n: number };
    assert.equal(rows.n, 1);
  });

  test('.xmind 变得不可解析（如加密）→ 向量行同步清除，不留 stale 语义', async () => {
    insertVaultRow();
    writeXmind('physics.xmind', '力学');
    const embedder = stubEmbedder({ 力学: [1, 0, 0, 0] });

    const first = await vecBuildVault(db, V, vaultDir, embedder, { yieldEvery: 0 });
    assert.equal(first.indexed, 1);
    assert.equal(vecRowCount('physics.xmind').n, 1);

    // 用户在 XMind 里加了密码：mtime/size 变了，但解析失败
    writeXmind('physics.xmind', '力学', true);
    const future = new Date(Date.now() + 5000);
    fs.utimesSync(path.join(vaultDir, 'physics.xmind'), future, future);

    await vecBuildVault(db, V, vaultDir, embedder, { yieldEvery: 0 });
    assert.equal(vecRowCount('physics.xmind').n, 0, 'unreadable .xmind must not keep a stale vector row');
  });

  test('parser revision bump re-embeds .xmind with identical mtime/size', async () => {
    insertVaultRow();
    const storedXmind = (keyword: string) => Buffer.from(zipSync({
      'content.json': [strToU8(JSON.stringify([
        { id: 's1', title: keyword, rootTopic: { id: 'r1', title: keyword } },
      ])), { level: 0 }],
    }));
    const abs = path.join(vaultDir, 'rev.xmind');
    fs.writeFileSync(abs, storedXmind('旧向量关键词'));
    const mtime = new Date();
    fs.utimesSync(abs, mtime, mtime);

    const embedder = stubEmbedder({ 旧向量关键词: [1, 0, 0, 0], 新向量关键词: [0, 1, 0, 0] });
    await vecBuildVault(db, V, vaultDir, embedder, { yieldEvery: 0 });
    const callsAfterFirst = embedder.embedCalls;
    assert.ok(callsAfterFirst > 0);

    // 行记成旧解析器版本 + 换同尺寸内容 + 还原 mtime → 必须重嵌
    db.prepare('UPDATE vault_files_vec SET parser_rev = 0 WHERE vault_id = ? AND file_path = ?')
      .run(V, 'rev.xmind');
    fs.writeFileSync(abs, storedXmind('新向量关键词'));
    fs.utimesSync(abs, mtime, mtime);

    const second = await vecBuildVault(db, V, vaultDir, embedder, { yieldEvery: 0 });
    assert.equal(second.indexed, 1, 'revision mismatch must force re-embed despite identical mtime/size');
    assert.ok(embedder.embedCalls > callsAfterFirst);
  });

  test('换模型（model 列不一致）→ 该文件重算', async () => {
    insertVaultRow();
    write('a.md', '内容无所谓');
    const v1 = stubEmbedder({ 内容: [1, 0, 0, 0] });
    await vecBuildVault(db, V, vaultDir, v1, { yieldEvery: 0 });
    const v2 = { ...stubEmbedder({ 内容: [0, 0, 1, 0] }), modelId: 'stub-v2' };
    const res = await vecBuildVault(db, V, vaultDir, v2, { yieldEvery: 0 });
    assert.equal(res.indexed, 1); // 旧模型行不算新鲜
    const row = db.prepare('SELECT model FROM vault_files_vec WHERE vault_id = ?').get(V) as { model: string };
    assert.equal(row.model, 'stub-v2');
  });
});

describe('vecSearch', () => {
  test('余弦排序：语义近者在前；无语义文件不产生向量行', async () => {
    insertVaultRow();
    write('a.md', '盗刷怎么定性');
    write('b.md', '香蕉苹果都行'); // 含「盗刷」? 不含 → 语义词不同
    write('c.md', '第一段无关键词'); // 无任何字典词 → 零向量 → 不产生向量行
    const embedder = stubEmbedder({ 盗刷: [1, 0, 0, 0], 苹果: [0.6, 0.8, 0, 0] });
    await vecBuildVault(db, V, vaultDir, embedder, { yieldEvery: 0 });

    const { available, results } = await vecSearch(db, V, vaultDir, '盗刷', embedder, 10);
    assert.equal(available, true);
    assert.equal(results[0]!.filePath, 'a.md'); // 同词向量点积最高
    const rows = db.prepare('SELECT COUNT(*) AS n FROM vault_files_vec WHERE vault_id = ?').get(V) as { n: number };
    assert.equal(rows.n, 2); // c.md 零向量不落行
  });

  test('跨 vault 隔离：同名文件互不串', async () => {
    insertVaultRow();
    write('x.md', '盗刷在这里');
    const other = fs.mkdtempSync(path.join(os.tmpdir(), 'molio-vv-o-'));
    fs.writeFileSync(path.join(other, 'x.md'), '只有别的库', 'utf-8');
    db.prepare("INSERT INTO vaults (id, name, path, created_at) VALUES ('v2','二',?,?)")
      .run(other, Date.now());
    const embedder = stubEmbedder({ 盗刷: [1, 0, 0, 0] });
    await vecBuildVault(db, V, vaultDir, embedder, { yieldEvery: 0 });

    const { results } = await vecSearch(db, 'v2', other, '盗刷', embedder, 10);
    assert.deepEqual(results, []); // v2 自己的 x.md 无向量（零词零行），不借 V 的
  });

  test('首搜自动建库：建库前写入的文件可被搜到', async () => {
    insertVaultRow();
    write('late.md', '盗刷笔记尚未建库');
    const embedder = stubEmbedder({ 盗刷: [1, 0, 0, 0] });
    const { results } = await vecSearch(db, V, vaultDir, '盗刷', embedder, 10);
    assert.equal(results.length, 1);
    assert.equal(results[0]!.filePath, 'late.md');
  });

  test('降级：failed 嵌入器返回 available:false 且不抛错', async () => {
    insertVaultRow();
    write('a.md', '盗刷');
    const embedder = stubEmbedder({ 盗刷: [1, 0, 0, 0] });
    (embedder as Embedder & { failed?: boolean }).failed = true;
    const { available, results } = await vecSearch(db, V, vaultDir, '盗刷', embedder, 10);
    assert.equal(available, false);
    assert.deepEqual(results, []);
  });

  test('降级：建库抛错 → available:false，搜索接口不炸', async () => {
    insertVaultRow();
    write('a.md', '盗刷');
    const boom: Embedder = {
      modelId: 'boom',
      async embed() { throw new Error('onnx exploded'); },
      async dispose() {},
    };
    const { available, results } = await vecSearch(db, V, vaultDir, '盗刷', boom, 10);
    assert.equal(available, false);
    assert.deepEqual(results, []);
  });

  test('降级：并发首搜共享的在途构建失败 → 等待方同样 available:false 不外抛', async () => {
    insertVaultRow();
    write('a.md', '盗刷');
    let rejectEmbed: (err: Error) => void = () => {};
    let signalStarted!: () => void;
    const embedStarted = new Promise<void>((r) => { signalStarted = r; });
    const hangBoom: Embedder = {
      modelId: 'hang-boom',
      embed() {
        // 挂起不放行：让首个搜索停在构建中段，制造「在途构建」窗口。
        // 以 embed 真正进入为同步信号（setImmediate 跳数不保证 walk 已到 embed）。
        signalStarted();
        return new Promise<Float32Array[]>((_, reject) => { rejectEmbed = reject; });
      },
      async dispose() {},
    };
    const first = vecSearch(db, V, vaultDir, '盗刷', hangBoom, 10); // 触发建库
    await embedStarted; // 此时构建已登记 in-flight 且停在 embed
    const second = vecSearch(db, V, vaultDir, '盗刷', hangBoom, 10); // 并入同一在途构建
    rejectEmbed(new Error('onnx exploded'));
    const a = await first;
    const b = await second;
    assert.equal(a.available, false);
    assert.equal(b.available, false); // 修复点：等待方此前会随在途构建一起外抛
    assert.deepEqual(b.results, []);
  });
});

// ─── createVecSide（切片② 接线：搜索侧注入的向量面）───

describe('createVecSide', () => {
  test('空表首调：available:false 立即返回（不等建库），后台建库落地后可搜', async () => {
    insertVaultRow();
    write('a.md', '盗刷语义笔记');
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    const stub = stubEmbedder({ 盗刷: [1, 0, 0, 0] });
    const gated: Embedder = {
      modelId: stub.modelId,
      embed: async (texts) => { await gate; return stub.embed(texts); },
      dispose: stub.dispose,
    };
    const side = createVecSide(db, V, vaultDir, gated);
    const first = await side.search('盗刷', 10); // 必须在建库完成前就 resolve
    assert.equal(first.available, false); // 本轮降级纯字面
    assert.deepEqual(first.results, []);
    const rowCount = (): number =>
      (db.prepare('SELECT COUNT(*) AS n FROM vault_files_vec WHERE vault_id = ?').get(V) as { n: number }).n;
    assert.equal(rowCount(), 0); // 建库仍挂在 gate 上：没有阻塞等待的痕迹

    release();
    for (let i = 0; i < 200 && rowCount() === 0; i++) {
      await new Promise((r) => setTimeout(r, 10));
    }
    assert.ok(rowCount() > 0, '后台建库应已落地');
    const second = await side.search('盗刷', 10);
    assert.equal(second.available, true);
    assert.equal(second.results[0]!.filePath, 'a.md');
  });

  test('建库失败（模型侧）：静默降级不外抛，seeded 标记防重复触发', async () => {
    insertVaultRow();
    write('a.md', '盗刷');
    let calls = 0;
    const boom: Embedder = {
      modelId: 'boom',
      async embed() { calls++; throw new Error('onnx exploded'); },
      async dispose() {},
    };
    const side = createVecSide(db, V, vaultDir, boom);
    const first = await side.search('盗刷', 10); // warmup 失败被吞
    assert.equal(first.available, false);
    // 等失败建库彻底收工（登记摘除），否则第二次调用会被 in-flight 守卫拦下，
    // 断言就依赖时序了
    for (let i = 0; i < 200 && getInflight(db, V, 'vec'); i++) {
      await new Promise((r) => setTimeout(r, 5));
    }
    const second = await side.search('盗刷', 10);
    assert.equal(second.available, false); // 模型坏：诚实降级（空表短路，不再白付查询嵌入）
    assert.deepEqual(second.results, []);
    // seeded 生效的证据：只有建库(1)次调用——若无标记，第二次搜索会再付一次
    // 建库 walk（embed 再 +1）
    assert.equal(calls, 1);
  });

  test('并发双调共享同一在途构建（建库只付一次；排队期并入方诚实降级）', async () => {
    insertVaultRow();
    write('a.md', '盗刷独一份');
    const stub = stubEmbedder({ 盗刷: [1, 0, 0, 0] });
    const side = createVecSide(db, V, vaultDir, stub);
    const [a, b] = await Promise.all([side.search('盗刷', 10), side.search('盗刷', 10)]);
    // 切片③ 队列语义：bootstrap 进队列，第二搜在排队窗口内见空表→诚实降级
    //（不再并入 in-flight——层 1 绝不等队列）；建库仍只付一次（seeded 挡重复入队）
    assert.equal(a.available, false); // 触发方：本轮降级
    assert.equal(b.available, false); // 并入方：排队窗口内诚实降级
    await queueVecBuild(async () => {}); // FIFO 哨兵：其后两库构建必然已完成
    assert.equal(stub.embedCalls, 1, '只付一次建库 embed（单文件单块）');
    // 构建完成后搜索恢复可用
    const after = await side.search('盗刷', 10);
    assert.equal(after.available, true);
    assert.equal(after.results[0]!.filePath, 'a.md');
  });

  test('seeded-但-空表：诚实报 available:false（2 字查询据此落回 LIKE 兜底）', async () => {
    insertVaultRow();
    write('a.md', '盗刷');
    let calls = 0;
    const good = stubEmbedder({ 盗刷: [1, 0, 0, 0] });
    const flaky: Embedder = {
      modelId: 'flaky',
      async embed(texts) {
        calls++;
        if (calls === 1) throw new Error('transient onnx'); // 首次建库失败（推理中抛，failed 不置位）
        return good.embed(texts);
      },
      async dispose() {},
    };
    const side = createVecSide(db, V, vaultDir, flaky);
    const first = await side.search('盗刷', 10);
    assert.equal(first.available, false); // warmup 失败降级
    await queueVecBuild(async () => {}); // FIFO 哨兵：其前已入队的构建已尝试（首嵌即抛）
    const second = await side.search('盗刷', 10);
    // 修复点：旧代码这里谎报 available:true＋空结果——2 字查询拿到空页而不是
    // 落回 LIKE。诚实降级后调用方（searchVaultFiles）会走字面兜底。
    assert.equal(second.available, false);
    assert.deepEqual(second.results, []);
    assert.equal(calls, 1); // 空表短路发生在查询嵌入之前——不再白付一次 embed
  });
});

describe('vecBuildVault 收尾清理守卫', () => {
  test('shouldStop 中途收工：跳过收尾清理，未走到的行不误删', async () => {
    insertVaultRow();
    write('a.md', '停测内容甲');
    write('c.md', '停测内容丙');
    const stub = stubEmbedder({ 停测: [1, 0, 0, 0] });
    await vecBuildVault(db, V, vaultDir, stub, { yieldEvery: 0 }); // rows: a.md, c.md
    db.prepare(
      'INSERT INTO vault_files_vec (vault_id, file_path, model, mtime, size, chunks, vector) VALUES (?,?,?,?,?,?,?)',
    ).run(V, 'ghost.md', 'stub', 1, 1, 1, Buffer.alloc(16)); // 磁盘上不存在
    const rowCount = (): number =>
      (db.prepare('SELECT COUNT(*) AS n FROM vault_files_vec WHERE vault_id = ?').get(V) as { n: number }).n;
    assert.equal(rowCount(), 3);

    // shouldStop 在第二个目录条目处翻真：seen 只含 1 个文件，walk 中途返回。
    // 旧代码会把未走到的行当「已消失」删掉（a/c/ghost 只剩 1）——关停竞态把
    // 已语义化的库整库打回空表。
    let visits = 0;
    const stopped = await vecBuildVault(db, V, vaultDir, stub, {
      yieldEvery: 0,
      shouldStop: () => ++visits > 1,
    });
    assert.equal(stopped.removed, 0); // 中途收工不清理
    assert.equal(rowCount(), 3); // a/c/ghost 全保留

    // 随后一次完整构建：ghost（磁盘已无）被正常清掉，a/c 三要素一致零重嵌
    const full = await vecBuildVault(db, V, vaultDir, stub, { yieldEvery: 0 });
    assert.equal(full.indexed, 0);
    assert.equal(full.removed, 1);
    assert.equal(rowCount(), 2);
  });
});

// ─── 切片③：进度注册表 / 本地加载判定 / 串行队列 ────────────────────────────
import { setTimeout as delay } from 'node:timers/promises';
import {
  ensureVecIndexed,
  getVecBuildProgress,
  resolveEmbedderEnv,
  queueVecBuild,
  vecSearch as vecSearchDirect,
  TransformersEmbedder,
} from '../../src/core/vault-vec.js';

describe('切片③ 建索引进度注册表', () => {
  test('vecBuildVault 后 active=false 且 processed=文件数；onProgress 递增', async () => {
    write('a.md', 'alpha 内容一');
    write('b.md', 'beta 内容二');
    write('sub/c.md', 'gamma 内容三');
    insertVaultRow();
    const seen: Array<{ processed: number; indexed: number }> = [];
    const stub = stubEmbedder({ 内容: [1, 0, 0, 0] });
    await vecBuildVault(db, V, vaultDir, stub, {
      onProgress: (p) => seen.push({ ...p }),
    });
    const prog = getVecBuildProgress(db, V);
    assert.equal(prog?.active, false);
    assert.equal(prog?.processed, 3);
    assert.equal(prog?.indexed, 3);
    assert.equal(seen.length, 3);
    for (let i = 0; i < seen.length; i++) assert.equal(seen[i]!.processed, i + 1);
  });

  test('shouldStop 提前收工 → active=false（半途不悬挂）', async () => {
    write('a.md', 'alpha');
    write('b.md', 'beta');
    write('c.md', 'gamma');
    insertVaultRow();
    let stop = false;
    await vecBuildVault(db, V, vaultDir, stubEmbedder({ 内容: [1, 0, 0, 0] }), {
      shouldStop: () => stop,
      onProgress: () => {
        stop = true; // 第一个文件处理后即停
      },
    });
    const prog = getVecBuildProgress(db, V);
    assert.equal(prog?.active, false);
    assert.ok((prog?.processed ?? 0) < 3, 'stopped early');
  });

  test('未建过库的 vault → getVecBuildProgress 返回 undefined', () => {
    assert.equal(getVecBuildProgress(db, 'never-built'), undefined);
  });
});

describe('resolveEmbedderEnv（纯函数）', () => {
  test('三态表', () => {
    assert.deepEqual(resolveEmbedderEnv(null), {
      allowLocalModels: false,
      localModelPath: undefined,
      remoteHost: 'https://hf-mirror.com',
    });
    assert.deepEqual(resolveEmbedderEnv('/models'), {
      allowLocalModels: true,
      localModelPath: '/models',
      remoteHost: 'https://hf-mirror.com',
    });
    assert.deepEqual(resolveEmbedderEnv(null, 'https://override.example'), {
      allowLocalModels: false,
      localModelPath: undefined,
      remoteHost: 'https://override.example',
    });
    assert.deepEqual(resolveEmbedderEnv('/models', 'https://override.example'), {
      allowLocalModels: true,
      localModelPath: '/models',
      remoteHost: 'https://override.example',
    });
  });
});

describe('queueVecBuild 串行队列', () => {
  test('并发任务执行区间不重叠', async () => {
    let running = 0;
    let overlap = false;
    const job = async (): Promise<void> => {
      running++;
      if (running > 1) overlap = true;
      await delay(5);
      running--;
    };
    await Promise.all([queueVecBuild(job), queueVecBuild(job), queueVecBuild(job)]);
    assert.equal(overlap, false, 'vec builds must never run concurrently');
  });

  test('任务结果与异常原样透传', async () => {
    const v = await queueVecBuild(async () => 42);
    assert.equal(v, 42);
    await assert.rejects(queueVecBuild(async () => { throw new Error('boom'); }), /boom/);
    // 失败后队列仍然可用（链不断）
    assert.equal(await queueVecBuild(async () => 'after'), 'after');
  });
});

describe('TransformersEmbedder.resetFailed', () => {
  test('置 failed 后 reset 复位', () => {
    const e = new TransformersEmbedder();
    e.failed = true;
    e.resetFailed();
    assert.equal(e.failed, false);
  });
});

describe('切片③ createVecSide bootstrap 过串行队列', () => {
  test('两库并发首搜的 bootstrap 构建不重叠（embed 不并发）', async () => {
    const dir2 = fs.mkdtempSync(path.join(os.tmpdir(), 'molio-vv2-'));
    try {
      write('a.md', '内容一盗刷');
      write('b.md', '内容二冒用');
      fs.writeFileSync(path.join(dir2, 'c.md'), '内容三保释', 'utf-8');
      insertVaultRow();
      db.prepare("INSERT INTO vaults (id, name, path, created_at) VALUES (?, 'v2', ?, ?)")
        .run('v2', dir2, Date.now());
      let running = 0;
      let overlap = false;
      const stub: Embedder = {
        modelId: 'stub',
        async embed(texts: string[]) {
          running++;
          if (running > 1) overlap = true;
          await delay(5);
          running--;
          return texts.map(() => {
            const v = new Float32Array(4);
            v[0] = 1;
            return v;
          });
        },
        async dispose() { /* noop */ },
      };
      const s1 = createVecSide(db, V, vaultDir, stub);
      const s2 = createVecSide(db, 'v2', dir2, stub);
      const [r1, r2] = await Promise.all([s1.search('盗刷', 10), s2.search('盗刷', 10)]);
      // 首搜本轮降级（fire-and-forget 语义不变）
      assert.equal(r1.available, false);
      assert.equal(r2.available, false);
      await queueVecBuild(async () => {}); // FIFO 哨兵：其前入队的两库构建必然已完成
      assert.equal(overlap, false, 'bootstrap builds must serialize via queueVecBuild');
    } finally {
      fs.rmSync(dir2, { recursive: true, force: true });
    }
  });
});

describe('切片③ 终审修复：搜索等在途构建有界', () => {
  test('在途构建超过等待界 → 搜索快速诚实降级（不陪跑整段构建）', async () => {
    write('big.md', '内容盗刷大文件一');
    write('big2.md', '内容盗刷大文件二');
    insertVaultRow();
    let release: () => void = () => {};
    const gate = new Promise<void>((r) => { release = r; });
    const gated: Embedder = {
      modelId: 'gated',
      async embed(texts: string[]) {
        await gate; // 构建被卡住 → in-flight 长时间不结束
        const out: Float32Array[] = texts.map(() => {
          const v = new Float32Array(4);
          v[0] = 1;
          return v;
        });
        return out;
      },
      async dispose() { /* noop */ },
    };
    const building = ensureVecIndexed(db, V, vaultDir, gated);
    void building.catch(() => {});
    for (let i = 0; i < 200 && !getInflight(db, V, 'vec'); i++) {
      await delay(5);
    }
    assert.ok(getInflight(db, V, 'vec'), 'build registered');
    // 搜索路径撞上在途长构建：必须快速降级，而不是 await 到构建结束
    const t0 = Date.now();
    const blocked = delay(3000).then(() => {
      throw new Error('search blocked >3s awaiting in-flight build');
    });
    const r = await Promise.race([vecSearchDirect(db, V, vaultDir, '盗刷', gated, 10), blocked]);
    const elapsed = Date.now() - t0;
    assert.equal(r.available, false);
    assert.deepEqual(r.results, []);
    assert.ok(elapsed < 1500, `search must degrade fast, took ${elapsed}ms`);
    release();
    await building.catch(() => {});
  });
});
