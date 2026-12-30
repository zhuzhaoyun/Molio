import assert from 'node:assert/strict';
import { it } from 'node:test';
import { readFileSync } from 'node:fs';
import { calculate, calculationTrial, displayAmount } from '../src/utils/sandboxCalculation.ts';
import { parseRuleSandbox, type CalculationSandbox } from '../src/utils/ruleSandbox.ts';
import { scenarioComparison } from '../src/utils/sandboxScenarios.ts';
import { encodeTrialMarker, readAlternatives, readSharedSnapshot, sharedPrefix, readSnapshot, snapshotMarker, type Scenario, type Snapshot } from '../src/utils/sandboxSnapshot.ts';

const model: CalculationSandbox = {
  version: 1, kind: 'rule-sandbox', template: 'calculation', title: '试算',
  params: [
    { id: 'demand', label: '日需求', min: 0, max: 60, value: 30, step: 1 },
    { id: 'days', label: '交期', min: 1, max: 12, value: 4, step: 1 },
    { id: 'reserve', label: '安全库存', min: 0, max: 60, value: 30, step: 1 },
  ],
  steps: [
    { id: 'used', label: '交期需求', op: 'mul', args: ['demand', 'days'] },
    { id: 'point', label: '补货点', op: 'add', args: ['used', 'reserve'], unit: '件',
      condition: { op: '>=', value: 180, yes: '触发', no: '未触发' } },
  ],
  sources: [{ path: 'wiki/规则.md', quote: '到达或超过补货点 --> [[x]]' }],
};
const values = { days: 4, demand: 30, reserve: 30 };
const snapshot: Snapshot = { sandbox: model, values, compare: true, expanded: false };

it('steps use upstream results and honor an inclusive boundary', () => {
  for (const days of [4, 5, 6]) {
    const r = calculate(model, { ...values, days })[1];
    assert.equal(r.result?.toNumber(), days * 30 + 30);
    assert.equal(r.verdict, days >= 5 ? '触发' : '未触发');
  }
  const trial = calculationTrial(model, values, calculate(model, values)[1])!;
  assert.equal(trial.after.toNumber(), 154);
  assert.equal(values.demand, 30);
});

it('calculates decimal thresholds before display and isolates invalid dependencies', () => {
  const readings = calculate({ ...model, steps: [
    { ...model.steps[0], op: 'add', args: [0.1, 0.2], condition: { op: '==', value: 0.3, yes: 'yes', no: 'no' } },
    { ...model.steps[1], op: 'div', args: ['used', 0] },
    { id: 'next', label: 'next', op: 'max', args: ['point', 0] },
    { id: 'valid', label: 'independent', op: 'min', args: [0.7, 'used'] },
    { id: 'third', label: 'third', op: 'div', args: [1, 3] },
  ] }, values);
  assert.equal(readings[0].verdict, 'yes');
  assert.equal(readings[1].result, null);
  assert.equal(readings[1].verdict, undefined);
  assert.equal(readings[2].result, null);
  assert.equal(readings[3].result?.toNumber(), 0.3);
  assert.match(displayAmount(readings[4].result!), /^≈/);
});

it('rejects forward references, duplicate ids, executable strings, invalid options and unbounded schemas', () => {
  const p = model.params[0], s = model.steps[0];
  for (const patch of [
    { steps: [{ ...s, args: ['point', 1] }, model.steps[1]] },
    { steps: [{ ...s, id: 'demand' }] }, { steps: [{ ...s, op: 'constructor' }] },
    { steps: [{ ...s, args: ['a();', 0] }] }, { steps: [{ ...s, args: [0] }] },
    { steps: [{ ...s, condition: { op: '>=', value: 'used', yes: 'y', no: 'n' } }] },
    { steps: Array(13).fill(s) }, { params: Array(7).fill(p) },
    { params: [{ ...p, id: '__proto__' }] }, { sources: [] }, { sources: [{ path: '../secret' }] },
    { params: [{ ...p, options: [{ label: 'a', value: 1 }, { label: 'b', value: 1 }] }, ...model.params.slice(1)] },
  ]) assert.equal(parseRuleSandbox(JSON.stringify({ ...model, ...patch })).ok, false);
});

it('saved snapshots are bounded and revalidated on read, including old triangle notes', () => {
  const marker = snapshotMarker(snapshot)!;
  assert.deepEqual(readSnapshot(marker + '\r\n正文'), { ...snapshot, points: undefined });
  assert.equal(marker.indexOf('-->'), marker.length - 3);
  assert.equal(snapshotMarker({ ...snapshot, values: { ...values, days: 80 } }), null);
  assert.equal(readSnapshot(marker.replace('v1', 'v9')), null);
  assert.equal(readSnapshot(marker.replace(/v1 .+ -->/, 'v1 ??? -->')), null);
  const malicious = { ...snapshot, values: { ...values, demand: -20 } };
  assert.equal(readSnapshot('<!-- molio-sandbox-v1 ' + Buffer.from(JSON.stringify(malicious)).toString('base64') + ' -->'), null);
  assert.equal(readSnapshot('<!-- molio-right-triangle-v1 [[[3,0],[0,4],[0,0]],[[3,0],[0,3],[0,0]]] -->')?.points?.[1][1], 3);
});

it('every example shipped with the skill parses, saves and reopens using the same protocol', () => {
  const skill = readFileSync(new URL('../../daemon/src/tools/skills/rule-sandbox/SKILL.md', import.meta.url), 'utf8');
  const examples = [...skill.matchAll(/^```rule-sandbox\r?\n([\s\S]*?)\r?\n```/gm)];
  assert.ok(examples.length >= 6);
  for (const [, json] of examples) {
    const parsed = parseRuleSandbox(json);
    assert.ok(parsed.ok, json);
    const sandbox = parsed.sandbox;
    const vals = sandbox.template === 'geometry-2d' ? { a: 1, b: 0, c: sandbox.params[0].value }
      : 'params' in sandbox ? Object.fromEntries(sandbox.params.map(p => [p.id, p.value])) : {};
    const marker = snapshotMarker({ sandbox, values: vals, compare: false, expanded: sandbox.template === 'geometry-2d',
      points: sandbox.template === 'plane-geometry' ? sandbox.points : undefined });
    if (sandbox.template === 'calculation') {
      const scenarios = readAlternatives(sandbox, { values: vals, expanded: false }, parsed.rawAlternatives);
      assert.ok(scenarios && scenarios.length === 3);
      assert.deepEqual(scenarios.map(s => calculate(sandbox, s.values)[0].result?.toNumber()), [15, 20, 25]);
    }
    assert.ok(marker, sandbox.title);
    assert.deepEqual(readSnapshot(marker)?.sandbox, sandbox);
  }
});

it('the reference survives reordering, each input is validated and displayed totals are never trusted', () => {
  const a: Scenario = { id: 'A', expanded: false, values };
  const b: Scenario = { ...a, id: 'B', values: { ...values, days: 5 } };
  const c: Scenario = { ...a, id: 'C', values: { ...values, days: 6 } };
  const saved = { ...snapshot, scenarios: [b, a, c] };
  const reopened = readSnapshot(snapshotMarker(saved)!)!;
  assert.deepEqual(reopened.scenarios, saved.scenarios);
  const { rows, columns } = scenarioComparison(reopened.sandbox, reopened.scenarios!, key => key);
  assert.deepEqual(columns.map(col => col.id), ['A', 'B', 'C']);
  assert.deepEqual(rows.at(-1)!.cells.map(cell => [cell.text, cell.delta, cell.verdict]), [
    ['150件', 'Δ -30件', '未触发'], ['180件', undefined, '触发'], ['210件', 'Δ +30件', '触发'],
  ]);
  for (const scenarios of [
    null, 'A', [null], [a, b, c, a], [a, a], [a, { ...b, id: 'A' }], [{ ...a, id: 'D' }],
    [a, { ...b, values }], [{ ...a, values: { ...values, days: -1 } }], [{ ...a, result: 9999 }],
    [{ ...a, expanded: true }], [{ ...a, points: [] }], [{ ...a, values: { days: 5 } }],
  ]) {
    const json = JSON.stringify({ ...saved, scenarios });
    assert.equal(readSnapshot('<!-- molio-sandbox-v1 ' + Buffer.from(json).toString('base64') + ' -->'), null);
  }
});

it('only the live column changes during preview, including options, small decimals and percentage points', () => {
  const choice = { ...model.params[0], unit: undefined,
    options: [{ label: '小箱', value: 30 }, { label: '大箱', value: 60 }] };
  const custom: CalculationSandbox = { ...model,
    params: [choice, { ...model.params[1], unit: '%' }, model.params[2]],
    steps: [{ ...model.steps[1], op: 'mul', args: ['days', 0.1], condition: undefined }],
  };
  const pins: Scenario[] = [{ id: 'A', expanded: false, values: { ...values, days: 1.1 } }];
  const preview = { expanded: false, values: { ...values, days: 1.2, demand: 60 } };
  const { rows } = scenarioComparison(custom, pins, key => key === 'sandbox.percentagePoints' ? ' pp' : key, preview);
  assert.equal(rows[0].cells[1].text, '大箱');
  assert.equal(rows[0].cells[1].delta, undefined);
  assert.equal(rows[1].cells[1].delta, 'Δ +0.1 pp');
  assert.equal(rows.at(-1)!.cells[1].delta, 'Δ +0.01件');
  assert.equal(scenarioComparison(custom, pins, key => key).columns.length, 1);
  assert.equal(snapshotMarker({ ...snapshot, sandbox: custom, scenarios: [{ ...pins[0], values: { ...values, demand: 31 } }] }), null);
});

it('a division by zero in a pinned column invalidates that snapshot even when the current state is valid', () => {
  const sandbox: CalculationSandbox = { ...model, steps: [{ ...model.steps[0], op: 'div', args: [1, 'demand'] }] };
  const base = { ...snapshot, sandbox };
  assert.ok(snapshotMarker(base));
  assert.equal(snapshotMarker({ ...base, scenarios: [
    { id: 'A', expanded: false, values: { ...values, demand: 0 } },
  ] }), null);
});

it('rejects non-numeric, duplicate and incomplete graph presets without coercing untrusted JSON', () => {
  const graph = {
    version: 1, kind: 'rule-sandbox', template: 'geometry-2d', title: 'Graph', sources: model.sources,
    params: [{ id: 'p', min: 0, max: 3, step: 1, value: 1, label: 'p' }],
    xRange: [-3, 3], yRange: [-5, 5], vars: { a: 'p', b: 0, c: 0 },
  };
  const parsed = parseRuleSandbox(JSON.stringify(graph));
  assert.ok(parsed.ok);
  const initial = { values: { a: 1, b: 0, c: 0 }, expanded: false };
  const valid = { values: { a: 1, b: 0, c: 2 } };
  assert.equal(readAlternatives(parsed.sandbox, initial, [valid])?.[1].expanded, true);
  for (const raw of [[], null, [valid, valid], [valid, valid, valid], [{ values: initial.values }],
    [{ values: { a: 2 } }], [{ values: { a: 1, b: 0, c: { toString: 10 } } }], [{ values: { a: 1e-11, b: 0, c: 2 } }]]) {
    assert.equal(readAlternatives(parsed.sandbox, initial, raw), null);
  }
});

it('shared notes reuse rule validation and reject foreign or out-of-range inputs', () => {
  const saved = { calculation: snapshot, code: 'root = Col([])', values: { $ready: true } };
  const marker = encodeTrialMarker(sharedPrefix, saved)!;
  const trial = readSharedSnapshot(marker);
  assert.ok(trial);
  assert.deepEqual(trial.snapshot.values, values);
  assert.deepEqual(trial.values, saved.values);
  assert.equal(readSnapshot(marker), null);
  assert.equal(readSharedSnapshot(snapshotMarker(snapshot)!), null);
  for (const invalid of [
    { ...saved, order: [] }, { ...saved, values: null }, { ...saved, values: [] },
    { ...saved, calculation: { ...snapshot, order: [] } },
    { ...saved, calculation: { ...snapshot, scenarios: [{ id: 'A', values: { ...values, days: 13 }, expanded: false }] } },
    { ...saved, calculation: { ...snapshot, values: { ...values, days: 13 } } },
    { ...saved, calculation: { ...snapshot, values: { ...values, days: '5' } } },
    { ...saved, calculation: { ...snapshot, values: { ...values, other: 7 } } },
  ]) assert.equal(readSharedSnapshot(encodeTrialMarker(sharedPrefix, invalid)!), null);
});
