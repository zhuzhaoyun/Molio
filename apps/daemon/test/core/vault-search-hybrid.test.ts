/**
 * 检索三期切片②：加权 RRF 融合（k=60，w_fts=2 : w_vec=1）纯函数单测。
 * 拍板依据：E2 L@5=60%/L@50=100%（目标页被「顺带提到」压出前五，需双榜同 hit
 * 上浮对冲）＋字面保底的数学界（FTS 前 61 名严格不被纯语义挤出）。
 * 纯函数不碰 db/文件系统——融合语义与 IO 解耦，IO 语义在 Task 2 的集成测试。
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { rrfMerge } from '../../src/core/vault-search.js';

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
