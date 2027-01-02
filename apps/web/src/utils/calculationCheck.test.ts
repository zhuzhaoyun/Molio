import test from 'node:test';
import assert from 'node:assert/strict';
import { checkCalculation } from './calculationCheck.ts';
import { parseViews } from './calculationViews.ts';
import { parseRuleSandbox, type CalculationSandbox } from './ruleSandbox.ts';

const base = {
  version: 1, kind: 'rule-sandbox', template: 'calculation', title: '对照',
  sources: [{ path: 'wiki/demo.md' }],
};
const axis = { id: 't', label: '时间(分钟)', min: 0, max: 10, step: 1, value: 0 };
const double = { id: 'a', op: 'mul', args: ['t', 2] };
const plus = { id: 'out', op: 'add', args: ['a', 16] };
const lines = {
  ...base, params: [axis], views: [
    { label: '甲箱', axis: 't', steps: [double, plus] },
    { label: '乙箱', axis: 't', steps: [{ id: 'out', op: 'mul', args: ['t', 6] }] },
  ],
};
const wrong = parseViews({
  ...lines, views: [
    { ...lines.views[0], steps: [{ id: 'a', op: 'add', args: ['t', 16] }, { id: 'out', op: 'mul', args: ['a', 2] }] },
    lines.views[1],
  ],
})!;
const correct = parseViews(lines)!;
const quote = '两箱在第4分钟时一样多（甲：16+2×4=24升，乙：6×4=24升）；第4分钟之前甲箱较多。';

test('compare a stated crossing using the original engine even with no output units or explicit input symbol', () => {
  const snapshot = JSON.stringify(wrong);
  const [issue] = checkCalculation(quote, wrong);
  assert.equal(issue.agrees, false);
  assert.deepEqual(issue.outputs, ['甲箱 = 40', '乙箱 = 24']);
  const [match] = checkCalculation(quote, correct);
  assert.equal(match.agrees, true);
  assert.equal(match.statement, '两箱在第4分钟时一样多'); // The equation in parentheses was not evaluated.
  assert.equal(match.difference, '0');
  assert.equal(JSON.stringify(wrong), snapshot);
  assert.equal(checkCalculation('第4分钟两箱相等。', correct)[0].agrees, true);
  assert.deepEqual(checkCalculation('第4分钟两箱同为24升。', correct), []); // No declared unit for this amount
  assert.equal(checkCalculation('t = 4 时，甲箱 = 24，乙箱 = 24。', wrong)[0].agrees, false);
});

test('a named value at the crossing also checks the height, not only equality', () => {
  const priced = parseViews({
    ...lines, params: [{ ...axis, label: '订单量', unit: '件' }],
    views: lines.views.map((v, i) => ({ ...v, label: i ? '零售' : '批发', unit: '元' })),
  })!;
  assert.equal(checkCalculation('订单量=4件时，批发=24元，零售=24元。', priced)[0].agrees, true);
  assert.equal(checkCalculation('第4件两者同为30元。', priced)[0].agrees, false);
  assert.equal(checkCalculation('t=0，批发=16元，零售=0元。t=10，批发=36元，零售=59元。', priced)
    .map(c => c.agrees).join(), 'true,false');
});

const price = { id: 'p', label: '单价', min: 0, max: 20, step: .1, value: 1, unit: '元' };
const qty = { id: 'n', label: '数量', min: 0, max: 100, value: 10, unit: '件' };
const total = { id: 'fee', label: '合计', op: 'mul', args: ['p', 'n'], unit: '元' };
function model(params: unknown[], steps: unknown[]): CalculationSandbox {
  const item = parseRuleSandbox(JSON.stringify({ ...base, params, steps }));
  assert(item.ok && item.sandbox.template === 'calculation');
  return item.sandbox;
}
const invoice = model([price, qty], [total]);

test('single calculation with all parameters specified, decimal arithmetic, aliases and typed units', () => {
  const [hit] = checkCalculation('当数量 = 3 件、单价 = 0.1 元时，合计为 0.3 元。', invoice);
  assert(hit.agrees);
  assert.deepEqual(hit.outputs, ['合计 = 0.3元']);
  assert.equal(checkCalculation('When p=0.1, n=3, fee=0.4.', invoice)[0].agrees, false);
  assert.equal(checkCalculation('p=0，n=10，fee=0', invoice)[0].agrees, true);
});

test('do not invent missing inputs, reinterpret a unit, or evaluate text as an expression', () => {
  for (const claim of [
    '单价=1元，合计=20元', 'p=1，n=2，fee约为3元', 'p=1，n=2，fee=3美元', 'p=1，n=2，fee=2+1',
    'p=1，n=1，n=2，fee=2', 'p=21,n=1,fee=0', 'p=1,n=-1,fee=12', 'p=1,n=2,fee=1,000',
    'p=1,n=2,fee=2?', 'p=1,n=2,fee=0.2e1', 'p=1,n=2,fee=30%', 'p=1,n=2,fee=2元/件',
    'p=1,n=2,fee=10元吗？', '假如 p=1,n=2,fee=10', '> p=1,n=2,fee=0', '错误示范：p=1,n=2,fee=111',
    'p=1,n=2,fee=3'.repeat(1000), 'p=1,n=2,fee=1。'.repeat(500), 'p=1,n=2,fee=1.00000000000000001',
  ]) assert.deepEqual(checkCalculation(claim, invoice), [], claim.slice(0, 50));
});

test('ambiguous comparisons cannot bind by coincidental numbers, labels or local parameter names', () => {
  for (const claim of [
    '两箱在第4小时一样多。', '两箱在第4分钟时不一样多。', '两箱在第4分钟时一样多吗？',
    '两箱在第4分钟时差不多一样多。', '两线在第4分钟之前相交。', '两地在第4分钟时一样多。',
    't=4时，out=24。', '两箱在第14分钟时一样多。', '4分钟后才追上。',
  ]) assert.deepEqual(checkCalculation(claim, wrong), [], claim);
  const local = parseViews({ ...lines, params: [], views: lines.views.map(v => ({ ...v, params: [axis] })) })!;
  const inconsistent = parseViews({ ...lines, views: lines.views.map((v, i) => ({ ...v, unit: i ? 'L' : 'mL' })) })!;
  const duplicate = model([price, { ...qty, label: '单价' }], [total]);
  assert.deepEqual(checkCalculation(quote, local), []);
  assert.deepEqual(checkCalculation(quote, inconsistent), []);
  assert.deepEqual(checkCalculation('单价=2，n=5，合计=0', duplicate), []);
});

test('undefined, non-finite, off-option and rounded values do not support a mismatch', () => {
  const ratio = model([qty], [{ ...total, op: 'div', args: [1, 'n'] }]);
  assert.deepEqual(checkCalculation('n=0, fee=1', ratio), []);
  assert.deepEqual(checkCalculation('n=3, fee=0.33', ratio), []);
  assert.equal(checkCalculation('n=2, fee=0.5', ratio)[0].agrees, true);
  const choice = model([{ ...qty, options: [{ value: 10, label: 'A' }, { value: 5, label: 'B' }] }],
    [{ ...total, args: [1, 'n'] }]);
  assert.deepEqual(checkCalculation('n=3, fee=3', choice), []);
});

test('natural anchors work beyond a single subject, without treating an approximate remark as exact', () => {
  const rates = parseViews({
    ...lines, params: [{ ...axis, label: '使用量', unit: 'GB' }],
    views: lines.views.map((v, i) => ({ ...v, label: i ? '按量' : '包月', unit: '元' })),
  })!;
  for (const text of ['用量影响费用，所以第4GB两者同为24元，之前按量更省。', '使用量=4GB时，包月与按量相等。', 't=4，包月=按量。']) {
    assert.equal(checkCalculation(text, rates)[0]?.agrees, true, text);
  }
  assert.equal(checkCalculation('到10GB时包月达到35元。', rates)[0]?.agrees, false);
  assert.equal(checkCalculation('t=5时，包月=按量。', rates)[0]?.agrees, false);
  assert.equal(checkCalculation('到10GB时包月达到36元。', rates)[0]?.agrees, true);
  for (const claim of [
    '到10GB时包月达到35美元。', '到10GB时包月达到35元左右。', 't=4时，包月不等于按量。',
    '第4GB两者均为24元/天', '第4GB两者同为24元，可能也不对。', 't=4时，折扣=按量。',
  ]) assert.deepEqual(checkCalculation(claim, rates), [], claim);
});

test('a graph with a private rate only checks an explicit, complete set of inputs', () => {
  const mixed = parseViews({
    ...lines, views: [
      { ...lines.views[0], params: [price], steps: [{ op: 'mul', id: 'y', args: ['p', 't'] }] },
      lines.views[1],
    ],
  })!;
  assert.deepEqual(checkCalculation('t=4，甲箱=12。', mixed), []);
  assert.deepEqual(checkCalculation(quote, mixed), []);
  assert.equal(checkCalculation('t=4，p=3，甲箱=12，乙箱=24。', mixed)[0]?.agrees, true);
  const duplicates = parseViews({ ...lines, views: lines.views.map(v => ({ ...v, params: [price] })) })!;
  assert.deepEqual(checkCalculation('t=4，p=3，甲箱=12，乙箱=24。', duplicates), []);
});

test('use only the last plain paragraph, without accepting a correction, quotation or question as a premise', () => {
  assert.deepEqual(checkCalculation('p=1, n=2, fee=3.\n\n下面讨论另一组数据。', invoice), []);
  assert.deepEqual(checkCalculation('有人误写为“p=1,n=2,fee=3”。', invoice), []);
  assert.deepEqual(checkCalculation('p=1，n=2，fee=3。这个结论是错的。', invoice), []);
  assert.deepEqual(checkCalculation('p=1，n=2，fee=3。对吗？', invoice), []);
  assert.deepEqual(checkCalculation('p=1，n=2，fee=3。\n更正，实际费用为2。', invoice), []);
  assert.equal(checkCalculation('**p=1，n=2，fee=2。**', invoice)[0]?.agrees, true);
});

test('only report the actual claim, not adjacent extrapolations, partial expressions or a different unit', () => {
  const a = parseViews({ ...lines, views: lines.views.map(v => ({ ...v, unit: '升' })) })!;
  const [claim] = checkCalculation('仍有差距，所以第 4 分钟两箱均为 24 升，之后有新的变化。', a);
  assert.equal(claim.statement, '第 4 分钟两箱均为 24 升');
  assert.equal(claim.bindings, 't=4');
  assert.equal(checkCalculation('时间=4分钟时，甲箱=24升，乙箱=24升。', a)[0]?.agrees, true);
  assert.equal(checkCalculation('第4分钟末，甲箱=24升，乙箱=25升。', a)[0]?.agrees, false);
  assert.equal(checkCalculation('甲箱在4分钟时为24升。', a)[0]?.agrees, true);
  for (const text of ['第1 0分钟两箱均为10升', '第4分钟两箱均为2 4升', '第4分钟两箱均为2. 4升',
    '几乎相同，所以第4分钟两箱大约为23升', '两箱在4分钟时一样多（实际并非如此，t=5）',
    '第4分钟时，甲箱=23升，乙箱=24毫升', '时间=4小时，甲箱=24升', '第4分钟末甲箱达到35升，结果未确认',
    't=4，甲箱=23升。以上是假设，并非实际结果。']) assert.deepEqual(checkCalculation(text, a), [], text);
});

test('avoid a precision verdict, but retain a clear discrepancy in another output', () => {
  const mixed = model([qty], [
    { id: 'part', label: '占比', op: 'div', args: [1, 'n'] },
    { ...total, args: ['n', 10] },
  ]);
  assert.deepEqual(checkCalculation('n=3，part=0.33，fee=30。', mixed), []);
  assert.equal(checkCalculation('n=3，part=0.33，fee=29。', mixed)[0]?.agrees, false);
  assert.deepEqual(checkCalculation('n=3，part=0。', mixed), []);
  assert.deepEqual(checkCalculation('n=3，part=0.333333333333。', mixed), []);
  assert.equal(checkCalculation('n=3，part=0.31。', mixed)[0]?.agrees, false);
});

test('normalization never turns ambiguous or misleading field names into a binding', () => {
  const aliases = model([{ ...qty, label: '数量(件)' }, { ...price, label: '数量' }], [total]);
  assert.deepEqual(checkCalculation('数量=3，n=1，fee=90', aliases), []);
  const conflict = parseViews({ ...lines, params: [{ ...axis, label: '时间(小时)', unit: '分钟' }] })!;
  assert.deepEqual(checkCalculation('第4分钟两箱相等。', conflict), []);
  const co = model([{ ...qty, label: '数量.*' }], [{ ...total, args: [1, 'n'], label: '单价[1]' }]);
  assert.equal(checkCalculation('数量.*=2，单价[1]=1。', co)[0]?.agrees, false);
  assert.deepEqual(checkCalculation('数量=2，单价1=1。', co), []);
});

test('a stated absolute difference compares the two series and an explicit subtraction in the same units', () => {
  const params = [{ ...axis, label: '使用量', unit: 'GB' }];
  const plans = lines.views.map((v, i) => ({ ...v, label: i ? '按量' : '包月', unit: '元' }));
  const amounts = { ...lines, params, views: plans };
  const pair = parseViews(amounts)!;
  assert.equal(checkCalculation('每份单价固定，10 GB 时相差 24 元。', pair)[0]?.agrees, true);
  assert.equal(checkCalculation('t=10，包月与按量相差20元。', pair)[0]?.agrees, false);
  assert.equal(checkCalculation('t=2，两者相差8元。', pair)[0]?.difference, '8元');
  assert.equal(checkCalculation('t=4，两者相差0元。', pair)[0]?.agrees, true);
  const difference = { label: '差额', unit: '元', axis: 't', steps: [
    { id: 'diff', op: 'mul', args: ['t', 4] }, { id: 'gap', op: 'sub', args: ['diff', 16] },
  ] };
  const triple = parseViews({ ...amounts, views: [plans[1], difference, plans[0]] })!;
  const incorrect = parseViews({ ...amounts, views: [...plans, {
    ...difference, steps: [{ id: 'gap', op: 'sub', args: ['t', 1] }],
  }] })!;
  const phrase = '到10GB时相差24元。';
  assert.equal(checkCalculation(phrase, triple)[0]?.agrees, true);
  assert.equal(checkCalculation(phrase, incorrect)[0]?.agrees, false);
  assert.equal(checkCalculation('t=2，两者相差8元。', triple)[0]?.agrees, true);
  assert.deepEqual(checkCalculation('到10GB时相差24美元。', triple), []);
  for (const extra of [
    { ...difference, unit: '美元' }, { ...difference, label: '另一方案' },
    { ...difference, steps: [{ id: 'gap', op: 'mul', args: ['t', 2] }] },
  ]) assert.deepEqual(checkCalculation(phrase, parseViews({ ...amounts, views: [...plans, extra] })!), []);
  for (const text of ['到10GB时最多相差24元。', 't=4，两者相差-2元。', 't=3，两者相差约3元。',
    't=3，两者相差3元左右。', 't=10，可能相差24元。', 't=10，两者相差24%。']) {
    assert.deepEqual(checkCalculation(text, pair), [], text);
  }
});

test('the written precision distinguishes a rounded 0.1 from an explicit 0.10', () => {
  const sum = model([{ ...price, step: 0.01 }, qty], [total]);
  assert.deepEqual(checkCalculation('p=0.09,n=1,fee=0.1元', sum), []);
  assert.equal(checkCalculation('p=0.09,n=1,fee=0.10元', sum)[0]?.agrees, false);
  assert.equal(checkCalculation('p=0.1,n=1,fee=0.10元', sum)[0]?.agrees, true);
  assert.deepEqual(checkCalculation('p=0.09,n=1,fee=0元', sum), []);
  assert.equal(checkCalculation('p=0.09,n=1,fee=0.00元', sum)[0]?.agrees, false);
  const pair = parseViews({
    ...lines, views: lines.views.map((v, i) => ({ ...v, steps: [
      { id: 'v', op: 'add', args: ['t', i * 0.09] },
    ] })),
  })!;
  assert.deepEqual(checkCalculation('t=3，两者相差0.1。', pair), []);
  assert.equal(checkCalculation('t=3，两者相差0.10。', pair)[0]?.agrees, false);
});
