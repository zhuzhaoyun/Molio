import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { parse } from 'smol-toml';
import { WIKI_QUERY_DIRECTIVE } from '@molio/contracts';
import { RunManager } from '../../src/core/RunManager.js';
import { agentsRoutes } from '../../src/routes/agents.js';
import { codexLaunch, codexSettings, discoverLocal, saveCodexSettings } from '../../src/core/runtimes/codex-settings.js';

let dir: string;
let native: string;
const saved = { ...process.env };
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'molio-codex-'));
  native = path.join(dir, 'native');
  fs.mkdirSync(native);
  process.env.MOLIO_DATA_DIR = dir;
  process.env.MOLIO_CODEX_HOME = native;
  fs.writeFileSync(path.join(native, 'config.toml'), 'model = "gpt-6-test"\nmodel_reasoning_effort = "high"');
  fs.writeFileSync(path.join(native, 'auth.json'), '{"auth_mode":"chatgpt","tokens":{"access_token":"private"}}');
  fs.writeFileSync(path.join(native, 'models_cache.json'), JSON.stringify({ models: [
    { slug: 'gpt-6-test', display_name: 'GPT Test', visibility: 'list', supported_reasoning_levels: [{ effort: 'high' }] },
    { slug: 'hidden', visibility: 'hide' }, { slug: 'gpt-6-test', visibility: 'list' },
  ] }));
});
afterEach(() => {
  for (const key of ['MOLIO_DATA_DIR', 'MOLIO_CODEX_HOME']) {
    if (saved[key] === undefined) delete process.env[key];
    else process.env[key] = saved[key];
  }
  fs.rmSync(dir, { recursive: true, force: true });
});

test('runtime list uses visible CLI models and actual default, even after refresh', async () => {
  const rm = new RunManager({ resolveCandidates: async () => [] });
  const app = agentsRoutes(rm);
  const get = async () => (await rm.detectAgentsAsync()).find(a => a.id === 'codex')!;
  assert.deepEqual((await get()).models.map(m => m.id), ['gpt-6-test']);
  assert.equal((await get()).defaultModel?.label, 'GPT Test');
  assert.equal(codexSettings().auth, 'chatgpt');
  assert.deepEqual(codexSettings().models[0]?.efforts, ['high']);
  const res = await app.request('/codex/provider', { method: 'PUT', body: JSON.stringify({
    presetId: 'official', model: 'gpt-new', effort: 'medium',
  }) });
  assert.equal(res.status, 200);
  assert.equal((await get()).defaultModel?.id, 'gpt-new');
  assert.equal(codexLaunch().model, 'gpt-new');
  assert.ok(codexLaunch().args.includes('model_reasoning_effort=medium'));
  fs.writeFileSync(path.join(native, 'models_cache.json'), 'broken');
  assert.equal(codexSettings().model, 'gpt-new');
  assert.equal(codexSettings().models.length, 0);
});

test('isolates provider settings, credentials and endpoint changes, preserves native login', () => {
  const snapshot = () => fs.readdirSync(native).map(f => fs.readFileSync(path.join(native, f), 'utf8'));
  const before = snapshot();
  const opts = { presetId: 'custom', model: 'model-a', baseUrl: 'https://example.org/v1' };
  saveCodexSettings({ ...opts, apiKey: 'secret-test' });
  saveCodexSettings({ ...opts, model: 'model-b' });
  const launch = codexLaunch();
  assert.equal(launch.env.MOLIO_CODEX_PROVIDER_KEY, 'secret-test');
  assert.equal(launch.model, 'model-b');
  assert.equal(JSON.stringify(codexSettings()).includes('secret-test'), false);
  assert.equal(JSON.stringify(launch.args).includes('secret-test'), false);
  const config = fs.readFileSync(path.join(launch.env.CODEX_HOME!, 'config.toml'), 'utf8');
  assert.match(config, /wire_api = "responses"/);
  assert.equal(config.includes('secret-test'), false);
  assert.equal(parse(config).model_provider, 'molio');
  saveCodexSettings({ ...opts, baseUrl: 'https://different.example/v1' });
  assert.equal(codexLaunch().env.MOLIO_CODEX_PROVIDER_KEY, undefined);
  saveCodexSettings({ presetId: 'official' });
  assert.equal(codexSettings().model, 'gpt-6-test');
  assert.equal(codexSettings().auth, 'chatgpt');
  assert.deepEqual(snapshot(), before);
});

test('rejects unsupported protocols, credential-bearing URLs and invalid preferences', () => {
  for (const input of [
    { presetId: 'custom', model: 'x', baseUrl: 'https://x.test', wireApi: 'chat' },
    { presetId: 'custom', model: 'x', baseUrl: 'https://user:secret@example.org' },
    { presetId: 'official', effort: 'wrong' }, { presetId: 'unknown' },
    { presetId: 'ollama', model: '' }, { presetId: 'official', model: '--help' },
  ]) assert.throws(() => saveCodexSettings(input));
});

test('local discovery is restricted to loopback, handles offline and duplicate models', async () => {
  const mock: typeof fetch = async (url, init) => {
    assert.equal(String(url), 'http://127.0.0.1:11434/v1/models');
    assert.equal(init?.redirect, 'error');
    return Response.json({ data: [{ id: 'qwen:8b' }, { id: 'qwen:8b' }] });
  };
  assert.deepEqual((await discoverLocal('ollama', mock)).map(m => m.id), ['qwen:8b']);
  await assert.rejects(discoverLocal('custom', mock));
  await assert.rejects(discoverLocal('lmstudio', async () => new Response(null, { status: 503 })));
  saveCodexSettings({ presetId: 'ollama', model: 'qwen:8b' });
  assert.equal(codexSettings().auth, 'none');
  assert.equal(codexLaunch().env.MOLIO_CODEX_PROVIDER_KEY, undefined);
});

test('a stale agent scan cannot replace a newer model choice', async () => {
  let release!: () => void;
  const wait = new Promise<void>(done => { release = done; });
  let first = true;
  const rm = new RunManager({ resolveCandidates: async def => {
    if (def.id === 'claude' && first) { first = false; await wait; }
    return [];
  } });
  const oldScan = rm.detectAgentsAsync();
  await new Promise<void>(done => setImmediate(done));
  saveCodexSettings({ presetId: 'official', model: 'gpt-new' });
  rm.invalidateAgentCache();
  const newScan = rm.detectAgentsAsync();
  release();
  await oldScan;
  assert.equal((await newScan).find(a => a.id === 'codex')?.defaultModel?.id, 'gpt-new');
  assert.equal((await rm.detectAgentsAsync()).find(a => a.id === 'codex')?.defaultModel?.id, 'gpt-new');
});

test('Codex sends a separate answer and a fenced card in one protected KB turn only for a capable client', async t => {
  const cli = path.join(dir, process.platform === 'win32' ? 'cards.cmd' : 'cards.mjs');
  const card = ['```openui', 'root = Col([Text("示例"), Source("test.md")])', '```'].join('\n');
  const lead = '两次经过同一位置，运动方向相反。';
  const record = path.join(dir, 'calls.jsonl');
  fs.writeFileSync(path.join(dir, 'cards.mjs'), `#!/usr/bin/env node
import {appendFileSync} from 'node:fs';
if (process.argv.includes('--version')) console.log('codex-cli 0.178.0');
else {
  let prompt = '';
  for await (const chunk of process.stdin) prompt += chunk;
  appendFileSync(${JSON.stringify(record)}, JSON.stringify({prompt,args:process.argv.slice(2)})+'\\n');
  function item(item) { console.log(JSON.stringify({type:'item.completed',item})) }
  item({type:'command_execution',id:'t',command:'cat test.md',aggregated_output:'资料',exit_code:0});
  item({type:'agent_message',text:${JSON.stringify(lead)}});
  item({type:'agent_message',text:${JSON.stringify(card)}});
  console.log('{"type":"turn.completed"}');
}
`, { mode: 0o755 });
  if (process.platform === 'win32') fs.writeFileSync(cli, '@node "%~dp0cards.mjs" %*\r\n');
  fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({
    agents: { codex: { env: { CODEX_BIN: cli } } }, aiPermissionMode: 'readonly',
  }));
  const before = process.env.VITE_MOLIO_OPENUI;
  const rm = new RunManager();
  t.after(() => {
    rm.cancelAll();
    if (before == null) delete process.env.VITE_MOLIO_OPENUI;
    else process.env.VITE_MOLIO_OPENUI = before;
  });
  const kb = WIKI_QUERY_DIRECTIVE + '\n为什么？';
  let runs = 0;
  for (const [message, version, enabled, expected] of [
    [kb, 2, '1', true], [kb, 0, '1', false], [kb, 1, '1', false],
    ['普通消息', 2, '1', false], [kb, 2, '0', false],
  ] as const) {
    process.env.VITE_MOLIO_OPENUI = enabled;
    const saved: string[] = [];
    const id = await rm.createRun({
      agentId: 'codex', conversationId: 'in-vault', cwd: dir, message, openUIVersion: version,
      onTurnComplete: text => { saved.push(text); },
    });
    const deadline = Date.now() + 8000;
    while (!rm.isTerminal(id) && Date.now() < deadline) await new Promise(done => setTimeout(done, 20));
    assert.equal(rm.getRunInfo(id)?.status, 'succeeded');
    const calls = fs.readFileSync(record, 'utf8').trim().split('\n');
    assert.equal(calls.length, ++runs);
    const { prompt, args } = JSON.parse(calls.at(-1)!);
    assert.equal(prompt.includes('commentary'), expected);
    assert.ok(args.includes('read-only') && args.includes('--ignore-user-config'));
    assert.equal(saved.length, 1);
    const texts = rm.getBufferedEvents(id)!.filter(e => e.event === 'text_delta')
      .map(e => e.data as { delta: string; standalone?: boolean });
    assert.equal(texts[0]!.delta, lead);
    assert.equal(!!texts[0]!.standalone, expected);
    assert.equal(texts.map(e => e.delta).join(''), saved[0]);
    if (expected) assert.equal(saved[0], lead + '\n\n' + card);
  }
});

test('the configured provider reaches a child process, chat selection takes precedence and key never reaches argv', async t => {
  const cli = path.join(dir, process.platform === 'win32' ? 'stub.cmd' : 'stub.mjs');
  const snapshot = path.join(dir, 'launch.json');
  fs.writeFileSync(path.join(dir, 'stub.mjs'), `#!/usr/bin/env node
import {writeFileSync} from 'node:fs';
if (process.argv.includes('--version')) console.log('codex-cli 0.178.0');
else {
  for await (const _ of process.stdin) {}
  const { CODEX_HOME, MOLIO_CODEX_PROVIDER_KEY, OPENAI_API_KEY, OPENAI_BASE_URL } = process.env;
  writeFileSync(${JSON.stringify(snapshot)}, JSON.stringify({
    args: process.argv.slice(2), home: CODEX_HOME,
    hasKey: MOLIO_CODEX_PROVIDER_KEY === 'test-key', leaked: !!(OPENAI_API_KEY || OPENAI_BASE_URL),
  }));
  console.log('{"type":"turn.completed","usage":{"input_tokens":1}}');
}
`, { mode: 0o755 });
  if (process.platform === 'win32') fs.writeFileSync(cli, '@node "%~dp0stub.mjs" %*\r\n');
  const env = { CODEX_BIN: cli, OPENAI_API_KEY: 'do-not-forward', OPENAI_BASE_URL: 'https://elsewhere.example' };
  // 本用例断言的是只读档的受保护参数（--sandbox read-only / --ignore-user-config /
  // 白名单供应商字段），前置设为 readonly；full 档参数由
  // claude-permission-mode.test.ts 断言。
  fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({ agents: { codex: { env } }, aiPermissionMode: 'readonly' }));
  const rm = new RunManager();
  t.after(() => rm.cancelAll());
  const run = async (model: string) => {
    const id = await rm.createRun({ agentId: 'codex', model, cwd: dir, message: 'pong' });
    const deadline = Date.now() + 8000;
    while (!rm.isTerminal(id) && Date.now() < deadline) await new Promise(done => setTimeout(done, 20));
    assert.equal(rm.getRunInfo(id)?.status, 'succeeded');
    const data = JSON.parse(fs.readFileSync(snapshot, 'utf8'));
    assert.equal(data.leaked, false);
    assert.ok(!data.args.join(' ').includes('test-key'));
    assert.ok(!JSON.stringify(rm.getBufferedEvents(id)).includes('test-key'));
    return data;
  };
  saveCodexSettings({ presetId: 'deepseek', apiKey: 'test-key', model: 'deepseek-v4-pro', effort: 'high' });
  const cloud = await run('default');
  assert.equal(cloud.hasKey, true);
  assert.equal(cloud.args[cloud.args.indexOf('--sandbox') + 1], 'read-only');
  assert.ok(cloud.args.includes('--ignore-user-config'));
  assert.ok(cloud.args.includes('model_provider="molio"'));
  assert.ok(cloud.args.includes('model_providers.molio.base_url="https://api.deepseek.com"'));
  assert.ok(cloud.args.includes('model_providers.molio.env_key="MOLIO_CODEX_PROVIDER_KEY"'));
  assert.ok(cloud.args.includes('deepseek-v4-pro'));
  assert.ok(cloud.args.includes('model_reasoning_effort=high'));
  saveCodexSettings({ presetId: 'lmstudio', model: 'local-1' });
  const local = await run('local-2');
  assert.notEqual(cloud.home, local.home);
  assert.ok(local.args.includes('local-2'));
  assert.ok(!local.args.includes('local-1'));
  assert.equal(local.hasKey, false);
  assert.ok(local.args.includes('model_providers.molio.base_url="http://127.0.0.1:1234/v1"'));
  // Use a unique marker: the working directory can be under /private/tmp on macOS.
  fs.writeFileSync(path.join(native, 'config.toml'), [
    'model_provider = "fixture_private"', 'model = "fixture_private-model"', 'model_reasoning_effort = "high"',
    '[model_providers.fixture_private]', 'name = "Other"', 'base_url = "https://other.example/v1"',
    '[mcp_servers.editor]', 'command = "fixture_private-command"',
  ].join('\n'));
  saveCodexSettings({ presetId: 'official', model: 'gpt-default' });
  const official = await run('gpt-explicit');
  assert.ok(official.args.includes('model_provider=openai'));
  assert.ok(official.args.includes('gpt-explicit'));
  assert.ok(official.args.includes('model_reasoning_effort=high'));
  assert.doesNotMatch(official.args.join(' '), /fixture_private|other\.example|gpt-default/);
  assert.match(fs.readFileSync(path.join(local.home, 'config.toml'), 'utf8'), /127\.0\.0\.1:1234\/v1/);
});


test('API key auth requires a model and rejects malformed key material before launching', () => {
  assert.throws(() => saveCodexSettings({ presetId: 'official', auth: 'apiKey', apiKey: 'test' }));
  assert.throws(() => saveCodexSettings({ presetId: 'deepseek', model: 'm', apiKey: 'bad\nkey' }));
  assert.throws(() => saveCodexSettings({ presetId: 'official', model: 'm', auth: 'unrecognized' }));
});

test('invalid settings cannot silently use a different endpoint', () => {
  saveCodexSettings({ presetId: 'custom', baseUrl: 'https://provider.test/v1', model: 'm', apiKey: 'private' });
  const file = path.join(dir, 'codex-runtime', 'selection.json');
  if (process.platform !== 'win32') assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  fs.writeFileSync(file, JSON.stringify({ presetId: 'custom', model: 'm', apiKey: 'private' }));
  assert.throws(() => codexLaunch());
});

test('switching away from an inherited third party does not send its model to OpenAI', () => {
  fs.writeFileSync(path.join(native, 'config.toml'), 'model_provider = "custom"\nmodel = "private-model"');
  assert.equal(codexSettings().presetHint, 'inherit');
  assert.throws(() => saveCodexSettings({ presetId: 'official' }));
  saveCodexSettings({ presetId: 'official', model: 'gpt-6-test' });
  assert.equal(codexLaunch().model, 'gpt-6-test');
  saveCodexSettings({ presetId: 'inherit' });
  assert.equal(codexSettings().model, 'private-model');
});

test('draft test never falls through to the saved provider for a missing model or invalid JSON', async () => {
  const rm = new RunManager({ resolveCandidates: async () => [] });
  const app = agentsRoutes(rm);
  let launches = 0;
  rm.detectAgentsAsync = async () => [{ id: 'codex', name: 'Codex', available: true, models: [], installable: true, permissionModes: ['full', 'readonly'] }];
  rm.createRun = async () => { launches++; throw new Error('must not launch'); };
  for (const body of ['{', '{}', '{"presetId":"ollama","model":""}', '{"presetId":"deepseek","model":"deepseek-flash"}']) {
    const res = await app.request('/codex/test', { method: 'POST', body });
    assert.equal(res.status, 400);
    assert.equal(launches, 0);
  }
});

test('all provider drafts launch the chosen CLI configuration without changing the active selection', async t => {
  const cli = path.join(dir, process.platform === 'win32' ? 'probe.cmd' : 'probe.mjs');
  const snapshot = path.join(dir, 'probe.json');
  fs.writeFileSync(path.join(dir, 'probe.mjs'), `#!/usr/bin/env node
import {writeFileSync,readFileSync} from 'node:fs';
import {join} from 'node:path';
if (process.argv.includes('--version')) console.log('codex-cli 0.178.0');
else {
  for await (const _ of process.stdin) {}
  const { CODEX_HOME, MOLIO_CODEX_PROVIDER_KEY } = process.env;
  const args = process.argv.slice(2);
  writeFileSync(${JSON.stringify(snapshot)}, JSON.stringify({
    args, home: CODEX_HOME, key: MOLIO_CODEX_PROVIDER_KEY === 'draft-key',
    config: readFileSync(join(CODEX_HOME, 'config.toml'), 'utf8'),
  }));
  if (!args.includes('no-reply')) console.log('{"type":"item.completed","item":{"type":"agent_message","text":"pong"}}');
  console.log('{"type":"turn.completed","usage":{"input_tokens":1}}');
}
`, { mode: 0o755 });
  if (process.platform === 'win32') fs.writeFileSync(cli, '@node "%~dp0probe.mjs" %*\r\n');
  fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({ agents: { codex: { env: { CODEX_BIN: cli } } } }));
  const rm = new RunManager();
  t.after(() => rm.cancelAll());
  const app = agentsRoutes(rm);
  saveCodexSettings({ presetId: 'custom', baseUrl: 'https://saved.test/v1', apiKey: 'saved-key', model: 'saved' });
  const before = codexSettings();
  for (const [presetId, model, url, key] of [
    ['official', 'gpt-6-test', '', false],
    ['official', 'gpt-api', 'https://api.openai.com/v1', true],
    ['deepseek', 'deepseek-flash', 'https://api.deepseek.com', true],
    ['dashscope', 'qwen3.7-max', 'https://demo.cn-beijing.maas.aliyuncs.com/compatible-mode/v1', true],
    ['ollama', 'qwen:8b', 'http://192.168.1.23:11434/v1', false],
    ['lmstudio', 'local', 'http://127.0.0.1:1234/v1', true],
    ['custom', 'account/x', 'https://example.org/v1', true],
    ['custom', 'no-reply', 'http://localhost:6789/v1', false],
    ['inherit', '', '', false],
  ] as const) {
    const res = await app.request('/codex/test', { method: 'POST', body: JSON.stringify({
      presetId, model, baseUrl: url, auth: key ? 'apiKey' : presetId === 'official' ? 'native' : 'none',
      ...(key ? { apiKey: 'draft-key' } : {}),
    }) });
    const result = await res.json() as { ok: boolean; code?: string };
    assert.equal(result.ok, model !== 'no-reply', JSON.stringify({ presetId, result }));
    if (model === 'no-reply') assert.equal(result.code, 'noReply');
    const data = JSON.parse(fs.readFileSync(snapshot, 'utf8'));
    assert.equal(data.key, key);
    assert.ok(!JSON.stringify([data, result]).includes('draft-key'));
    assert.ok(data.args.includes('--ephemeral') && data.args.includes('read-only'));
    if (model) assert.ok(data.args.includes(model));
    if (url) {
      const config = parse(data.config) as { model_providers: { molio: { base_url: string; wire_api: string } } };
      assert.equal(config.model_providers.molio.base_url, url);
      assert.equal(config.model_providers.molio.wire_api, 'responses');
    } else assert.equal(data.home, native);
    assert.deepEqual(codexSettings(), before);
  }
  assert.equal(codexLaunch().env.MOLIO_CODEX_PROVIDER_KEY, 'saved-key');
});

test('local discovery verifies authentication, never forwards a stored key across endpoints or redirects', async () => {
  const baseUrl = 'http://192.168.1.20:11434/v1';
  const opts = { presetId: 'ollama', model: 'local', baseUrl, auth: 'apiKey' };
  saveCodexSettings({ ...opts, apiKey: 'catalog-key' });
  const calls: string[] = [];
  const mock: typeof fetch = async (url, init) => {
    calls.push(String(url));
    assert.equal(new Headers(init?.headers).get('authorization'), 'Bearer catalog-key');
    assert.equal(init?.redirect, 'error');
    return Response.json({ data: [{ id: 'local' }] });
  };
  assert.equal((await discoverLocal('ollama', mock, opts))[0]?.id, 'local');
  for (const value of ['http://10.0.0.6/v1', 'https://public.example/v1', 'http://169.254.169.254/v1',
    'http://127.0.0.1:3000/private', 'http://user:pass@localhost/v1']) {
    await assert.rejects(discoverLocal('ollama', mock, { ...opts, baseUrl: value }));
  }
  assert.deepEqual(calls, [baseUrl + '/models']);
  await assert.rejects(discoverLocal('lmstudio', async () => new Response(null, { status: 401 })));
});

test('Codex test accepts a completed response before slow CLI shutdown and cancels the remaining process', async () => {
  const rm = new RunManager({ resolveCandidates: async () => [] });
  rm.detectAgentsAsync = async () => [{ id: 'codex', name: 'Codex', available: true, models: [], installable: true, permissionModes: ['full', 'readonly'] }];
  let stopped = false;
  rm.createRun = async opts => {
    opts.onTurnComplete?.('pong', [], 'probe');
    return 'probe';
  };
  rm.isTerminal = () => stopped;
  rm.cancelRun = () => { stopped = true; return true; };
  const app = agentsRoutes(rm);
  const res = await app.request('/codex/test', { method: 'POST', signal: AbortSignal.timeout(800) });
  assert.equal((await res.json() as { ok: boolean }).ok, true);
  assert.equal(stopped, true);
});
