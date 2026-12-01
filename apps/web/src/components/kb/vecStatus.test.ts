/**
 * VecStatusChip 的纯映射单测（切片③）。状态→文案/形态的映射表全枚举；
 * 组件本体只做轮询与渲染，逻辑集中在 vecStatus.ts。
 * 文案红线：全「向量」词族，任何 label 不出现「语义」二字。
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { vecStatusView, type VecPreloadStatusResponse } from './vecStatus.ts';

const base: VecPreloadStatusResponse = { state: 'idle' };

describe('vecStatusView 状态映射', () => {
  it('disabled/dismissed/idle → hidden（不渲染任何 DOM）', () => {
    for (const state of ['disabled', 'dismissed', 'idle'] as const) {
      const v = vecStatusView({ ...base, state });
      assert.equal(v.kind, 'hidden', state);
    }
  });

  it('downloading → download＋百分比取整', () => {
    const v = vecStatusView({ ...base, state: 'downloading', progress: 62.4, message: '下载向量模型 tokenizer.json (2/4)' });
    assert.deepEqual(v, {
      kind: 'download',
      label: '向量模型下载中',
      pct: 62,
      detail: '下载向量模型 tokenizer.json (2/4)',
    });
  });

  it('downloading 无 progress → pct 缺省', () => {
    const v = vecStatusView({ ...base, state: 'downloading' });
    assert.equal(v.kind, 'download');
    assert.equal(v.pct, undefined);
  });

  it('failed → failed＋错误详情', () => {
    const v = vecStatusView({ ...base, state: 'failed', error: '全部镜像失败 — modelscope: HTTP 500' });
    assert.equal(v.kind, 'failed');
    assert.equal(v.label, '向量模型下载失败');
    assert.equal(v.detail, '全部镜像失败 — modelscope: HTTP 500');
  });

  it('ready＋index 缺省/pending/done → ready（静默小标）', () => {
    for (const index of [undefined, { state: 'pending' as const }, { state: 'done' as const }]) {
      const v = vecStatusView({ ...base, state: 'ready', index });
      assert.equal(v.kind, 'ready', JSON.stringify(index));
      assert.equal(v.label, '向量检索就绪');
    }
  });

  it('ready＋building → index＋N/M（total null 只显 N）', () => {
    const v1 = vecStatusView({ ...base, state: 'ready', index: { state: 'building', processed: 34, indexed: 30, total: 211 } });
    assert.equal(v1.kind, 'index');
    assert.equal(v1.label, '建向量索引中 34/211');
    const v2 = vecStatusView({ ...base, state: 'ready', index: { state: 'building', processed: 5, indexed: 5, total: null } });
    assert.equal(v2.kind, 'index');
    assert.equal(v2.label, '建向量索引中 5');
  });

  it('downloading＋index 并存 → 下载优先（建索引还没开始）', () => {
    const v = vecStatusView({ ...base, state: 'downloading', progress: 10, index: { state: 'building', processed: 1, total: 5 } });
    assert.equal(v.kind, 'download');
  });

  it('文案红线：任何 label 不出现「语义」', () => {
    const views = [
      vecStatusView({ ...base, state: 'downloading', progress: 1 }),
      vecStatusView({ ...base, state: 'ready' }),
      vecStatusView({ ...base, state: 'ready', index: { state: 'building', processed: 1, total: 2 } }),
      vecStatusView({ ...base, state: 'failed', error: 'x' }),
    ];
    for (const v of views) assert.ok(!v.label.includes('语义'), v.label);
  });
});
