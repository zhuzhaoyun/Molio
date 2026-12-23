import assert from 'node:assert/strict';
import { it } from 'node:test';
import { readFileSync } from 'node:fs';
import { calculate, calculationTrial, displayAmount } from '../src/utils/sandboxCalculation.ts';
import { parseRuleSandbox, type CalculationSandbox } from '../src/utils/ruleSandbox.ts';
import { readSnapshot, snapshotMarker, type Snapshot } from '../src/utils/sandboxSnapshot.ts';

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
    assert.ok(marker, sandbox.title);
    assert.deepEqual(readSnapshot(marker)?.sandbox, sandbox);
  }
});
