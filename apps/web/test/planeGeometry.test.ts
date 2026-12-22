import { it } from 'node:test';
import assert from 'node:assert/strict';
import { parseRuleSandbox } from '../src/utils/ruleSandbox.ts';
import { circleMetrics, movePoint, triangleMetrics, type Point } from '../src/utils/planeGeometry.ts';

const block = {
  version: 1, kind: 'rule-sandbox', template: 'plane-geometry', title: '三角形面积',
  shape: 'triangle', points: [[0, 0], [4, 0], [0, 3]], sources: [{ path: 'wiki/三角形.md' }],
};

it('requires a sourced, visible, non-degenerate initial construction', () => {
  const accepts = (patch: object) => parseRuleSandbox(JSON.stringify({ ...block, ...patch })).ok;
  assert.ok(accepts({}));
  assert.ok(accepts({ shape: 'circle', points: [[-1, 1], [2, 1]] }));
  for (const patch of [
    { shape: 'square' }, { sources: [] }, { points: null }, { points: [[0, 0], [1, 0]] },
    { points: [[0, 0], [0, 0], [0, 3]] }, { points: [[0, 0], [1, 1], [2, 2]] },
    { points: [[0, 0], [9, 0], [1, 1]] }, { points: [[0, 0], ['x+1', 1], [1, 1]] },
    { shape: 'circle', points: [[0, 0], [0, 0]] }, { shape: 'circle', points: [[6, 0], [3, 0]] },
  ]) assert.equal(accepts(patch), false, JSON.stringify(patch));
});

it('handles exterior altitudes, collinearity, reversal and coincident drag targets', () => {
  const abc: Point[] = [[0, 0], [4, 0], [0, 3]];
  const m = triangleMetrics(abc);
  assert.equal(m.area, 6);
  assert.equal(m.angles![0], 90);
  assert.equal(m.angles!.reduce((a, b) => a + b), 180);
  const outside = triangleMetrics(movePoint('triangle', abc, 2, [6, -3]));
  assert.deepEqual(outside.foot, [6, 0]);
  assert.deepEqual(outside.extension, [4, 0]);
  assert.equal(outside.area, 6);
  assert.equal(triangleMetrics(movePoint('triangle', abc, 2, [2, 0])).angles, null);
  assert.equal(movePoint('triangle', abc, 2, [0, 0]), abc);
  assert.deepEqual(movePoint('triangle', abc, 1, [100, -100])[1], [8, -5]);
});

it('translates a circle without resizing it and keeps the entire disk in bounds', () => {
  const op: Point[] = [[0, 0], [3, 0]];
  const moved = movePoint('circle', op, 0, [10, 10]);
  assert.deepEqual(moved, [[5, 2], [8, 2]]);
  assert.deepEqual(circleMetrics(moved), circleMetrics(op));
  assert.equal(circleMetrics(op).area, 9 * Math.PI);
  assert.equal(circleMetrics(movePoint('circle', op, 1, [7, 0])).radius, 5);
  assert.equal(movePoint('circle', op, 1, [0, 0]), op);
});

it('rounds the displayed angles together to preserve 180° and orients the right-angle marker towards C', () => {
  const oblique = triangleMetrics([[-4, -2], [4, -2], [-.1, 1.8]]);
  assert.equal(oblique.angles!.reduce((total, a) => total + Math.round(a * 100), 0), 18000);
  const vertical = triangleMetrics([[0, 4], [0, -4], [3, 1]]);
  assert.ok(vertical.marker![1][0] > 0);
  assert.ok(vertical.marker![1][1] < 1);
});
