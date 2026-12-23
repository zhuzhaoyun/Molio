import { it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { parseRuleSandbox, snapSandboxValue } from '../src/utils/ruleSandbox.ts';
import { analyzeCurve, coefficientControls, curvePath, landmark } from '../src/utils/sandboxGeometry.ts';

const sample = {
  version: 1, kind: 'rule-sandbox', title: '交点', template: 'geometry-2d',
  xRange: [-1, 7], yRange: [-4, 10], vars: { a: 1, b: -6, c: 'c' },
  params: [{ id: 'c', label: '常数', min: 5, max: 15, value: 8, step: 1 }],
  sources: [{ path: 'wiki/函数.md' }],
};

it('accepts only bounded plots with sources and connected controls', () => {
  const accepts = (patch: object) => parseRuleSandbox(JSON.stringify({ ...sample, ...patch })).ok;
  assert.ok(accepts({}));
  for (const bad of [
    { sources: [] }, { xRange: [0, 0] }, { yRange: [-1, 1e50] }, { params: [] },
    { vars: { a: 1, b: 2, c: 'unknown' } }, { vars: { a: 1, b: 2, c: 1 } },
    { vars: { a: 'c * 2', b: 2, c: 'c' } }, { vars: { a: 1e80, b: 0, c: 'c' } },
    { params: [...sample.params, ...sample.params] }, { vars: null },
  ]) assert.equal(accepts(bad), false, JSON.stringify(bad));
});

it('bundled examples stay renderable', () => {
  const skill = readFileSync(new URL('../../daemon/src/tools/skills/rule-sandbox/SKILL.md', import.meta.url), 'utf8');
  const templates = Array.from(skill.matchAll(/^```rule-sandbox\r?\n([\s\S]*?)\r?\n```/gm), ([, raw]) => {
    const parsed = parseRuleSandbox(raw);
    assert.ok(parsed.ok);
    return parsed.sandbox.template;
  });
  assert.deepEqual(templates.sort(), ['calculation', 'geometry-2d', 'plane-geometry', 'plane-geometry', 'plane-geometry', 'threshold-axis']);
});

it('tracks tangency, opening, linear and constant limits', () => {
  assert.deepEqual(analyzeCurve(1, -6, 8).roots, [2, 4]);
  assert.deepEqual(analyzeCurve(1, -6, 9).roots, [3]);
  assert.deepEqual(analyzeCurve(1, -6, 10).roots, []);
  assert.deepEqual(analyzeCurve(-1, 2, 0).vertex, [1, 1]);
  assert.deepEqual(analyzeCurve(0, 2, 6).roots, [-3]);
  assert.equal(analyzeCurve(0, 0, 0).coincident, true);
  assert.equal(analyzeCurve(0, 0, 1).coincident, false);
  const tangent = analyzeCurve(.1, .6, .9);
  assert.equal(tangent.roots.length, 1);
  assert.ok(Math.abs(tangent.roots[0] + 3) < 1e-12);
});

it('clips outside branches instead of drawing a line across the viewport', () => {
  const path = curvePath(1, 0, 0, [-4, 4], [1, 4]);
  assert.equal(path.match(/M/g)?.length, 2);
  assert.equal(curvePath(1, 0, 10, [-4, 4], [1, 4]), '');
  assert.doesNotMatch(path, /NaN|Infinity/);
});

it('snaps decimal steps without drifting across a boundary and preserves endpoints', () => {
  const p = { ...sample.params[0], min: -1, max: 1, step: .1 };
  assert.equal(snapSandboxValue(.30000000000000004, p), .3);
  assert.equal(snapSandboxValue(.999, { ...p, step: .3 }), 1);
  assert.equal(snapSandboxValue(.2242, { ...p, min: 0, step: .001 }), .224);
});

it('offers only valid shortcuts as coefficients change', () => {
  assert.equal(landmark({ a: 'a', b: -6, c: 'c' }, [1, -6, 8], 'c')?.value, 9);
  assert.equal(landmark({ a: 'a', b: -6, c: 'c' }, [2, -6, 8], 'c')?.value, 4.5);
  assert.equal(landmark({ a: 'a', b: -6, c: 'c' }, [0, -6, 8], 'c'), null);
  assert.equal(landmark({ a: 1, b: 'c', c: 'c' }, [1, 1, 1], 'c'), null);
});

it('builds independent coefficient controls without confusing parameter ids with coefficient names', () => {
  const { all, focused } = coefficientControls({ ...sample, vars: { a: 1, b: 'c', c: 0 } });
  assert.deepEqual(all.map(p => [p.id, p.value]), [['a', 1], ['b', 8], ['c', 0]]);
  assert.deepEqual(focused.map(p => p.id), ['b']);
  assert.equal(all[1].min, 5);
  assert.equal(all[1].step, 1);
  assert.equal(all[2].min < 0 && all[2].max > 0, true);
  assert.equal(sample.params[0].id, 'c');
});

it('keeps shared bindings together in focus mode and bounds generated sliders', () => {
  const { all, focused } = coefficientControls({ ...sample, vars: { a: 'c', b: -10000, c: 'c' } });
  assert.deepEqual(focused.map(p => p.targets), [['a', 'c']]);
  assert.deepEqual(all.map(p => p.targets), [['a'], ['b'], ['c']]);
  assert.equal(all[1].min, -10000);
  assert.equal(all[1].max, 10000);
  assert.equal(snapSandboxValue(0, all[1]), 0);
});
