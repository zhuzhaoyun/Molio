import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { WIKI_QUERY_DIRECTIVE, type ChatMessage } from '@molio/contracts';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { setTimeout as delay } from 'node:timers/promises';
import { RunManager } from '../../src/core/RunManager.js';
import { ConversationService } from '../../src/core/conversations/service.js';
import { closeDatabase, listMessages, openDatabase } from '../../src/core/db.js';
import { runsRoutes } from '../../src/routes/runs.js';
import { createOpenUIHints } from '../../src/core/runtimes/openui-hint.js';

function openUIHint(message: string, history?: ChatMessage[], version?: number) {
  return createOpenUIHints(message, history)?.(version) ?? '';
}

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
