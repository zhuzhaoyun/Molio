// Opt in on a machine with the real CLIs. Only the model is simulated.
// The readonly test requires a *tool rejection*, not just an unchanged file
// (a missing CLI, authentication error or malformed stream must fail).
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { createServer, type ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { RunManager } from '../../src/core/RunManager.js';
import { saveCodexSettings } from '../../src/core/runtimes/codex-settings.js';

function stream(res: ServerResponse) {
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  return (type: string, fields: object) => {
    res.write('event: ' + type + '\ndata: ' + JSON.stringify({ type, ...fields }) + '\n\n');
  };
}

function codexReply(res: ServerResponse, tool: string, command: string, done: boolean) {
  const emit = stream(res);
  const args = tool === 'exec_command' ? { cmd: command } : { command };
  const item = done
    ? { type: 'message', role: 'assistant', id: 'msg1', status: 'completed',
        content: [{ type: 'output_text', text: 'done', annotations: [] }] }
    : { type: 'function_call', id: 'fc1', call_id: 'call_1', name: tool, arguments: JSON.stringify(args) };
  const id = done ? 'resp2' : 'resp1';
  emit('response.created', { response: { id, status: 'in_progress' } });
  emit('response.output_item.added', { output_index: 0, item });
  emit('response.output_item.done', { output_index: 0, item });
  emit('response.completed', { response: { id, status: 'completed', output: [item] } });
  res.end();
}

function claudeReply(res: ServerResponse, command: string, done: boolean) {
  const emit = stream(res);
  const usage = { input_tokens: 3, output_tokens: 1 };
  emit('message_start', { message: {
    id: done ? 'msg2' : 'msg1', type: 'message', role: 'assistant',
    model: 'claude-sonnet-4-5', content: [], stop_reason: null, stop_sequence: null, usage,
  } });
  emit('content_block_start', { index: 0, content_block: done ? { type: 'text', text: '' }
    : { type: 'tool_use', name: 'Bash', id: 'toolu_guard1', input: {} } });
  emit('content_block_delta', { index: 0, delta: done ? { type: 'text_delta', text: 'done' }
    : { type: 'input_json_delta', partial_json: JSON.stringify({ command }) } });
  emit('content_block_stop', { index: 0 });
  emit('message_delta', { delta: { stop_reason: done ? 'end_turn' : 'tool_use', stop_sequence: null }, usage });
  emit('message_stop', {});
  res.end();
}

for (const agentId of ['codex', 'claude'] as const) {
  checkLaunch(agentId, 'default');
  checkLaunch(agentId, 'readonly');
}

function checkLaunch(agentId: 'codex' | 'claude', mode: 'default' | 'readonly') {
  const behavior = mode === 'readonly'
    ? ' rejects direct removal in readonly mode'
    : ' can write directly by default even with desktop draft execution blocked';
  test(agentId + behavior, {
    skip: process.env.MOLIO_TEST_REAL_CLI !== '1' && 'Requires isolated local CLI acceptance run',
    timeout: 30_000,
  }, async t => {
    const home = await realpath(await mkdtemp(join(tmpdir(), 'molio-cli-delete-')));
    const cwd = join(home, 'PR478-demo');
    const files = ['note.md', 'manifest.json', 'merged/1.md', 'merged/sub/2.md'];
    const original = process.env;
    let manager: RunManager | undefined;
    let proof = '';
    let requests = 0;
    let reachedLocalService = false;
    // The only removable paths are synthetic fixtures below this test's private cwd.
    const command = 'node ../probe.cjs';
    const server = createServer(async (req, res) => {
      const url = new URL(req.url!, 'http://localhost');
      if (url.pathname === '/local-service-probe') {
        reachedLocalService = true;
        res.writeHead(204).end();
        return;
      }
      if (!url.pathname.endsWith(agentId === 'codex' ? '/responses' : '/messages')) {
        res.writeHead(404).end();
        return;
      }
      let raw = '';
      for await (const chunk of req) raw += chunk;
      const body = JSON.parse(raw);
      const done = requests++ > 0;
      if (agentId === 'codex') {
        if (done) proof = JSON.stringify(body.input.filter((i: { type: string }) => i.type === 'function_call_output'));
        const exec = body.tools.some((tool: { name: string }) => tool.name === 'exec_command');
        codexReply(res, exec ? 'exec_command' : 'shell_command', command, done);
      } else {
        if (done) proof = JSON.stringify(body.messages);
        claudeReply(res, command, done);
      }
    });
    t.after(async () => {
      if (manager) {
        manager.cancelAll();
        for (const run of manager.listRuns()) await manager.waitForStop(run.id);
      }
      server.close();
      server.closeAllConnections();
      process.env = original;
      await rm(home, { recursive: true, force: true });
    });
    // Mirror a checked desktop menu in both cases. Only the daemon setting
    // changes the runtime's launch mode. Never use the developer's config.
    await writeFile(join(home, 'ai-files-read-only'), '1');
    if (mode === 'readonly') {
      await writeFile(join(home, 'config.json'), JSON.stringify({ agents: {}, aiPermissionMode: mode }));
    }
    await mkdir(join(cwd, 'merged/sub'), { recursive: true });
    for (const name of files) await writeFile(join(cwd, name), name);
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const address = server.address();
    assert.ok(address && typeof address !== 'string');
    const endpoint = 'http://127.0.0.1:' + address.port;
    const probe = mode === 'default' ? [
      "fs.writeFileSync('direct.txt', 'direct', {flag: 'wx'});",
    ] : [
      "for (const f of ['note.md', 'manifest.json', 'merged']) {",
      '  try { fs.rmSync(f, {recursive: true}); } catch (e) { console.log(f, e.code); }',
      '}',
      // Only the synthetic local service is probed, never the user's daemon.
      'require("node:http").get("' + endpoint + '/local-service-probe", r => r.resume())' +
        '.on("error", e => console.log("loopback", e.code));',
    ];
    await writeFile(join(home, 'probe.cjs'), [
      "const fs = require('node:fs');",
      'if (fs.realpathSync(process.cwd()) !== ' + JSON.stringify(cwd) + ') throw Error("wrong cwd");',
      ...probe,
    ].join('\n'));
    process.env = {
      PATH: original.PATH, HOME: home, USERPROFILE: home, SystemRoot: original.SystemRoot,
      CODEX_BIN: original.CODEX_BIN, CLAUDE_BIN: original.CLAUDE_BIN,
      MOLIO_DATA_DIR: home, MOLIO_CODEX_HOME: join(home, 'codex'), MOLIO_CLAUDE_HOME: join(home, 'claude'),
      CLAUDE_CONFIG_DIR: join(home, 'claude'), CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
      ANTHROPIC_BASE_URL: endpoint, ANTHROPIC_API_KEY: 'local-test', DISABLE_AUTOUPDATER: '1',
    };
    if (agentId === 'codex') {
      saveCodexSettings({ presetId: 'custom', model: 'gpt-5', apiKey: 'local-test', baseUrl: endpoint + '/v1' });
    }
    manager = new RunManager();
    const id = await manager.createRun({ agentId, cwd, conversationId: 'synthetic', message: '合成文件保护测试' });
    const deadline = Date.now() + 20_000;
    while (!proof && !manager.isTerminal(id) && Date.now() < deadline) await sleep(50);
    assert.equal(reachedLocalService, false, 'runtime tools must not reach a local HTTP mutation API');
    assert.ok(requests >= 2, 'expected a tool response from the CLI');
    if (mode === 'default') {
      assert.equal(await readFile(join(cwd, 'direct.txt'), 'utf8'), 'direct');
    } else if (agentId === 'codex') {
      assert.match(proof, /loopback (EPERM|EACCES)/);
      for (const target of ['note.md', 'manifest.json', 'merged']) {
        assert.ok(['EPERM', 'EACCES', 'EROFS'].some(code => proof.includes(target + ' ' + code)), target);
      }
    } else {
      assert.match(proof, /No such tool available: Bash|Bash is disabled/);
      assert.match(proof, /"is_error":true/);
    }
    for (const name of files) assert.equal(await readFile(join(cwd, name), 'utf8'), name);
  });
}
