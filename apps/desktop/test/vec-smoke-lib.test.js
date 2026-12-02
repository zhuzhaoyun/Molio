/**
 * vec-smoke 纯逻辑单测（切片④）：daemon /api/vec-preload/status 的 JSON →
 * 冒烟阶段判定。IO 编排在 scripts/vec-smoke.mjs，这里钉判定表——
 * 任何分支改语义必须先红这里。
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { vecSmokeVerdict, sleepReady, indexDone } from '../scripts/lib/vec-smoke-lib.mjs';

describe('vecSmokeVerdict：状态 JSON → 冒烟阶段', () => {
  it('下载中 → downloading（带进度，四舍五入）', () => {
    assert.deepEqual(vecSmokeVerdict({ state: 'downloading', progress: 42.4 }), { phase: 'downloading', detail: '42%' });
  });

  it('下载中无进度 → downloading（无 detail）', () => {
    assert.deepEqual(vecSmokeVerdict({ state: 'downloading' }), { phase: 'downloading' });
  });

  it('idle（自启前瞬态）→ waiting', () => {
    assert.deepEqual(vecSmokeVerdict({ state: 'idle' }), { phase: 'waiting' });
  });

  it('failed → failed（terminal）', () => {
    assert.deepEqual(
      vecSmokeVerdict({ state: 'failed', error: 'ECONNRESET' }),
      { phase: 'failed', detail: 'ECONNRESET' }
    );
  });

  it('disabled（环境闸）→ disabled', () => {
    assert.deepEqual(vecSmokeVerdict({ state: 'disabled' }), { phase: 'disabled' });
  });

  it('dismissed → dismissed（冒烟不该遇到，遇到即失败）', () => {
    assert.deepEqual(vecSmokeVerdict({ state: 'dismissed' }), { phase: 'dismissed' });
  });

  it('ready 且索引未建 → index-pending', () => {
    assert.deepEqual(vecSmokeVerdict({ state: 'ready' }), { phase: 'index-pending' });
    assert.deepEqual(
      vecSmokeVerdict({ state: 'ready', index: { state: 'pending' } }),
      { phase: 'index-pending' }
    );
  });

  it('ready 且建索引中 → indexing（带 N/M）', () => {
    assert.deepEqual(
      vecSmokeVerdict({ state: 'ready', index: { state: 'building', processed: 3, total: 10 } }),
      { phase: 'indexing', detail: '3/10' }
    );
    assert.deepEqual(
      vecSmokeVerdict({ state: 'ready', index: { state: 'building', processed: 3 } }),
      { phase: 'indexing', detail: '3/?' }
    );
  });

  it('ready 且 done 且 processed>=1 → ready（冒烟完成态）', () => {
    assert.deepEqual(
      vecSmokeVerdict({ state: 'ready', index: { state: 'done', processed: 7, total: 7 } }),
      { phase: 'ready' }
    );
  });

  it('ready 且 done 但 processed=0 → index-empty（样例库没进来，失败）', () => {
    assert.deepEqual(
      vecSmokeVerdict({ state: 'ready', index: { state: 'done', processed: 0, total: 0 } }),
      { phase: 'index-empty' }
    );
  });

  it('null/畸形输入 → waiting（不崩，继续轮询）', () => {
    assert.deepEqual(vecSmokeVerdict(null), { phase: 'waiting' });
    assert.deepEqual(vecSmokeVerdict({}), { phase: 'waiting' });
  });
});

describe('sleepReady / indexDone：轮询收敛谓词', () => {
  it('sleepReady 只认 state===ready', () => {
    assert.equal(sleepReady({ state: 'ready' }), true);
    assert.equal(sleepReady({ state: 'downloading' }), false);
    assert.equal(sleepReady(null), false);
  });

  it('indexDone 认 done 且 processed>=1（0 或缺 index 都不算）', () => {
    assert.equal(indexDone({ state: 'ready', index: { state: 'done', processed: 1 } }), true);
    assert.equal(indexDone({ state: 'ready', index: { state: 'done', processed: 0 } }), false);
    assert.equal(indexDone({ state: 'ready', index: { state: 'building', processed: 5 } }), false);
    assert.equal(indexDone({ state: 'ready' }), false);
    assert.equal(indexDone(null), false);
  });
});
