import assert from 'node:assert/strict';
import test from 'node:test';
import { calculate } from './sandboxCalculation.ts';
import { MAX_SANDBOX_LABEL_CHARS, parseRuleSandbox } from './ruleSandbox.ts';
import {
  activeInputs, changeInput, initialInputs, parseViews, readViewNote, validViewInputs, viewFormula, viewsPrefix,
} from './calculationViews.ts';
import { encodeTrialMarker } from './sandboxSnapshot.ts';
import { curveRange, curveStroke, sampleCurve } from './sandboxTrend.ts';

const x = { id: 'x', label: '水平位置', min: -4, max: 5, step: .25, value: 1 };
const rate = { ...x, id: 'rate', label: '系数', value: 2 };
const sample = {
  version: 1, kind: 'rule-sandbox', template: 'calculation', title: '变化趋势', params: [x],
  sources: [{ path: 'wiki/关系.md', quote: '原句' }],
  views: [
    { label: '相乘', axis: 'x', params: [rate],
      steps: [{ id: 'a', label: '结果', op: 'mul', args: ['x', 'rate'] }] },
    { label: '相除', axis: 'x', params: [{ ...rate, value: 4 }], yRange: [-8, 8],
      steps: [{ id: 'b', label: '结果', op: 'div', args: ['rate', 'x'] }] },
  ],
};
const group = parseViews(sample)!;

test('a view unit belongs to the final reading and must agree with its explicit unit', () => {
  const part = { id: 'part', op: 'mul', args: ['x', 2] };
  const out = { id: 'out', op: 'add', args: ['part', 16] };
  const graph = (unit: unknown, last: unknown = out) => ({
    ...sample, views: [{ label: '甲', axis: 'x', unit, steps: [part, last] }, sample.views[1]],
  });
  const parsed = parseViews(graph('升'));
  assert(parsed);
  assert.deepEqual(parsed.models[0].steps.map(s => s.unit), [undefined, '升']);
  assert.equal(parsed.models[1].steps[0].unit, undefined);
  assert.equal(calculate(parsed.models[0], { x: 4 }).at(-1)?.result?.toNumber(), 24);
  assert(!('unit' in parsed.spec.views[0]));
  assert(!('unit' in out));
  assert.deepEqual(parseViews(parsed.spec), parsed);
  assert.deepEqual(parseViews(graph('升', { ...out, unit: '升' })), parsed);
  for (const invalid of [null, 1, {}, [], '', '   ', 'x'.repeat(MAX_SANDBOX_LABEL_CHARS + 1)]) {
    assert.equal(parseViews(graph(invalid)), null);
    assert.equal(parseViews(graph('升', { ...out, unit: invalid })), null);
  }
  assert.equal(parseViews(graph('升', { ...out, unit: '毫升' })), null);
  assert.equal(parseViews(graph('升', { ...out, args: ['missing', 16] })), null);
  assert.equal(parseViews(graph('升', null)), null);
});

test('an unnamed internal expression can be expanded but cannot bypass graph validation', () => {
  const intermediate = { id: 'part', op: 'mul', args: ['x', 3] };
  const output = { id: 'net', label: '差值', op: 'sub', args: ['part', 'x'] };
  const graph = (...steps: unknown[]) => ({ ...sample, views: [sample.views[0], { label: '相差', axis: 'x', steps }] });
  const result = parseViews(graph(intermediate, output));
  assert(result);
  const model = result.models[1];
  assert.equal(viewFormula(model, x, { x: 1 }), '差值 = 3 × 水平位置 − 水平位置');
  assert.equal(calculate(model, { x: 4 }).at(-1)?.result?.toNumber(), 8);
  assert.deepEqual(parseViews(result.spec), result);
  assert(!('label' in intermediate));
  for (const change of [{ label: '' }, { label: null }, { label: 1 }, { op: 'eval' }, { id: '__proto__' },
    { args: ['part', 'x'] }, { args: ['net', 'x'] }]) {
    assert.equal(parseViews(graph({ ...intermediate, ...change }, output)), null);
  }
  assert.equal(parseViews({ ...graph(intermediate, output), sources: [{ path: '../external.md' }] }), null);
});

test('a missing output name uses the validated view label, never its identifier or an invented quantity', () => {
  const steps = [{ id: 's', op: 'mul', args: ['x', 6] }];
  const graph = { ...sample, views: [sample.views[0], { label: '乙箱', axis: 'x', steps }] };
  const linked = parseViews(graph);
  assert(linked);
  assert.equal(linked.models[1].steps[0].label, '乙箱');
  assert.equal(viewFormula(linked.models[1], x, { x: 2 }), '乙箱 = 6 × 水平位置');
  assert.deepEqual(parseViews(linked.spec), linked);
  assert(!parseRuleSandbox(JSON.stringify({ ...sample, views: undefined, steps })).ok);
});

test('shared inputs move across graphs, while equal local names never leak between views', () => {
  assert(group);
  assert.equal(parseRuleSandbox(JSON.stringify(sample)).ok, false);
  const start = initialInputs(group);
  const first = changeInput(group, start, 0, 'rate', -3);
  const next = changeInput(group, first, 1, 'x', 2);
  assert.deepEqual(activeInputs(start, 0), { x: 1, rate: 2 });
  assert.deepEqual(activeInputs(next, 0), { x: 2, rate: -3 });
  assert.deepEqual(activeInputs(next, 1), { x: 2, rate: 4 });
  assert.deepEqual(group.models.map((m, i) => calculate(m, activeInputs(next, i)).at(-1)?.result?.toNumber()), [-6, 2]);
  assert.equal(changeInput(group, next, 0, 'missing', 4), next);
  assert.equal(changeInput(group, next, 1, 'rate', Infinity), next);
  assert.equal(changeInput(group, next, 1, 'rate', 6), next);
  assert.equal(validViewInputs(group, next), true);
});

test('refuse an invalid option set as a whole, including collisions, cycles, missing inputs and unsafe sources', () => {
  const first = sample.views[0], second = sample.views[1];
  for (const bad of [
    { views: [first] }, { views: [first, first] }, { views: Array(5).fill(second) },
    { views: [first, { ...second, label: '  ' }] }, { views: [first, { ...second, axis: 'a' }] },
    { views: [first, { ...second, yRange: [2, 2] }] }, { params: [x, rate] },
    { views: [first, { ...second, params: [{ ...rate, id: 'result' }] }] },
    { views: [first, { ...second, steps: [{ ...second.steps[0], args: ['b', 'x'] }] }] },
    { views: [first, { ...second, steps: [{ ...second.steps[0], args: [1, 'rate'] }] }] },
    { views: [first, { ...second, steps: [{ ...second.steps[0], op: 'eval' }] }] },
    { views: [first, { ...second, sources: [{ path: 'wiki/别的.md' }] }] },
    { params: [{ ...x, options: [{ value: 1, label: '低' }, { value: 2, label: '高' }] }] },
    { params: [{ ...x, id: '__proto__' }] }, { steps: first.steps },
    { sources: [...sample.sources, { path: '../external.md' }] }, { sources: [] },
  ]) assert.equal(parseViews({ ...sample, ...bad }), null, JSON.stringify(bad));
});

test('a linked explanation can use only one input from its own view and a bounded threshold', () => {
  const note = { param: 'rate', at: 0, below: '下降', equal: '不变', above: '上升' };
  const withNote = (value: unknown) => ({ ...sample, views: [
    { ...sample.views[0], note: value }, { ...sample.views[1], note: '分母不能为零' },
  ] });
  const linked = parseViews(withNote(note));
  assert(linked);
  assert.deepEqual(linked.spec.views.map(v => v.note), [note, '分母不能为零']);
  assert.deepEqual(parseViews(linked.spec), linked);
  assert(parseViews(withNote({ ...note, param: 'x', at: -1.5 })));
  for (const invalid of [
    null, [], 3, '', '   ', 'x'.repeat(241), { ...note, equal: '' }, { ...note, above: 1 },
    { ...note, param: 'a' }, { ...note, param: 'missing' }, { ...note, param: '$view' },
    { ...note, at: '0' }, { ...note, at: NaN }, { ...note, at: 1e7 }, { ...note, onClick: 'save' },
  ]) assert.equal(parseViews(withNote(invalid)), null);
  const data = { spec: linked.spec, inputs: initialInputs(linked), code: 'card', values: { $view: '相乘' } };
  const saved = (spec: unknown) => encodeTrialMarker(viewsPrefix, { ...data, spec })!;
  assert.deepEqual(readViewNote(saved(linked.spec))?.group, linked);
  assert.equal(readViewNote(saved(withNote({ ...note, param: 'a' }))), null);
});

test('a malformed deeply nested calculation cannot interrupt note replay', () => {
  const deep = JSON.parse('['.repeat(12000) + '0' + ']'.repeat(12000));
  assert.equal(parseViews({ ...sample, views: [{ ...sample.views[0], steps: deep }, sample.views[1]] }), null);
});

test('bounded curves use engine readings and never join across a zero or a sign change of a divisor', () => {
  const m = group.models[1], state = activeInputs(initialInputs(group), 1);
  const samples = sampleCurve(m, m.params[0], state);
  assert(samples.length <= 260);
  assert(samples.some(p => p.input === 0 && p.output === null));
  for (const p of samples) {
    if (p.output !== null) assert(Math.abs(p.output * p.input - 4) < 1e-8);
  }
  const shifted = { ...m, steps: [{ id: 'shift', label: '偏移', op: 'sub' as const, args: ['x', .12345] as [string,number] },
    { ...m.steps[0], args: ['rate', 'shift'] as [string,string] }] };
  const curve = sampleCurve(shifted, shifted.params[0], state);
  assert(curve.find(p => p.input > .12345)?.breakBefore);
});

test('one saved trial revalidates every tab including inactive values and never trusts a cached reading', () => {
  const inputs = initialInputs(group);
  const data = { spec: group.spec, inputs, code: 'card', values: { $view: '相除' } };
  const note = (changes = {}) => encodeTrialMarker(viewsPrefix, { ...data, ...changes })!;
  assert.deepEqual(readViewNote(note())?.inputs, inputs);
  for (const bad of [
    { ...inputs, local: [{ rate: 2 }] }, { ...inputs, shared: { x: '1' } },
    { ...inputs, local: [{ rate: 2 }, { rate: 100 }] }, { ...inputs, shared: { x: 1, y: 0 } },
    { ...inputs, shared: { x: 0 } }, null,
  ]) assert.equal(readViewNote(note({ inputs: bad })), null);
  assert.equal(readViewNote(note({ result: 'forged' })), null);
  assert.equal(readViewNote(note({ spec: { ...sample, sources: [{ path: '../outside.md' }] } })), null);
});

test('plot strokes stay clipped and the label uses the same signs and grouping as the engine', () => {
  const [product, quotient] = group.models;
  const axis = product.params[0];
  const values = { x: 1, rate: -2 };
  const stroke = curveStroke(sampleCurve(quotient, axis, values), -3, 3);
  assert.equal(stroke.split('M').length, 3);
  for (const number of stroke.match(/-?[\d.]+/g)!) assert(+number >= 0 && +number <= 1000);
  assert(!/NaN|Infinity/.test(stroke));
  assert.equal(viewFormula(quotient, quotient.params[0], values), '结果 = −2 ÷ 水平位置');
  const plot = { ...product, params: [{ ...axis, label: 'x' }, product.params[1]],
    steps: [
      { id:'p', label:'幂', op:'mul' as const, args:['x','x'] as [string,string] },
      { id:'q', label:'项', op:'mul' as const, args:['rate','p'] as [string,string] },
      { id:'f', label:'y', op:'add' as const, args:['q',-1] as [string,number] },
    ] };
  assert.equal(viewFormula(plot, plot.params[0], values), 'y = −2x² − 1');
  assert.equal(viewFormula(plot, plot.params[0], { x: 2, rate: 0 }), 'y = −1');
  const descriptive = { ...plot.params[0], label: '横坐标 x' };
  assert.equal(viewFormula(plot, descriptive, values), 'y = −2x² − 1');
  assert.equal(viewFormula(plot, { ...descriptive, label: '横坐标 X' }, values), 'y = −2X² − 1');
  assert.equal(viewFormula(plot, { ...descriptive, label: '共用横坐标 x（避开 0）' }, values), 'y = −2x² − 1');
  assert.equal(viewFormula(plot, { ...descriptive, label: '输入 X (单位)' }, values), 'y = −2X² − 1');
  assert.equal(viewFormula(plot, { ...descriptive, label: '箱数 max' }, values), 'y = −2 × (箱数 max)² − 1');
  const scaled = { ...plot, steps: [...plot.steps.slice(0, 2),
    { id:'f', label:'y', op:'mul' as const, args:[.5,'q'] as [number,string] },
  ] };
  assert.equal(viewFormula(scaled, descriptive, { ...values, rate: -1 }), 'y = −0.5x²');
  assert.equal(viewFormula(scaled, descriptive, { ...values, rate: 0 }), 'y = 0');
  const shifted = { ...plot, steps: [
    { id: 'diff', label: '差', op: 'sub' as const, args: ['x',1] as [string,number] },
    { id: 'square', label: '平方', op: 'mul' as const, args: ['diff','diff'] as [string,string] },
    { id: 'term', label: '缩放', op: 'mul' as const, args: ['rate','square'] as [string,string] },
    { id: 'out', label: '读数', op: 'add' as const, args: ['term',1] as [string,number] },
  ] };
  assert.equal(viewFormula(shifted, descriptive, { ...values, rate: 1 }), '读数 = (x − 1)² + 1');
  assert.equal(viewFormula(shifted, descriptive, values), '读数 = −2 × (x − 1)² + 1');
  const grouped = { ...plot, steps: [
    { id:'sum', label:'和', op:'add' as const, args:['x',1] as [string,number] },
    { id:'denom', label:'分母', op:'sub' as const, args:['x',1] as [string,number] },
    { id:'f', label:'比值', op:'div' as const, args:['sum','denom'] as [string,string] },
  ] };
  assert.equal(viewFormula(grouped, plot.params[0], values), '比值 = (x + 1) ÷ (x − 1)');
});

test('the scale retains a reference so decreasing the slope visibly moves the line', () => {
  const model = group.models[0], axis = model.params[0];
  const start = sampleCurve(model, axis, { x: 1, rate: 2 });
  const flatter = sampleCurve(model, axis, { x: 1, rate: 1 });
  const range = curveRange(start, start);
  assert.deepEqual(curveRange(start, flatter), range);
  assert.notEqual(curveStroke(start, ...range), curveStroke(flatter, ...range));
  const zeros = sampleCurve(model, axis, { x: 1, rate: 0 });
  assert.deepEqual(curveRange(zeros, zeros), [-1, 1]);
});
