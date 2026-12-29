import { it } from 'node:test';
import assert from 'node:assert/strict';
import { distance, resizeLeg, rightMetrics, type Point } from '../src/utils/planeGeometry.ts';
import { areaFrame, areaSquares, nextTrial, readTrial, trialMarker } from '../src/utils/triangleExperiment.ts';

const initial: Point[] = [[2, -1.5], [-2, 1.5], [-2, -1.5]];

it('builds three exterior squares at the same scale for all four orientations', () => {
  for (const sx of [1, -1]) for (const sy of [1, -1]) {
    const points: Point[] = [[3.4 * sx, 0], [0, 4.1 * sy], [0, 0]];
    const squares = areaSquares(points);
    assert.deepEqual(squares.map(s => s.area), [16.81, 11.56, 28.37]);
    const frame = areaFrame(squares, initial, true);
    for (const [i, { vertices, area }] of squares.entries()) {
      const [u, v, , w] = vertices;
      const side = (p: Point) => (v[0] - u[0]) * (p[1] - u[1]) - (v[1] - u[1]) * (p[0] - u[0]);
      assert.ok(side(w) * side(points[i]) < 0);
      assert.ok(Math.abs(Math.abs(side(w)) - area) < 1e-10);
      vertices.forEach((p, j) => {
        assert.ok(Math.abs(distance(p, vertices[(j + 1) % 4]) ** 2 - area) < 1e-10);
        assert.ok(Math.abs(p[0] - frame.x) < frame.size / 2 && Math.abs(p[1] - frame.y) < frame.size / 2);
      });
    }
  }
});

it('predicts an attainable change from the live figure, including tenths and the minimum length', () => {
  const trial = nextTrial(initial)!;
  assert.equal(trial.leg, 'b');
  assert.deepEqual([trial.before, trial.after, trial.delta], [25, 18, -7]);
  assert.equal(rightMetrics(trial.next).b, 3);
  assert.equal(nextTrial(resizeLeg(initial, 1, 4.1))!.delta, -7.2);
  assert.equal(nextTrial([[1, 0], [0, 1], [0, 0]])!.delta, 3);
  assert.equal(nextTrial([[8, 0], [7, 1], [7, 0]])!.leg, 'a');
  assert.equal(nextTrial(trial.next)!.delta, 7);
  assert.equal(nextTrial([[8, 4], [7, 5], [7, 4]]), null);
});

it('round-trips only two bounded right triangles at the beginning of a note', () => {
  const changed = resizeLeg(initial, 0, 3);
  const line = trialMarker(initial, changed);
  assert.deepEqual(readTrial(line + '\r\n\r\n# heading'), { initial, points: changed, key: line });
  for (const text of ['# unrelated\n' + line, line.replace('v1', 'v2'), line + ' extra',
    trialMarker([], initial), trialMarker(initial, [[1, 1], [2, 2], [0, 0]]),
    line.replace('[[[', '[bad'), line.replace('[[[', ' '.repeat(512) + '[[[')]) {
    assert.equal(readTrial(text), null);
  }
});
