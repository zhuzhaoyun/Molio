import { it } from 'node:test';
import assert from 'node:assert/strict';
import { parseRuleSandbox } from '../src/utils/ruleSandbox.ts';
import { circleMetrics, movePoint, resizeLeg, rightMetrics, triangleMetrics, type Point } from '../src/utils/planeGeometry.ts';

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

const right: Point[] = [[2, -1.5], [-2, 1.5], [-2, -1.5]];

it('only locks a sourced right-triangle with AC horizontal and BC vertical at C', () => {
  const accepts = (points: unknown, sources = block.sources) =>
    parseRuleSandbox(JSON.stringify({ ...block, shape: 'right-triangle', points, sources })).ok;
  assert.ok(accepts(right));
  assert.ok(accepts([[-6, 2.5], [6, -2.5], [6, 2.5]]));
  assert.ok(!accepts(right, []));
  for (const invalid of [
    block.points, [[1, 1], [-1, 1], [0, 0]], [[4, 0], [0, 3.01], [0, 0]],
    [[4, 0], [0, 0], [0, 0]], [[4, 0], [0, 0.5], [0, 0]], [[9, 0], [0, 3], [0, 0]],
  ]) assert.equal(accepts(invalid), false);
});

it('projects pointer drags onto each leg and clamps the corner without changing lengths', () => {
  const wider = movePoint('right-triangle', right, 0, [3.08, 5]);
  assert.deepEqual(wider, [[3.1, -1.5], [-2, 1.5], [-2, -1.5]]);
  const taller = movePoint('right-triangle', wider, 1, [6, 4.5]);
  assert.deepEqual(taller[1], [-2, 4.5]);
  assert.deepEqual(movePoint('right-triangle', taller, 2, [100, 100]), [[8, -1], [2.9, 5], [2.9, -1]]);
  assert.deepEqual(movePoint('right-triangle', right, 0, [-9, 0])[0], [-1, -1.5]);
  assert.deepEqual(movePoint('right-triangle', right, 1, [0, -8])[1], [-2, -.5]);
  assert.deepEqual(right, [[2, -1.5], [-2, 1.5], [-2, -1.5]]);
});

it('checks actual squares before rounding, including decimal legs and irrational hypotenuses', () => {
  assert.deepEqual(rightMetrics(right), { a: 3, b: 4, c: 5, a2: 9, b2: 16, c2: 25, equal: true });
  const small = resizeLeg(resizeLeg(right, 0, 1.1), 1, 1.2);
  const result = rightMetrics(small);
  assert.equal(result.c2, 2.65);
  assert.equal(result.a2, 1.44);
  assert.equal(result.b2, 1.21);
  assert.equal(result.equal, true);
  assert.equal(rightMetrics(block.points as Point[]).equal, false);
});

it('keeps reflected right triangles square at both board edges', () => {
  let points: Point[] = [[-6, 2.5], [6, -2.5], [6, 2.5]];
  assert.equal(rightMetrics(points).c, 13);
  for (const target of [[-100, -100], [100, 100], [0, 0], [.1, -.1]] as Point[]) {
    for (const index of [2, 0, 1]) {
      points = movePoint('right-triangle', points, index, target);
      const m = rightMetrics(points);
      assert.ok(m.equal && m.a >= 1 && m.b >= 1);
      assert.ok(points.every(([x, y]) => Math.abs(x) <= 8 && Math.abs(y) <= 5));
      assert.ok(points[0][0] < points[2][0] && points[1][1] < points[2][1]);
    }
  }
});

it('snaps corner motion once so half-step rounding cannot change a leg', () => {
  const points: Point[] = [[3, -1.5], [-2, 2.6], [-2, -1.5]];
  for (let n = -99; n <= 99; n++) {
    const target = n / 20;
    const moved = movePoint('right-triangle', points, 2, [target, -target]);
    assert.deepEqual(rightMetrics(moved), rightMetrics(points));
  }
});
