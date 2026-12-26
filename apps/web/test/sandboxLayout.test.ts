import { it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { sampleTrend } from '../src/utils/sandboxTrend.ts';
import { parseRuleSandbox } from '../src/utils/ruleSandbox.ts';
import { readSnapshot, snapshotMarker } from '../src/utils/sandboxSnapshot.ts';

const p = { id: 'days', label: '交期', value: 4, min: 1, max: 12, step: 1 };
const layout = { order: ['result', 'compare', 'controls', 'plot', 'formula'], axis: 'days', values: [4, 5, 6] };
const model = {
  version: 1, kind: 'rule-sandbox', title: '库存', template: 'calculation',
  params: [p], steps: [{ id: 'result', label: '库存', op: 'mul', args: ['days', 30] }],
  sources: [{ path: 'notes/库存.md' }],
};

function parse(input: unknown) {
  const parsed = parseRuleSandbox(JSON.stringify(input));
  assert.ok(parsed.ok);
  return parsed.sandbox;
}

it('admits only a validated presentation, also when restoring an experiment', () => {
  const sandbox = parse({ ...model, layout });
  assert.deepEqual(sandbox.layout, layout);
  const marker = snapshotMarker({ sandbox, values: { days: 5 }, compare: true, expanded: false });
  assert.ok(marker);
  const restored = readSnapshot(marker);
  assert.deepEqual(restored?.sandbox.layout, layout);
  assert.deepEqual(restored?.values, { days: 5 });
  assert.equal(parse(model).layout, undefined);
});

it('drops the whole layout but preserves a valid model on malformed or active content', () => {
  for (const bad of [
    null, [], 'result', {}, { order: ['controls'] }, { order: ['result'] },
    { order: ['controls', 'result', 'result'] }, { order: ['controls', 'result', 'script'] },
    { order: ['controls', 'result', { action: 'send' }] }, { order: ['controls', 'compare', 'result'] },
    { ...layout, order: Array(100).fill('plot') }, { ...layout, axis: 'result' },
    { ...layout, values: [4, 4] }, { ...layout, values: [0, 4] }, { ...layout, values: [4, 13] },
    { ...layout, values: [4] }, { ...layout, values: [1, 2, 3, 4, 5] }, { ...layout, values: ['4', 6] },
    { ...layout, values: [4, { action: 'run' }] }, { ...layout, style: { color: 'red' } },
    { ...layout, url: 'file:///tmp' }, { ...layout, onClick: 'send' },
    { ...layout, order: ['result', 'controls'] }, { ...layout, axis: '__proto__' },
  ]) assert.deepEqual(parse({ ...model, layout: bad }), parse(model), JSON.stringify(bad));
  assert.equal(parseRuleSandbox(JSON.stringify({ ...model, sources: [], layout })).ok, false);
});

it('permits discrete choices but never interpolates them or admits nonexistent options', () => {
  const options = [{ label: '快', value: 4 }, { label: '慢', value: 6 }];
  const input = { ...model, params: [{ ...p, options }] };
  const choices = { order: ['compare', 'controls', 'result'], axis: 'days', values: [4, 6] };
  assert.deepEqual(parse({ ...input, layout: choices }).layout, choices);
  assert.equal(parse({ ...input, layout: { ...choices, values: [4, 5] } }).layout, undefined);
  assert.equal(parse({ ...input, layout: { ...layout, values: [4, 6] } }).layout, undefined);
});

it('validates graph bindings, geometry section sets and the optional order of threshold verdicts', () => {
  const graph = { ...model, template: 'geometry-2d', xRange: [-2, 3], yRange: [-4, 10], vars: { a: 1, b: 1, c: 'days' } };
  const graphLayout = { ...layout, order: ['result', 'controls', 'plot', 'compare'] };
  assert.deepEqual(parse({ ...graph, layout: graphLayout }).layout, graphLayout);
  assert.equal(parse({ ...graph, layout: { ...graphLayout, axis: 'c' } }).layout, undefined);
  assert.equal(parse({ ...graph, layout: { order: ['controls', 'result'] } }).layout, undefined);
  assert.equal(parse({ ...graph, layout }).layout, undefined);
  const plane = { ...model, template: 'plane-geometry', shape: 'circle', points: [[0, 0], [1, 0]] };
  const reverse = { order: ['result', 'plot'] };
  assert.deepEqual(parse({ ...plane, layout: reverse }).layout, reverse);
  assert.equal(parse({ ...plane, layout }).layout, undefined);
  const verdict = { title: 'ok', tone: 'ok', detail: '规则', sources: model.sources };
  const test = { ...verdict, when: { all: [{ param: 'days', op: '>', value: 4 }] } };
  const order = { order: ['result', 'controls'] };
  const rule = { ...model, template: 'threshold-axis', verdicts: [test], defaultVerdict: verdict, layout: order };
  assert.deepEqual(parse(rule).layout, order);
  assert.equal(parse({ ...rule, layout }).layout, undefined);
  assert.equal(parse({ ...rule, verdicts: [test, {}] }).layout, undefined);
});

it('keeps the bundled examples in sync with all supported layout families', () => {
  const skill = readFileSync(new URL('../../daemon/src/tools/skills/rule-sandbox/SKILL.md', import.meta.url), 'utf8');
  const templates = new Set<string>();
  for (const match of skill.matchAll(/^```rule-sandbox\r?\n([\s\S]*?)\r?\n```/gm)) {
    const data = JSON.parse(match[1]);
    if (!data.layout) continue;
    const sandbox = parse(data);
    assert.deepEqual(sandbox.layout, data.layout);
    templates.add(sandbox.template);
  }
  assert.deepEqual([...templates].sort(), ['calculation', 'geometry-2d', 'plane-geometry', 'threshold-axis']);
});

it('plots exact rail stops including a short last step and bounds the work on fine grids', () => {
  const axis = { ...p, min: 0, max: 1.001, step: 0.5, value: 1 };
  const sandbox = parse({ ...model, params: [axis] });
  assert.ok(sandbox.template === 'calculation');
  assert.deepEqual(sampleTrend(sandbox, axis, { days: 1 }).map(stop => stop.input), [0, 0.5, 1, 1.001]);
  const samples = sampleTrend(sandbox, { ...axis, step: 1e-8 }, { days: 1 });
  assert.equal(samples.length, 41);
  assert.equal(samples[0].input, 0);
  assert.equal(samples.at(-1)?.input, 1.001);
});

it('does not draw a zero for an undefined output, and varies only the requested parameter', () => {
  const axis = { ...p, min: -1, max: 1, value: 1 };
  const sandbox = parse({ ...model, params: [axis, { ...p, id: 'qty' }],
    steps: [{ ...model.steps[0], op: 'div', args: ['qty', 'days'] }] });
  assert.ok(sandbox.template === 'calculation');
  assert.deepEqual(sampleTrend(sandbox, axis, { days: 1, qty: 6 }), [
    { input: -1, output: -6 }, { input: 0, output: null }, { input: 1, output: 6 },
  ]);
});
