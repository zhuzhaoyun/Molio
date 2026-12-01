/**
 * 检索三期切片②：加权 RRF 融合（k=60，w_fts=2 : w_vec=1）。
 * 纯函数不碰 db/文件系统；searchVaultFiles 集成测试注入 fake VecSide
 * （纯对象，不需要 embedder）—— seam 即接口本身。
 * 拍板依据：E2 L@5=60%/L@50=100%（目标页被「顺带提到」压出前五，需双榜同 hit
 * 上浮对冲）＋字面保底的数学界（FTS 前 61 名严格不被纯语义挤出）。
 */
import { test, describe, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { openDatabase } from '../../src/core/db.js';
import { rrfMerge, searchVaultFiles, DEEP_N, type VecSide } from '../../src/core/vault-search.js';
import type { VecSearchResult } from '../../src/core/vault-vec.js';

type FtsRow = { file_path: string; snip: string };
type VecRow = { filePath: string };

const fts = (names: string[]): FtsRow[] => names.map((n) => ({ file_path: n, snip: `snip-${n}` }));
const vec = (names: string[]): VecRow[] => names.map((n) => ({ filePath: n }));

describe('rrfMerge（k=60，w_fts=2 : w_vec=1）', () => {
  test('纯 fts 榜：顺序保持，全部标 fts、snip 透传', () => {
    const merged = rrfMerge(fts(['a.md', 'b.md', 'c.md']), vec([]));
    assert.deepEqual(
      merged.map((r) => r.file_path),
      ['a.md', 'b.md', 'c.md'],
    );
    assert.ok(merged.every((r) => r.source === 'fts'));
    assert.equal(merged[0]!.snip, 'snip-a.md');
  });

  test('双榜同 hit 上浮：fts 第 7 名＋vec 第 1 名 → 压过纯 fts 第 1 名与纯 vec 第 2 名', () => {
    // hero：fts i=6 → 2/67≈0.02985，vec j=0 → 1/61≈0.01639，合计 ≈0.04624
    // 纯 fts i=0 → 2/61≈0.03279；纯 vec j=1 → 1/62≈0.01613
    const merged = rrfMerge(fts(['x1', 'x2', 'x3', 'x4', 'x5', 'x6', 'hero']), vec(['hero', 'other']));
    assert.equal(merged[0]!.file_path, 'hero');
    assert.equal(merged[0]!.source, 'hybrid');
    assert.equal(merged[merged.length - 1]!.file_path, 'other'); // 纯 vec#2 沉底
    assert.equal(merged[merged.length - 1]!.source, 'vec');
    assert.equal(merged[merged.length - 1]!.snip, null); // vec-only 无 snippet，调用方补
  });

  test('字面保底界：fts 第 61 名（i=60）严格排在纯 vec 第 1 名之前', () => {
    const names = Array.from({ length: 61 }, (_, i) => `f${String(i).padStart(2, '0')}.md`);
    const merged = rrfMerge(fts(names), vec(['v.md']));
    const heroIdx = merged.findIndex((r) => r.file_path === 'f60.md');
    const vIdx = merged.findIndex((r) => r.file_path === 'v.md');
    assert.ok(heroIdx < vIdx, `fts#61 (idx ${heroIdx}) 必须在 vec#1 (idx ${vIdx}) 之前`);
    assert.equal(merged[60]!.file_path, 'f60.md'); // 61 个 fts 全部在 vec 前
  });

  test('tie-break：fts 第 62 名（i=61）与 vec 第 1 名同分，fts 侧在前', () => {
    // 2/(60+61+1)=1/61，与 vec#0 精确同分——排序必须可判定：fts 榜靠前者在前
    const names = Array.from({ length: 62 }, (_, i) => `f${String(i).padStart(2, '0')}.md`);
    const merged = rrfMerge(fts(names), vec(['v.md']));
    const heroIdx = merged.findIndex((r) => r.file_path === 'f61.md');
    const vIdx = merged.findIndex((r) => r.file_path === 'v.md');
    assert.ok(heroIdx < vIdx, `同分时 fts i=61 (idx ${heroIdx}) 必须在 vec#0 (idx ${vIdx}) 之前`);
  });
});

// ─── searchVaultFiles 集成（fake VecSide 注入）───

let vaultDir: string;
let db: ReturnType<typeof openDatabase>;
const V = 'vault-h';

beforeEach(() => {
  vaultDir = fs.mkdtempSync(path.join(os.tmpdir(), 'molio-hy-'));
  db = openDatabase(fs.mkdtempSync(path.join(os.tmpdir(), 'molio-hy-db-')));
  db.prepare("INSERT INTO vaults (id, name, path, created_at) VALUES (?, 'h', ?, ?)").run(V, vaultDir, Date.now());
});
function write(rel: string, content: string): void {
  const abs = path.join(vaultDir, rel);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, content, 'utf-8');
}
/** fake VecSide：确定性返回，不碰 embedder。score 与 VecSearchResult 形状对齐
 * （融合只按名次计分，score 不参与）。 */
function fakeVec(results: Array<{ filePath: string; score?: number }>, available = true, boom = false): VecSide {
  return {
    async search(_q: string, _n: number): Promise<VecSearchResult> {
      if (boom) throw new Error('onnx exploded');
      return { available, results: results.map((r) => ({ filePath: r.filePath, score: r.score ?? 0 })) };
    },
  };
}

describe('searchVaultFiles × VecSide 融合', () => {
  test('≥3 字融合：双榜 hit 上浮第一、vec-only 注入、source 三值正确', async () => {
    for (let i = 0; i < 10; i++) write(`d${i}.md`, `防卫限度案例第${i}篇`);
    write('sem1.md', '语义头部：向量才有的邻居页，不含查询短语');
    const base = await searchVaultFiles(db, V, vaultDir, '防卫限度', 20);
    assert.equal(base.results.length, 10);
    const second = base.results[1]!.filePath;

    const merged = await searchVaultFiles(db, V, vaultDir, '防卫限度', 20, {
      vec: fakeVec([{ filePath: 'sem1.md' }, { filePath: second }]),
    });
    // second：fts i=1 (2/62) ＋ vec j=1 (1/62) = 3/62 ≈ 0.0484 > fts#1 的 2/61 ≈ 0.0328 → 第一
    assert.equal(merged.results[0]!.filePath, second);
    assert.equal(merged.results[0]!.source, 'hybrid');
    const sem = merged.results.find((r) => r.filePath === 'sem1.md');
    assert.ok(sem, 'vec-only 条目必须进结果');
    assert.equal(sem!.source, 'vec');
    assert.ok(merged.results.every((r) => ['fts', 'vec', 'hybrid'].includes(r.source!)));
  });

  test('降级：available:false → 与无 vec 逐字段同序，仅统一标 fts', async () => {
    write('a.md', '防卫限度甲');
    write('b.md', '防卫限度乙');
    const base = await searchVaultFiles(db, V, vaultDir, '防卫限度', 20);
    const degraded = await searchVaultFiles(db, V, vaultDir, '防卫限度', 20, { vec: fakeVec([], false) });
    assert.deepEqual(degraded.results.map((r) => r.filePath), base.results.map((r) => r.filePath));
    assert.deepEqual(degraded.results.map((r) => r.snippet), base.results.map((r) => r.snippet));
    assert.equal(degraded.truncated, base.truncated);
    assert.ok(degraded.results.every((r) => r.source === 'fts'));
  });

  test('2 字查询 vec 可用 → 纯向量结果，LIKE 路径不执行', async () => {
    write('a.md', '盗刷案例笔记'); // LIKE 会按 file_path 序返回它
    write('zz.md', '语义上讲盗刷的页面，无字面命中');
    const vecOnly = await searchVaultFiles(db, V, vaultDir, '盗刷', 20, {
      vec: fakeVec([{ filePath: 'zz.md' }]),
    });
    assert.deepEqual(vecOnly.results.map((r) => r.filePath), ['zz.md']);
    assert.equal(vecOnly.results[0]!.source, 'vec');
  });

  test('2 字查询 vec 不可用 → LIKE 兜底原样（今天行为）', async () => {
    write('a.md', '盗刷案例笔记，盗刷在开头三十字内可高亮');
    const like = await searchVaultFiles(db, V, vaultDir, '盗刷', 20, { vec: fakeVec([], false) });
    assert.equal(like.results[0]!.filePath, 'a.md');
    assert.equal(like.results[0]!.source, 'fts');
    assert.ok(like.results[0]!.snippet.includes('盗刷'), 'LIKE ±30 snippet 语义保持');
  });

  test('vec-only 指向已删文件 → 存在性校验剔除，不留死链', async () => {
    write('alive.md', '防卫限度正文');
    write('ghost.md', '即将被删');
    const base = await searchVaultFiles(db, V, vaultDir, '防卫限度', 20);
    fs.rmSync(path.join(vaultDir, 'ghost.md'));
    const merged = await searchVaultFiles(db, V, vaultDir, '防卫限度', 20, {
      vec: fakeVec([{ filePath: 'ghost.md' }]),
    });
    assert.ok(!merged.results.some((r) => r.filePath === 'ghost.md'), '死链必须被剔除');
    assert.ok(merged.results.some((r) => r.filePath === 'alive.md'));
    assert.equal(merged.results.length, base.results.length);
  });

  test('vec-only 的 snippet 从 fts content 头 60 字补出', async () => {
    write('alive.md', '防卫限度正文');
    write('sem1.md', '向量检索语义头部，开头六十字之内应该出现这段文字，供断言比对用');
    await searchVaultFiles(db, V, vaultDir, '防卫限度', 20);
    const merged = await searchVaultFiles(db, V, vaultDir, '防卫限度', 20, {
      vec: fakeVec([{ filePath: 'sem1.md' }]),
    });
    const sem = merged.results.find((r) => r.filePath === 'sem1.md');
    assert.ok(sem!.snippet.startsWith('向量检索语义头部'), `实际 snippet: ${sem!.snippet}`);
  });

  test('truncated：fts 原始命中超 limit，或 vec 榜打满 DEEP_N，都报 true', async () => {
    for (let i = 0; i < 10; i++) write(`t${i}.md`, `防卫限度第${i}篇`);
    const a = await searchVaultFiles(db, V, vaultDir, '防卫限度', 5, { vec: fakeVec([], false) });
    assert.equal(a.truncated, true); // matched 10 > limit 5
    assert.equal(DEEP_N, 50);

    write('solo.md', '孤篇防卫限度');
    const b = await searchVaultFiles(db, V, vaultDir, '防卫限度', 20, {
      vec: fakeVec(Array.from({ length: DEEP_N }, (_, i) => ({ filePath: `v${i}.md` }))),
    });
    assert.equal(b.truncated, true); // vec 榜 50 条 = 打满深窗
  });

  test('不传 opts.vec → 无 source 字段（向后兼容逐字节钉）', async () => {
    write('a.md', '防卫限度正文');
    const base = await searchVaultFiles(db, V, vaultDir, '防卫限度', 20);
    assert.equal(base.results.length, 1);
    assert.ok(!('source' in base.results[0]!), 'legacy 形状不得带 source');
  });

  test('vec side 抛错 → 不外抛，退纯字面', async () => {
    write('a.md', '防卫限度正文');
    const res = await searchVaultFiles(db, V, vaultDir, '防卫限度', 20, { vec: fakeVec([], true, true) });
    assert.equal(res.results[0]!.filePath, 'a.md');
    assert.equal(res.results[0]!.source, 'fts');
  });

  test('2 字 vec 可用：LIKE 与惰性校验都不执行（陈旧影子表不被重索引）', async () => {
    write('a.md', '盗刷初始内容');
    await searchVaultFiles(db, V, vaultDir, '盗刷', 20); // 建索引，影子表记下 a.md
    write('a.md', '盗刷外部改写后的明显更长的内容版本，size 必然不同'); // 影子表变陈旧
    write('zz.md', '语义上讲盗刷的页面，无字面命中');
    const r = await searchVaultFiles(db, V, vaultDir, '盗刷', 20, {
      vec: fakeVec([{ filePath: 'zz.md' }]),
    });
    assert.deepEqual(r.results.map((x) => x.filePath), ['zz.md']); // 向量路生效
    // 若 LIKE 路径执行过，惰性校验会重索引 a.md → 影子表与磁盘一致；
    // 拍板①要求这条路径根本不跑 LIKE → 影子表保持陈旧
    const shadow = db.prepare('SELECT size FROM vault_files_state WHERE vault_id = ? AND file_path = ?')
      .get(V, 'a.md') as { size: number };
    const stat = fs.statSync(path.join(vaultDir, 'a.md'));
    assert.notEqual(shadow.size, stat.size);
  });

  test('truncated：合并并集超 limit 也报 true（两窗都没打满的中库）', async () => {
    for (let i = 0; i < 4; i++) write(`h${i}.md`, `防卫限度命中第${i}`);
    write('s1.md', '语义邻居一（无短语）');
    write('s2.md', '语义邻居二（无短语）');
    await searchVaultFiles(db, V, vaultDir, '防卫限度', 20); // 建 fts
    const merged = await searchVaultFiles(db, V, vaultDir, '防卫限度', 5, {
      vec: fakeVec([{ filePath: 'h0.md' }, { filePath: 'h1.md' }, { filePath: 's1.md' }, { filePath: 's2.md' }]),
    });
    // 并集 6 > limit 5：matched 4≤5、vec 4<50 都不触发——唯一诚实的信号是并集
    assert.equal(merged.truncated, true);
    assert.equal(merged.results.length, 5);
  });

  test('truncated：limit > 深窗（API 上限 100）时 matched 判定仍成立', async () => {
    for (let i = 0; i < 70; i++) write(`w${String(i).padStart(2, '0')}.md`, `批量第${i}篇防卫限度`);
    const res = await searchVaultFiles(db, V, vaultDir, '防卫限度', 60, { vec: fakeVec([], false) });
    assert.equal(res.results.length, 60);
    // 旧：fetchN 固定 50 → matched 50 → 50>60 永假（谎报没截断）
    assert.equal(res.truncated, true);
  });
});
