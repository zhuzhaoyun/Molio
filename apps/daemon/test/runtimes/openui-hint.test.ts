import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { WIKI_QUERY_DIRECTIVE, type AgentEvent, type ChatMessage } from '@molio/contracts';
import { copyFileSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { setTimeout as delay } from 'node:timers/promises';
import { RunManager } from '../../src/core/RunManager.js';
import { ConversationService } from '../../src/core/conversations/service.js';
import { closeDatabase, listMessages, openDatabase } from '../../src/core/db.js';
import { runsRoutes } from '../../src/routes/runs.js';
import { CLAUDE_CARD_DELIVERY, CODEX_CARD_DELIVERY, createOpenUIHints } from '../../src/core/runtimes/openui-hint.js';

function openUIHint(message: string, history?: ChatMessage[], version?: number) {
  return createOpenUIHints(message, history)?.(version) ?? '';
}

test('only native Claude v2 gets the compact instructions, once per preference change', t => {
  const old = process.env.VITE_MOLIO_OPENUI;
  process.env.VITE_MOLIO_OPENUI = '1';
  t.after(() => {
    if (old === undefined) delete process.env.VITE_MOLIO_OPENUI;
    else process.env.VITE_MOLIO_OPENUI = old;
  });
  const first = WIKI_QUERY_DIRECTIVE + '\n为什么结果会不同？';
  const shared = openUIHint(first, undefined, 2);
  const codex = createOpenUIHints(first, undefined, CODEX_CARD_DELIVERY)!(2);
  const next = createOpenUIHints(first, undefined, CLAUDE_CARD_DELIVERY)!;
  const hint = next(2);
  assert.equal(hint, CLAUDE_CARD_DELIVERY);
  assert.ok(Buffer.byteLength(hint) < 0.6 * Buffer.byteLength(shared),
    'keep the fast path substantially smaller than the generic v2 schema');
  assert.equal(hint.match(/<system-hint>/g)?.length, 1);
  assert.equal(hint.match(/独立成段/g)?.length, 1);
  assert.doesNotMatch(hint, /commentary|Tabs\(/);
  assert.ok(codex.startsWith(shared));
  assert.match(codex, /commentary/);
  assert.doesNotMatch(codex, /独立成段/);
  for (const v2 of [shared, codex, hint]) {
    assert.equal(v2.match(/参数名=值时，结果名=值/g)?.length, 1);
    assert.match(v2, /全部输入.*标签.*单位/);
    assert.doesNotMatch(v2, /水箱|交期|补货点/);
  }
  for (const version of [0, 1]) {
    assert.doesNotMatch(openUIHint(first, undefined, version), /参数名=值时/);
  }
  assert.equal(next(2), '');
  assert.equal(next(0), openUIHint(first, undefined, 0));
  assert.equal(next.isV2(), false);
  assert.equal(next(2), hint);
  assert.equal(next.isV2(), true);
  assert.equal(next(1), openUIHint(first, undefined, 1));
  assert.equal(next.isV2(), false);
  assert.equal(createOpenUIHints('普通会话', undefined, CLAUDE_CARD_DELIVERY), undefined);
});

test('Claude examples use literal card fences and demonstrate a single shared axis', () => {
  const hint = CLAUDE_CARD_DELIVERY;
  // Literal language tags matter. A plain JSON fence is ordinary code.
  const examples = [...hint.matchAll(/^```(\S+)\n([\s\S]*?)\n```$/gm)];
  assert.deepEqual(examples.map(m => m[1]).sort(), ['openui', 'rule-sandbox']);
  const card = (name: string) => examples.find(m => m[1] === name)?.[2] ?? '';
  const graph = JSON.parse(card('rule-sandbox'));
  assert.equal(graph.kind, 'rule-sandbox');
  assert.equal(graph.template, 'calculation');
  assert.equal(graph.version, 1);
  assert.ok(graph.sources[0].path && graph.sources[0].quote);
  assert.equal(graph.params.length, 1);
  assert.equal(graph.views.length, 2);
  for (const view of graph.views) {
    assert.equal(view.axis, graph.params[0].id);
    assert.equal(view.params, undefined, 'avoid introducing extra controls in the simple example');
    assert.equal(view.steps.length, 1);
    assert.ok(view.steps[0].args.includes(view.axis));
  }
  assert.match(card('openui'), /^root = Col\(.+Source\(.+\n\$\w+ = /);
  for (const id of ['SegmentedControl', 'Slider', 'Checkbox', 'Flashcard', 'Calculation', 'Source']) {
    assert.ok(hint.includes(id + '('), id);
  }
  assert.match(hint, /\$result/);
  assert.match(hint, /"condition":/);
  assert.match(hint, /原文/);
  assert.match(hint, /单个数值.*静态/);
});

test('OpenUI defaults on only for a capable client in a KB conversation, unless disabled by deployment', t => {
  const old = process.env.VITE_MOLIO_OPENUI;
  t.after(() => {
    if (old == null) delete process.env.VITE_MOLIO_OPENUI;
    else process.env.VITE_MOLIO_OPENUI = old;
  });
  const first = WIKI_QUERY_DIRECTIVE + '\n复习词语';
  const message: ChatMessage = { role: 'user', id: '1', timestamp: 1, content: first };
  delete process.env.VITE_MOLIO_OPENUI;
  assert.match(openUIHint(first, undefined, 2), /calculation.views/);
  assert.equal(openUIHint(first), '');
  assert.equal(openUIHint(first, undefined, 3), '');
  const off = openUIHint(first, undefined, 0);
  assert.match(off, /动态交互已关闭/);
  assert.match(off, /除非用户明确要求代码.*HTML/);
  assert.match(off, /rule-sandbox.*quiz/);
  assert.doesNotMatch(off, /SegmentedControl|Checkbox|Flashcard/);
  assert.equal(openUIHint('写一段 HTML', [], 0), '');
  const enabled = openUIHint(first, undefined, 1);
  assert.match(enabled, /Flashcard/);
  assert.match(enabled, /Calculation\(\)/);
  assert.match(enabled, /\$result = ""/);
  assert.doesNotMatch(enabled, /库存|交期|采购|补货/);
  assert.equal(openUIHint('再来一张', [message], 1), enabled);
  assert.equal(openUIHint('再来一张', [message]), '');
  assert.equal(openUIHint('复习词语', [], 1), '');
  assert.equal(openUIHint('复习词语', [{ ...message, role: 'assistant' }], 1), '');
  assert.equal(openUIHint('引用\n' + first, [], 1), '');
  for (const value of ['0', 'false', 'unknown']) {
    process.env.VITE_MOLIO_OPENUI = value;
    assert.equal(openUIHint(first, undefined, 0), '');
    assert.equal(openUIHint(first, undefined, 1), '');
    assert.equal(openUIHint(first, undefined, 2), '');
  }
});

function fixture(t: TestContext, multiTurn = false) {
  // Fail before resolving any installed CLI if the test fixture is missing.
  const fakeClaude = realpathSync(join(process.cwd(), 'test/fixtures/fake-agents',
    process.platform === 'win32' ? 'fake-claude.cmd' : 'fake-claude.mjs'));
  const cwd = mkdtempSync(join(tmpdir(), 'molio-openui-handoff-'));
  const env = {
    MOLIO_DATA_DIR: cwd, MOLIO_CLAUDE_HOME: cwd, VITE_MOLIO_OPENUI: '1', FAKE_CLAUDE_ECHO_PROMPT: '1',
    CLAUDE_BIN: fakeClaude, FAKE_CLAUDE_MULTI_TURN: multiTurn ? '1' : '0',
  };
  const previous = Object.entries(env).map(([key]) => [key, process.env[key]] as const);
  Object.assign(process.env, env);
  const manager = new RunManager();
  t.after(() => {
    manager.cancelAll();
    if (multiTurn) closeDatabase();
    for (const [k, v] of previous) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    rmSync(cwd, { recursive: true, force: true });
  });
  return { manager, cwd };
}

test('Claude Code uses native partials in a capable KB process and respects live opt-out and re-enable', async t => {
  const { cwd, manager } = fixture(t, true);
  const lead = '两条路线用时不同。';
  const text = lead + '\n\n```openui\nroot = Col([Title("路线")])\n```';
  const cli = join(cwd, process.platform === 'win32' ? 'claude.cmd' : 'claude.mjs');
  writeFileSync(join(cwd, 'claude.mjs'), `#!/usr/bin/env node
import { appendFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
if (process.argv.includes('--version')) { console.log('2.1.357 (Claude Code)'); process.exit(0); }
const args = process.argv.slice(2);
const text = ${JSON.stringify(text)};
function emit(o) { console.log(JSON.stringify(o)); }
for await (const line of createInterface({ input: process.stdin })) {
  const prompt = JSON.parse(line).message.content;
  appendFileSync('calls.jsonl', JSON.stringify({ pid: process.pid, args, prompt }) + '\\n');
  if (args.includes('--include-partial-messages')) {
    emit({ type: 'stream_event', event: { type: 'message_start', message: { id: 'm' } } });
    emit({ type: 'stream_event', event: { type: 'content_block_start', index: 0, content_block: { type: 'text' } } });
    emit({ type: 'stream_event', event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } } });
  }
  emit({ type: 'assistant', message: { id: 'm', content: [{ type: 'text', text }] } });
  emit({ type: 'result' });
}
`, { mode: 0o755 });
  if (process.platform === 'win32') writeFileSync(cli, '@node "%~dp0claude.mjs" %*\r\n');
  process.env.CLAUDE_BIN = cli;
  writeFileSync(join(cwd, 'config.json'), JSON.stringify({ aiPermissionMode: 'readonly' }));
  const kb = WIKI_QUERY_DIRECTIVE + '\n为什么？';
  const saved: string[] = [];
  const start = (message: string, openUIVersion?: 0 | 1 | 2) => manager.createRun({
    agentId: 'claude', conversationId: 'kb', cwd, message, openUIVersion,
    onTurnComplete: value => { saved.push(value); },
  });
  let count = 0;
  const cursors = new Map<string, number>();
  async function check(id: string, expected: boolean, hint = expected) {
    for (let i = 0; !saved.length && i < 200; i++) await delay(25);
    assert.deepEqual(saved.splice(0), [text]);
    const calls = readFileSync(join(cwd, 'calls.jsonl'), 'utf8').trim().split('\n');
    assert.equal(calls.length, ++count);
    const { args, pid, prompt } = JSON.parse(calls.at(-1)!);
    assert.ok(args.includes('--restricted') && !args.includes('--dangerously-skip-permissions'));
    assert.equal(prompt.includes('独立成段'), hint);
    assert.equal(prompt.includes(CLAUDE_CARD_DELIVERY), hint);
    if (hint) assert.equal(prompt.match(/【Molio 可用交互】/g)?.length, 1);
    assert.doesNotMatch(prompt, /commentary/);
    const records = manager.getBufferedEvents(id, cursors.get(id))!;
    cursors.set(id, records.at(-1)!.id);
    const turn = records.map(e => e.data as AgentEvent);
    assert.deepEqual(turn.filter(e => e.type === 'answer_preview'), expected ? [{ type: 'answer_preview', text: lead }] : []);
    const deltas = turn.filter(e => e.type === 'text_delta');
    assert.deepEqual(deltas.map(e => e.delta), expected ? [lead, text.slice(lead.length)] : [text]);
    assert.equal(!!deltas.at(-1)?.standalone, expected);
    return { args, pid };
  }
  const id = await start(kb, 2);
  const first = await check(id, true);
  assert.ok(first.args.includes('--include-partial-messages'));
  for (const [version, sendHint] of [[2, false], [0, false], [2, true]] as const) {
    manager.sendMessage(id, '换一组数据', version);
    const next = await check(id, version === 2, sendHint);
    assert.equal(next.pid, first.pid);
  }
  const off = await start(kb, 0);
  const disabled = await check(off, false);
  manager.sendMessage(off, '重新开启', 2);
  assert.equal((await check(off, true)).pid, disabled.pid);
  for (const [message, version, enabled] of [[kb, 1, '1'], [kb, undefined, '1'], ['普通对话', 2, '1'], [kb, 2, '0']] as const) {
    process.env.VITE_MOLIO_OPENUI = enabled;
    assert.ok(!(await check(await start(message, version), false)).args.includes('--include-partial-messages'));
  }
  const fallback = cli.replace(/claude\.(cmd|mjs)$/, 'openclaude.$1');
  copyFileSync(cli, fallback);
  process.env.CLAUDE_BIN = fallback;
  process.env.VITE_MOLIO_OPENUI = '1';
  assert.ok(!(await check(await start(kb, 2), false)).args.includes('--include-partial-messages'));
});

test('a live KB process updates controls once per change without changing stored messages or ordinary chat', async t => {
  const { manager, cwd } = fixture(t, true);
  const db = openDatabase(cwd);
  const conversations = new ConversationService(db);
  const routes = runsRoutes(db, manager, conversations);
  async function start(message: string) {
    const conversationId = conversations.createDesktopConversation('test').id;
    const turns: { text: string; durationMs?: number }[] = [];
    const id = await manager.createRun({
      agentId: 'claude', cwd, conversationId, message,
      onTurnComplete: (text, _tools, _id, durationMs) => { turns.push({ text, durationMs }); },
    });
    async function next() {
      for (let i = 0; turns.length === 0 && i < 200; i++) await delay(25);
      assert.equal(turns.length, 1);
      const turn = turns.shift()!;
      assert.ok(turn.durationMs != null && turn.durationMs >= 0, 'each reused process turn must be timed');
      return turn.text;
    }
    assert.doesNotMatch(await next(), /SegmentedControl/);
    const send = (message: string, openUIVersion?: unknown) => routes.request('/' + id + '/messages', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ message, openUIVersion }),
    });
    assert.equal((await send('无效', '2')).status, 400);
    assert.equal(listMessages(db, conversationId).length, 0);
    return async (text: string, version?: number) => {
      assert.equal((await send(text, version)).status, 200);
      assert.equal(listMessages(db, conversationId).at(-1)?.content, text);
      return next();
    };
  }
  const follow = await start(WIKI_QUERY_DIRECTIVE + '\n第一问');
  assert.match(await follow('选择', 2), /calculation.views/);
  assert.equal(await follow('对照', 2), '对照');
  assert.equal(await follow('旧客户端不传版本'), '旧客户端不传版本');
  assert.match(await follow('关闭', 0), /动态交互已关闭/);
  assert.equal(await follow('继续', 0), '继续');
  assert.match(await follow('重开', 2), /calculation.views/);
  const normal = await start('普通对话');
  assert.equal(await normal('下一问', 2), '下一问');
});

test('a stream-json runtime taking over a Codex KB thread receives the same enabled controls', async t => {
  const { manager, cwd } = fixture(t);
  const history: ChatMessage[] = [
    { role: 'user', agentId: 'codex', id: '1', timestamp: 1, content: WIKI_QUERY_DIRECTIVE + '\n先做一张翻卡' },
    { role: 'assistant', agentId: 'codex', id: '2', timestamp: 2, content: '上次的卡片' },
  ];
  async function prompt(openUIVersion?: number, messages = history) {
    let echoed = '';
    const id = await manager.createRun({
      agentId: 'claude', conversationId: 'handoff', cwd, history: messages, openUIVersion,
      message: '切换对比', onTurnComplete: text => { echoed = text; },
    });
    for (let i = 0; !manager.isTerminal(id) && i < 200; i++) await delay(25);
    assert.ok(manager.isTerminal(id), 'expected the local fixture to exit');
    assert.ok(echoed.endsWith('切换对比'));
    return echoed;
  }
  assert.doesNotMatch(await prompt(), /SegmentedControl/);
  assert.doesNotMatch(await prompt(1, []), /SegmentedControl/);
  const enabled = await prompt(1);
  assert.match(enabled, /SegmentedControl\(\$mode, \["甲","乙","丙"\], true\)/);
  assert.doesNotMatch(enabled, /Tabs\(/);
  // The capability must survive without bringing another runtime's transcript along.
  assert.doesNotMatch(enabled, /上次的卡片|先做一张翻卡/);
  const native = await prompt(2);
  assert.ok(native.includes(CLAUDE_CARD_DELIVERY));
  assert.doesNotMatch(native, /上次的卡片|先做一张翻卡|commentary/);
});

test('linked charts share the calculation vocabulary and do not select by subject', t => {
  const old = process.env.VITE_MOLIO_OPENUI;
  process.env.VITE_MOLIO_OPENUI = '1';
  t.after(() => {
    if (old === undefined) delete process.env.VITE_MOLIO_OPENUI;
    else process.env.VITE_MOLIO_OPENUI = old;
  });
  const hint = openUIHint(WIKI_QUERY_DIRECTIVE + '\n切换图象', undefined, 1);
  assert.match(hint, /SegmentedControl\(\$view/);
  assert.match(hint, /Text\(\$result\)/);
  assert.match(hint, /"views":\[/);
  assert.match(hint, /"axis":"x"/);
  assert.match(hint, /"condition":\{"op":">=","value":\d+,"yes":"[^"]+","no":"[^"]+"\}/);
  assert.match(hint, /禁止枚举/);
  assert.doesNotMatch(hint, /一次函数|反比例函数|二次函数|加速度|浓度|物质的量/);
  assert.equal(hint, openUIHint(WIKI_QUERY_DIRECTIVE + '\n比较两条业务曲线', undefined, 1));
  assert.equal(openUIHint('切换图象', undefined, 1), '');
  const compact = openUIHint(WIKI_QUERY_DIRECTIVE + '\n自己换几个数对照', undefined, 2);
  assert.doesNotMatch(hint, /"note":/);
  assert.match(compact, /calculation.views/);
  assert.match(compact, /"note":\{"param":"k","at":0,"below":/);
  assert.match(compact, /只输出一个 rule-sandbox/);
  assert.match(compact, /单项|单条/);
  assert.match(compact, /普通查询/);
  assert.match(compact, /每步写 id、label、op、args/);
  assert.match(compact, /不必明说.*拖动/);
  assert.match(compact, /同一输入.*多种关系/);
  assert.match(compact, /单个数值.*静态/);
  assert.match(compact, /复用本轮.*来源/);
  assert.match(compact, /来源文件.*搜索.*分开/);
  assert.match(compact, /不报.*工具名/);
  assert.match(compact, /操作提示由界面/);
  assert.doesNotMatch(compact, /加入对比|开元|稀释|小车|碰不到/);
  assert.match(compact, /Flashcard/);
  assert.match(compact, /Checkbox/);
  assert.match(compact, /Source\("实际来源路径","本次读到的原文短句"\)/);
  assert.doesNotMatch(hint, /本次读到的原文短句/);
  assert.match(compact, /"condition":/);
  assert.doesNotMatch(compact, /SegmentedControl\(\$view|一次函数|反比例函数|二次函数|加速度|浓度|物质的量/);
  assert.equal(compact, openUIHint(WIKI_QUERY_DIRECTIVE + '\n换几组数据比较两种方案', undefined, 2));
  assert.equal(openUIHint('正常聊天', undefined, 2), '');
  process.env.VITE_MOLIO_OPENUI = '0';
  assert.equal(openUIHint(WIKI_QUERY_DIRECTIVE + '\n换几个数', undefined, 2), '');
});
