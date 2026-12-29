import { test } from 'node:test';
import assert from 'node:assert/strict';
import { WIKI_QUERY_DIRECTIVE, type ChatMessage } from '@molio/contracts';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { setTimeout as delay } from 'node:timers/promises';
import { RunManager } from '../../src/core/RunManager.js';
import { openUIHint } from '../../src/core/runtimes/openui-hint.js';

test('OpenUI capabilities stay inside an enabled KB conversation', t => {
  const old = process.env.VITE_MOLIO_OPENUI;
  t.after(() => {
    if (old == null) delete process.env.VITE_MOLIO_OPENUI;
    else process.env.VITE_MOLIO_OPENUI = old;
  });
  const first = WIKI_QUERY_DIRECTIVE + '\n复习词语';
  const message: ChatMessage = { role: 'user', id: '1', timestamp: 1, content: first };
  delete process.env.VITE_MOLIO_OPENUI;
  assert.equal(openUIHint(first, undefined, 1), '');
  process.env.VITE_MOLIO_OPENUI = '1';
  assert.equal(openUIHint(first), '');
  assert.equal(openUIHint(first, undefined, 3), '');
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
});

test('a stream-json runtime taking over a Codex KB thread receives the same enabled controls', async t => {
  // Fail before resolving any installed CLI if the test fixture is missing.
  const fakeClaude = realpathSync(join(process.cwd(), 'test/fixtures/fake-agents',
    process.platform === 'win32' ? 'fake-claude.cmd' : 'fake-claude.mjs'));
  const cwd = mkdtempSync(join(tmpdir(), 'molio-openui-handoff-'));
  const env = {
    MOLIO_DATA_DIR: cwd, MOLIO_CLAUDE_HOME: cwd, VITE_MOLIO_OPENUI: '1', FAKE_CLAUDE_ECHO_PROMPT: '1',
    CLAUDE_BIN: fakeClaude,
  };
  const previous = Object.entries(env).map(([key]) => [key, process.env[key]] as const);
  Object.assign(process.env, env);
  const manager = new RunManager();
  t.after(() => {
    manager.cancelAll();
    for (const [k, v] of previous) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    rmSync(cwd, { recursive: true, force: true });
  });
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
  assert.match(compact, /Flashcard/);
  assert.match(compact, /Checkbox/);
  assert.match(compact, /Source\("实际来源路径","本次读到的原文短句"\)/);
  assert.doesNotMatch(hint, /本次读到的原文短句/);
  assert.match(compact, /"condition":/);
  assert.doesNotMatch(compact, /SegmentedControl\(\$view|一次函数|反比例函数|二次函数|加速度|浓度|物质的量/);
  assert.equal(compact, openUIHint(WIKI_QUERY_DIRECTIVE + '\n换几组数据比较两种方案', undefined, 2));
  assert.equal(openUIHint('正常聊天', undefined, 2), '');
  delete process.env.VITE_MOLIO_OPENUI;
  assert.equal(openUIHint(WIKI_QUERY_DIRECTIVE + '\n换几个数', undefined, 2), '');
});
