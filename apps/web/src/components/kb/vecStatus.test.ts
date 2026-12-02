/**
 * vecHintView 纯映射单测（切片③ 定稿形态）。状态→空结果提示的映射全枚举；
 * 组件本体（轮询/按钮）只做薄渲染，逻辑集中在此。
 * 文案红线：任何 text 不出现「语义」二字。
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { vecHintView, type VecPreloadStatusResponse } from './vecStatus.ts';

const base: VecPreloadStatusResponse = { state: 'ready' };

describe('vecHintView 空结果提示映射', () => {
  it('ready+done / disabled / idle → none（真没结果或未到时机，不打扰）', () => {
    for (const s of [
      { ...base },
      { ...base, index: { state: 'done' as const } },
      { ...base, state: 'disabled' as const },
      { ...base, state: 'idle' as const },
    ]) {
      assert.equal(vecHintView(s).kind, 'none', JSON.stringify(s));
    }
  });

  it('downloading → progress＋百分比取整＋跳过动作', () => {
    const v = vecHintView({ ...base, state: 'downloading', progress: 62.4 });
    assert.equal(v.kind, 'progress');
    assert.equal(v.text, '向量检索准备中（62%），完成后可按意思匹配');
    assert.equal(v.action, 'skip');
  });

  it('downloading 无 progress → 文案不带百分比段', () => {
    const v = vecHintView({ ...base, state: 'downloading' });
    assert.equal(v.text, '向量检索准备中，完成后可按意思匹配');
  });

  it('ready＋building → progress＋N/M（total null 只显 N）', () => {
    const v1 = vecHintView({ ...base, index: { state: 'building', processed: 34, total: 237 } });
    assert.equal(v1.text, '向量索引建立中 34/237，稍后再试');
    const v2 = vecHintView({ ...base, index: { state: 'building', processed: 5, total: null } });
    assert.equal(v2.text, '向量索引建立中 5，稍后再试');
  });

  it('failed → action＋retry', () => {
    const v = vecHintView({ ...base, state: 'failed', error: '全部镜像失败' });
    assert.deepEqual(v, { kind: 'action', text: '向量模型下载失败', action: 'retry' });
  });

  it('dismissed → action＋enable（说清代价）', () => {
    const v = vecHintView({ ...base, state: 'dismissed' });
    assert.deepEqual(v, { kind: 'action', text: '向量检索未启用（当前仅字面匹配）', action: 'enable' });
  });

  it('文案红线：任何 text 不出现「语义」', () => {
    const views = [
      vecHintView({ ...base, state: 'downloading', progress: 1 }),
      vecHintView({ ...base, index: { state: 'building', processed: 1, total: 2 } }),
      vecHintView({ ...base, state: 'failed' }),
      vecHintView({ ...base, state: 'dismissed' }),
    ];
    for (const v of views) assert.ok(!v.text.includes('语义'), v.text);
  });
});
