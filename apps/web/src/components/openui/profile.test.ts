import assert from 'node:assert/strict';
import test from 'node:test';
import { decodeTrialMarker, encodeTrialMarker, readSnapshot } from '../../utils/sandboxSnapshot.ts';
import { fieldValues, inspectProgram, library } from './profile.ts';
import { parseViews } from '../../utils/calculationViews.ts';
import { defaultPanel } from './viewPanel.ts';

const program = [
  'root = Col([Title("讲解"),mode,Text($day == "晴天" ? "南门" : "东门"),stage,check,src])',
  '$day = "晴天"',
  '$step = 1',
  '$done = false',
  'mode = SegmentedControl($day,["晴天","雨天"],true)',
  'stage = Slider($step,1,3,1,"工序")',
  'check = Checkbox($done,"领设备",true)',
  'src = Source("wiki/手册.md")',
].join('\n');

test('only the chosen upstream components and the vault source binding are available', () => {
  assert.deepEqual(Object.keys(library.components).sort(),
    ['Col','Card','Grid','Title','Text','Caption','Divider','Flashcard','Checkbox','SegmentedControl','Tabs','Slider','Source','Calculation'].sort());
  const panel = inspectProgram(program);
  assert.ok(panel);
  assert.deepEqual(panel.sources, [{ path: 'wiki/手册.md' }]);
  assert.deepEqual(panel.initial, { $day: '晴天', $step: 1, $done: false });
  const saved = { $day: '雨天', $step: 3, $done: true };
  assert.deepEqual(fieldValues(panel.fields, { ...saved, extra: 'ignored' }), saved);
  for (const bad of [{ $day: 'hello' }, { $done: 1 }, { $step: -1 }, { $step: 1.1 }, { $step: Infinity }]) {
    assert.equal(fieldValues(panel.fields, { ...saved, ...bad }), null);
  }
});

test('accept compact numeric comparisons in explanations and keep markup out', () => {
  assert.ok(inspectProgram(program.replace('南门', 'a>0 开口向上，a<0 开口向下')));
  for (const value of ['<br>', '</a>', '<img src=local>', '<!-- note -->', '[link](local)']) {
    assert.equal(inspectProgram(program.replace('南门', value)), null, value);
  }
});

test('reject invalid content before rendering, including saved and partial answers', () => {
  for (const text of [
    program.replace('wiki/手册.md', '../file'),
    program.replace('wiki/手册.md', 'https://example.org'),
    program.replace('wiki/手册.md', 'file:///tmp/file'),
    program.replace('南门', '[打开](https://example.org)'),
    program.replace('stage,', 'HtmlView("x"),'),
    program.replace('stage,', 'Image("external"),'),
    program.replace('mode,', 'Link("open","x"),'),
    program.replace('true)', 'true, @OpenUrl("u"))'),
    program.replace('true)', 'true, @ToAssistant("x"))'),
    program + '\nmore = Query("list")',
    program + '\nsend = Mutation("delete")',
    program + '\n$day = "雨天"',
    program.replace('mode,', 'mode,mode,'),
    program.replace('1,3,1', '1,3,0'),
    program.replace('1,3,1', '1,3000,1'),
    program.replace('$done = false', '$done = "false"'),
    program.replace('领设备', 'a'.repeat(601)),
    program.slice(0, -2), program.repeat(70),
  ]) assert.equal(inspectProgram(text), null, text.slice(-50));
  const head = program.split('src =')[0];
  assert.ok(inspectProgram(head, true));
  assert.equal(inspectProgram(head), null);
  assert.equal(inspectProgram(program.replace('stage,', 'HtmlView("x"),'), true), null);
});

test('shared note encoding keeps OpenUI and rule sandbox markers distinct', () => {
  const prefix = '<!-- molio-openui-v1 ';
  const data = { code: program, values: { $done: false } };
  const marker = encodeTrialMarker(prefix, data);
  assert.ok(marker);
  assert.deepEqual(decodeTrialMarker(prefix, marker + '\n\n# 讲解'), data);
  assert.equal(decodeTrialMarker(prefix, marker.substring(0, marker.length - 2)), null);
  assert.equal(decodeTrialMarker(prefix, '<!-- molio-sandbox-v1 dGVzdA== -->'), null);
  assert.equal(readSnapshot(marker), null);
  assert.equal(encodeTrialMarker(prefix, 'x'.repeat(262144)), null);
});

test('one direct calculation slot accepts a read-only result and local inputs', () => {
  const linked = program.replace('Title("讲解")', 'Calculation(),Title("讲解"),Text($result)') + '\n$result = ""';
  const parsed = inspectProgram(linked);
  assert.equal(parsed?.calculation, true);
  assert.deepEqual(parsed?.initial, inspectProgram(program)?.initial);
  for (const edited of [
    linked.replace('Calculation()', 'Calculation(),Calculation()'),
    linked.replace('Calculation()', 'Calculation("formula")'),
    linked.replace('Calculation()', 'Card([Calculation()], "soft")'),
    linked.replace('Calculation()', 'nested') + '\nnested = Calculation()',
    linked.replace('$result = ""', '$result = "fake"'),
    linked.replace('$result = ""', '$result = true').replace('Checkbox($done', 'Checkbox($result'),
    linked.replace('$result = ""', '$result = "晴天"').replace('Control($day', 'Control($result'),
  ]) assert.equal(inspectProgram(edited), null);
});

const indexed = [
  '$tab = 0',
  'root = Col([Title("三种路线"), Tabs($tab, ["步行","骑行","公交"]), Text($tab == 0 ? "北门" : ($tab == 1 ? "东门" : "南门")), Source("wiki/交通.md")])',
].join('\n');

test('accept literal state declarations before the root and validate indexed selections on replay', () => {
  const panel = inspectProgram(indexed);
  assert.ok(panel);
  assert.deepEqual(panel.initial, { $tab: 0 });
  assert.deepEqual(fieldValues(panel.fields, { $tab: 2 }), { $tab: 2 });
  for (const bad of [-1, 1.2, 3, '2', '骑行', true, null]) {
    assert.equal(fieldValues(panel.fields, { $tab: bad }), null);
  }
  assert.ok(inspectProgram(indexed.split('\n').reverse().join('\n')));
  assert.ok(inspectProgram('$day = "晴天"\n' + program.replace('$day = "晴天"\n', '')));
});

test('the indexed switch alias cannot enable extra commands, free-form controls or hidden components', () => {
  for (const code of [
    indexed.replace('= 0\n', '= 3\n'), indexed.replace('= 0\n', '= 0.5\n'),
    indexed.replace('"步行","骑行","公交"', '"步行"'),
    indexed.replace('"公交"', '"公交","火车","地铁"'),
    indexed.replace('"公交"', '"骑行"'), indexed.replace('"公交"', '""'),
    indexed.replace('"公交"', 'Image("https://untrusted.invalid")'),
    indexed.replace('"公交"])', '"公交"], @ToAssistant("go"))'),
    indexed.replace('"公交"])', '"公交"], true)'),
    indexed.replace('Tabs($tab', 'Tabs(0'), indexed.replace('Tabs(', 'UnknownTabs('),
    indexed.replace('Tabs(', '@Tabs('), indexed.replace('wiki/交通.md', '../交通.md'),
    indexed.replace('Tabs(', 'Checkbox($tab,"check",true),Tabs('),
    indexed.replace('= 0\n', '= HtmlView("x")\n'),
    'view = Title("路线")\n' + indexed.replace('Title("三种路线")', 'view'),
  ]) {
    assert.equal(inspectProgram(code), null, code);
    assert.equal(inspectProgram(code, true), null, code);
  }
});

test('standalone Source accepts one literal excerpt and never silently drops a malformed quote', () => {
  const withSource = (extra: string) => program.replace('Source("wiki/手册.md")', 'Source("raw/手册.txt", ' + extra + ')');
  assert.deepEqual(inspectProgram(withSource('"带好设备"'))?.sources, [{ path: 'raw/手册.txt', quote: '带好设备' }]);
  for (const extra of ['""', '"  "', 'true', 'null', '$day', '"原句", "另一个"', JSON.stringify('a'.repeat(241))]) {
    assert.equal(inspectProgram(withSource(extra)), null, extra);
  }
});

test('inline notes share the SDK selector and cannot add controls, sources or actions', () => {
  const make = (at: number, note: string) => parseViews({
    version: 1, kind: 'rule-sandbox', template: 'calculation', title: '对照',
    params: [{ id: 't', label: '时间', min: -3, max: 10, value: 2 }],
    views: ['甲', '乙', '丙', '丁'].map((label, i) => ({ label, axis: 't',
      note: i === 0 ? note : { param: 't', at, below: '提前', equal: '准时', above: '迟到' },
      steps: [{ id: 'out', label: '读数', op: 'mul', args: ['t', i + 1] }] })),
    sources: [{ path: 'wiki/路线.md' }],
  })!;
  for (const at of [-1.5, 0, 1e-7]) {
    const group = make(at, '把 "乙" 与甲比较。');
    const code = defaultPanel(group);
    const profile = inspectProgram(code, false, group);
    assert.deepEqual(profile?.initial, { $view: '甲' }, code);
    assert.deepEqual(profile?.inputKeys, ['$t']);
    assert.deepEqual(profile?.sources, group.spec.sources);
    assert.equal(code.match(/^\$t = 0$/gm)?.length, 1);
  }
  for (const note of ['</a>', '[跳转](https://example.org)', '<img src=x>']) {
    const group = make(0, note);
    assert.equal(inspectProgram(defaultPanel(group), false, group), null);
  }
  const crafted = make(0, '"), Source("other.md"), Checkbox($bad, "x"), Text("');
  const checked = inspectProgram(defaultPanel(crafted), false, crafted);
  if (checked) {
    assert.deepEqual(checked.initial, { $view: '甲' });
    assert.deepEqual(checked.sources, crafted.spec.sources);
  }
});

test('linked charts require one ordered selector and only allow engine inputs as read-only variables', () => {
  const group = parseViews({
    version: 1, kind: 'rule-sandbox', template: 'calculation', title: '时间',
    params: [{ id: 't', label: '时间', min: 1, max: 10, value: 2 }],
    views: ['甲','乙'].map((label,i) => ({ label, axis: 't',
      steps: [{ id: 'out', label: '读数', op: 'mul', args: ['t', i + 1] }] })),
    sources: [{ path: 'wiki/路线.md' }],
  })!;
  assert.ok(group);
  const text = [
    'root = Col([Title("时间"), SegmentedControl($view, ["甲","乙"],true), Calculation(), Text($result), Text($t > 3 ? "慢" : "快"), Source("wiki/路线.md")])',
    '$t = 0', '$view = "甲"', '$result = ""',
  ].join('\n');
  const profile = inspectProgram(text, false, group);
  assert.deepEqual(profile?.inputKeys, ['$t']);
  assert.deepEqual(profile?.initial, { $view: '甲' });
  for (const code of [
    text.replace('"甲","乙"', '"乙","甲"'),
    text.replace('"甲","乙"', '"甲","丙"'),
    text.replaceAll('$view', '$other'),
    text.replace('Calculation(), ', ''),
    text.replace('Calculation()', 'Slider($t, 0,10,1,"第二个输入"), Calculation()'),
    text.replace('$t = 0', '$t = 9'),
    text.replaceAll('$t', '$invented'),
    text.replace('$result = ""', '$result = "假结果"'),
  ]) assert.equal(inspectProgram(code, false, group), null, code);
});
