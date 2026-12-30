import { describe, it, type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AgentEvent } from '@molio/contracts';
import { RunManager } from '../../src/core/RunManager.js';
import { classifyStderr, MAX_STDERR_ERROR_CHARS } from '../../src/core/runtimes/stderr.js';
import { agentsRoutes } from '../../src/routes/agents.js';

// Captured from codex exec 0.178.0. These can all precede a successful turn.
const diagnostics = [
  'WARNING: This thread is configured to ask a human for approval. `codex exec` runs non-interactively and immediately rejects approval requests it receives.',
  '- To review requests yourself, run this turn from the TUI.',
  "- To change the thread's saved reviewer, pass `--config 'approvals_reviewer=\"auto_review\"'` to `codex exec resume`.",
  "- To disable approval prompts for this and future turns, pass `--config 'approval_policy=\"never\"'` to `codex exec resume`.",
  "2026-12-16T07:11:47.783957Z  WARN codex_skills::interface: ignoring interface.icon_small: icon path with '..' must resolve under plugin assets/",
  "2026-12-16T07:11:47.783958Z  WARN codex_skills::interface: ignoring interface.icon_large: icon path with '..' must resolve under plugin assets/",
  '2026-12-24T02:19:42.091337Z  WARN codex_core_plugins::manager: failed to load recommended plugins',
  '2026-12-21T16:19:32.155329Z  WARN codex_sandboxing::violation: recorded sandbox violation: resource=filesystem backend=seatbelt reason=policy_denied path=unknown',
  '2026-12-22T03:07:09.827334Z  WARN codex_rollout::list: state db discrepancy during find_thread_path_by_id_str_in_subdir: falling_back',
  '2026-12-22T03:07:09.827803Z  WARN codex_rollout::state_db: state db discrepancy during read_repair_rollout_path: upsert_needed (slow path)',
  '2026-12-22T03:14:59.224758Z  WARN codex_analytics::client: failed to send events request: error sending request for url (https://chatgpt.com/backend-api/codex/analytics-events/events)',
  '2026-12-22T06:33:04Z WARN codex_core::shell_snapshot: Failed to delete shell snapshot at "/tmp/old.sh": Os { code: 2, kind: NotFound, message: "No such file or directory" }',
  '2026-12-22T06:33:04Z WARN codex_core::shell_snapshot: Failed to delete shell snapshot at AbsolutePathBuf("/tmp/old.sh"): Os { code: 2, kind: NotFound, message: "No such file or directory" }',
  '2026-12-22T04:54:02.150904Z  WARN codex_core::responses_retry: retrying response stream turn_id=test-turn request=Sampling retries=1 max_retries=5 delay=189ms error_kind="stream"',
  // An individual image tool can fail while Codex still completes the answer.
  '2026-12-21T16:13:18.634930Z ERROR codex_core::tools::router: error=unable to process image: invalid or unsupported image data',
  '2026-12-16T07:11:47.695255Z ERROR codex_models_manager::manager: failed to refresh available models: request timed out',
];

function createTempDataDir(prefix: string, t: { after: (fn: () => void) => void }): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  const previous = process.env['MOLIO_DATA_DIR'];
  process.env['MOLIO_DATA_DIR'] = dir;
  t.after(() => {
    if (previous === undefined) delete process.env['MOLIO_DATA_DIR'];
    else process.env['MOLIO_DATA_DIR'] = previous;
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    } catch {
      /* Windows CWD lock release */
    }
  });
  return dir;
}

function writeFakeAgent(dir: string, agentId: string, scriptBody: string): string {
  const mjsName = `${agentId}.mjs`;
  const binary = join(dir, process.platform === 'win32' ? `${agentId}.cmd` : mjsName);
  writeFileSync(join(dir, mjsName), scriptBody, { mode: 0o755 });
  if (process.platform === 'win32') {
    writeFileSync(binary, `@node "%~dp0${mjsName}" %*\r\n`);
  }
  const envKey = `${agentId.toUpperCase()}_BIN`;
  writeFileSync(join(dir, 'config.json'), JSON.stringify({ agents: { [agentId]: { env: { [envKey]: binary } } } }));
  return binary;
}

describe('Ordinary CLI turns with stderr diagnostics', () => {
  const fatal = 'Error: Invalid API key. Please log in';
  const hang = 'setInterval(() => {}, 1000);';
  const retry = { type: 'system', subtype: 'api_retry', attempt: 1, max_retries: 4, retry_delay_ms: 1000, error_status: 503, error: 'busy' };
  const answer = { type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'pong' }] } };
  const empty = { type: 'result', subtype: 'success', is_error: false, usage: { output_tokens: 0 } };

  async function run(t: TestContext, agentId: string, program: string) {
    const dir = createTempDataDir('molio-stderr-turn-', t);
    const previous = process.env.MOLIO_SPAWN_FATAL_STDERR_STALL_MS;
    process.env.MOLIO_SPAWN_FATAL_STDERR_STALL_MS = '250';
    t.after(() => {
      if (previous === undefined) delete process.env.MOLIO_SPAWN_FATAL_STDERR_STALL_MS;
      else process.env.MOLIO_SPAWN_FATAL_STDERR_STALL_MS = previous;
    });
    const binary = writeFakeAgent(dir, agentId, `#!/usr/bin/env node
if (process.argv.includes('--version')) { console.log('CLI 1.0.0'); process.exit(0); }
const send = value => console.log(JSON.stringify(value));
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
${program}
`);
    const manager = new RunManager({
      resolveCandidates: async def => def.id === agentId ? [{ binary, source: 'env-override' }] : [],
    });
    t.after(() => manager.cancelAll());
    const id = await manager.createRun({ agentId, cwd: dir, message: 'ping' });
    const deadline = Date.now() + 4500;
    while (!manager.isTerminal(id) && Date.now() < deadline) await delay(20);
    const events = (manager.getBufferedEvents(id) ?? []).map(e => e.data as AgentEvent);
    const errors = events.flatMap(e => e.type === 'error' ? [e.message] : []);
    return { info: manager.getRunInfo(id), events, errors, log: join(dir, 'runs', id, 'events.jsonl') };
  }

  for (const agent of ['codex', 'claude']) {
    it(`rejects a zero exit on ${agent} when authentication failed without a reply`, async t => {
      const { info, errors } = await run(t, agent, `
        console.error('${fatal}');
        ${agent === 'claude' ? 'send(' + JSON.stringify(empty) + ');' : ''}
      `);
      assert.equal(info?.status, 'failed');
      assert.deepEqual(errors, [fatal]);
    });
  }

  for (const [name, program] of [
    ['no trailing newline', `process.stderr.write('${fatal}');`],
    ['empty result before stderr', `send(${JSON.stringify(empty)}); await wait(60); console.error('${fatal}');`],
    ['empty result after stderr', `console.error('${fatal}'); await wait(60); send(${JSON.stringify(empty)});`],
    ['late recoverable retry', `console.error('${fatal}'); await wait(90); send(${JSON.stringify(retry)});`],
  ] as const) {
    it(`fast-fails stalled authentication with ${name}`, async t => {
      const { info, errors } = await run(t, 'claude', program + hang);
      assert.equal(info?.status, 'failed');
      assert.deepEqual(errors, [fatal]);
    });
  }

  it('keeps a colored warning and a recoverable retry from interrupting a valid answer', async t => {
    const { info, events, errors } = await run(t, 'claude', `
      console.error('\\x1b[33mWarning: optional cache permission denied\\x1b[0m');
      await wait(500);
      console.error('Error: upstream unavailable');
      await wait(50);
      send(${JSON.stringify(retry)});
      await wait(500);
      send(${JSON.stringify(answer)});
    `);
    assert.equal(info?.status, 'succeeded');
    assert.ok(events.some(e => e.type === 'text_delta' && e.delta === 'pong'));
    assert.deepEqual(errors, []);
  });

  it('rechecks an incomplete Error prefix before interrupting a valid answer', async t => {
    const { info, errors } = await run(t, 'claude', `
      process.stderr.write('Error');
      await wait(50);
      console.error('Count: 0');
      await wait(500);
      send(${JSON.stringify(answer)});
    `);
    assert.equal(info?.status, 'succeeded');
    assert.deepEqual(errors, []);
  });

  it('keeps split Codex warnings out of the failure and redacts before buffering or logging', async t => {
    const { info, events, errors, log } = await run(t, 'codex', `
      process.stderr.write('Warning: -c/--config for model_reasoning_effort is deprecated. Use ');
      await wait(60);
      console.error('--effort <LEVEL>.');
      console.error('2026-12-27Z WARN codex_analytics::delivery: analytics delivery failed event.name="codex.analytics.delivery_failed" reason="request" event_count=2');
      process.stderr.write('\\x1b[31mError: read failed\\x1b[0m api_key=FAKE_');
      await wait(60);
      process.stderr.write('REVIEW_VALUE');
      process.exitCode = 1;
    `);
    assert.equal(info?.status, 'failed');
    assert.deepEqual(errors, ['Error: read failed api_key=[REDACTED]']);
    assert.equal(events.filter(e => e.type === 'raw' && e.line.includes('model_reasoning_effort')).length, 1);
    assert.doesNotMatch(JSON.stringify({ info, events }), /FAKE_REVIEW_VALUE/);
    // The diagnostic stream is asynchronous. Wait for the terminal event, not just file creation.
    let content = '';
    for (let i = 0; i < 100 && !content.includes('"label":"failed"'); i++) {
      await delay(20);
      if (existsSync(log)) content = readFileSync(log, 'utf8');
    }
    assert.match(content, /read failed/);
    assert.doesNotMatch(content, /FAKE_REVIEW_VALUE/);
  });
});

describe('Codex non-interactive startup diagnostics', () => {
  it('logs each line as raw without premature immediate errors', () => {
    for (const line of diagnostics) {
      const res = classifyStderr('codex', line);
      assert.deepEqual(res.rawEvents, [{ type: 'raw', line }]);
      assert.deepEqual(res.immediateErrors, []);
    }
  });

  it('buffers non-banner ERROR and non-benign WARN lines as deferredErrors and scopes codex banners to codex', () => {
    const fatalCandidates = [
      'ERROR: approval request rejected',
      '2026-12-24T02:19:42.091337Z ERROR codex_core_plugins::manager: failed to load recommended plugins',
      '2026-12-24T02:19:42.091337Z  WARN codex_core_plugins::manager: failed to load recommended plugins: 401 Unauthorized',
      '2026-12-22T06:33:04Z WARN codex_core::shell_snapshot: Failed to delete shell snapshot at "/tmp/old.sh": Os { code: 13, kind: PermissionDenied, message: "Permission denied" }',
      '2026-12-22T04:54:02.150904Z WARN codex_core::responses_retry: response stream retries exhausted',
      '2026-12-22T04:54:02.150904Z ERROR codex_core::responses_retry: retrying response stream turn_id=test-turn',
      '2026-12-22T03:14:59.224758Z  WARN codex_api::client: error sending request for url (https://example.test/responses)',
      '2026-12-22T03:07:09.827803Z ERROR codex_rollout::state_db: state db discrepancy during read_repair_rollout_path: upsert_needed (slow path)',
      '2026-12-22T03:07:09.827803Z WARN codex_rollout::state_db: state db discrepancy during read_repair_rollout_path: read failed',
      '2026-12-21T16:19:32.155329Z ERROR codex_sandboxing::violation: failed to initialize sandbox',
      '2026-12-21T16:13:18.634930Z ERROR codex_core::tools::router: error=access denied',
      '2026-12-16T07:11:47.695255Z ERROR codex_models_manager::manager: failed to refresh available models: 401 Unauthorized',
      '- To continue, log in again.',
    ];
    // First 14 entries of `diagnostics` are exact benign Codex banners/WARNs;
    // the last 2 entries are ERROR lines kept in deferredErrors on failing runs.
    const res = classifyStderr('codex', [...diagnostics.slice(0, 14), ...fatalCandidates].join('\r\n'));
    assert.deepEqual(res.immediateErrors, []);
    assert.deepEqual(res.deferredErrors, fatalCandidates);
    assert.deepEqual(classifyStderr('claude', diagnostics[0]!).deferredErrors, [diagnostics[0]!]);
  });

  for (const result of ['success', 'turn.failed', 'exit'] as const) {
    it(`waits for the Codex result after the banner (${result})`, async (t) => {
      const dir = createTempDataDir('molio-codex-test-', t);
      const binary = writeFakeAgent(dir, 'codex', `#!/usr/bin/env node
if (process.argv.includes('--version')) {
  console.log('codex-cli 0.178.0');
} else {
  for await (const _ of process.stdin) {}
  console.error(${JSON.stringify(diagnostics.join('\n'))});
  // Outlast one /test poll so premature cancellation cannot pass as success.
  await new Promise(resolve => setTimeout(resolve, 450));
  const result = '${result}';
  if (result === 'success') {
    console.log(JSON.stringify({type:'item.completed', item:{type:'agent_message', text:'pong'}}));
    console.log(JSON.stringify({type:'turn.completed', usage:{output_tokens:1}}));
  } else {
    if (result === 'turn.failed') console.log(JSON.stringify({type:'turn.failed', error:{message:'401 Unauthorized'}}));
    process.exitCode = 1;
  }
}
`);
      const manager = new RunManager({
        resolveCandidates: async def => def.id === 'codex' ? [{ binary, source: 'env-override' }] : [],
      });
      t.after(() => manager.cancelAll());
      const res = await agentsRoutes(manager).request('/codex/test', { method: 'POST' });
      const body = await res.json() as { ok: boolean; error?: string | null; status: string };
      assert.equal(res.status, 200);
      assert.equal(body.ok, result === 'success', JSON.stringify(body));
      assert.equal(body.status, result === 'success' ? 'succeeded' : 'failed');
      if (result === 'turn.failed') assert.equal(body.error, '401 Unauthorized');
      if (result === 'exit') assert.doesNotMatch(body.error ?? '', /WARNING|approval/);
    });
  }

  it('does not emit a premature error event when an unlisted stderr line precedes a succeeding turn, yet emits it on non-zero exit', async (t) => {
    const unlistedLine = '2026-12-25T00:00:00Z ERROR codex_future_subsystem::cache: transient refresh failure';

    for (const outcome of ['succeed-after-stderr', 'exit-nonzero-after-stderr'] as const) {
      const dir = createTempDataDir('molio-stderr-premise-', t);
      const binary = writeFakeAgent(
        dir,
        'codex',
        `#!/usr/bin/env node
if (process.argv.includes('--version')) {
  console.log('codex-cli 0.199.0');
} else {
  for await (const _ of process.stdin) {}
  console.error(${JSON.stringify(unlistedLine)});
  await new Promise(resolve => setTimeout(resolve, 150));
  if ('${outcome}' === 'succeed-after-stderr') {
    console.log(JSON.stringify({type:'item.completed', item:{type:'agent_message', text:'pong'}}));
    console.log(JSON.stringify({type:'turn.completed', usage:{output_tokens:1}}));
  } else {
    process.exitCode = 1;
  }
}
`,
      );

      const manager = new RunManager({
        resolveCandidates: async (def) => (def.id === 'codex' ? [{ binary, source: 'env-override' }] : []),
      });
      t.after(() => manager.cancelAll());

      const seenErrors: string[] = [];
      let reply = '';
      const runId = await manager.createRun({
        agentId: 'codex',
        message: 'ping',
        cwd: dir,
        onTurnComplete: (text) => {
          reply = text.trim();
        },
      });
      manager.onEvent(runId, (ev) => {
        if (ev.type === 'error') seenErrors.push(ev.message);
      });

      const deadline = Date.now() + 10_000;
      while (!manager.isTerminal(runId) && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 50));
      }
      const info = manager.getRunInfo(runId);
      const allErrorMessages = seenErrors.length > 0 ? seenErrors : (info?.error ? [info.error] : []);

      if (outcome === 'succeed-after-stderr') {
        assert.equal(info?.status, 'succeeded');
        assert.equal(reply, 'pong');
        assert.deepEqual(
          allErrorMessages,
          [],
          `unlisted mid-run stderr must not emit error event on a succeeding turn: ${JSON.stringify(allErrorMessages)}`,
        );
      } else {
        assert.equal(info?.status, 'failed');
        assert.equal(allErrorMessages.length, 1);
        assert.match(allErrorMessages[0] ?? '', /codex_future_subsystem/);
      }
    }
  });

  it('preserves deferred stderr when stdout emits turn.completed/usage before non-zero exit', async (t) => {
    const dir = createTempDataDir('molio-stderr-after-usage-', t);
    const binary = writeFakeAgent(
      dir,
      'codex',
      `#!/usr/bin/env node
if (process.argv.includes('--version')) {
  console.log('codex-cli 0.199.0');
} else {
  for await (const _ of process.stdin) {}
  console.error('FATAL: post-turn commit write failed');
  console.log(JSON.stringify({type:'turn.completed', usage:{output_tokens:3}}));
  process.exitCode = 1;
}
`,
    );

    const manager = new RunManager({
      resolveCandidates: async (def) => (def.id === 'codex' ? [{ binary, source: 'env-override' }] : []),
    });
    t.after(() => manager.cancelAll());

    const runId = await manager.createRun({ agentId: 'codex', message: 'ping', cwd: dir });
    const deadline = Date.now() + 10_000;
    while (!manager.isTerminal(runId) && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 40));
    }
    const info = manager.getRunInfo(runId);
    assert.equal(info?.status, 'failed');
    assert.match(info?.error ?? '', /FATAL: post-turn commit write failed/);
  });

  it('merges buffered stderr into idle-watchdog error, ignores spammy raw stderr for watchdog reset, and reports exit code on warning-only or silent crash', async (t) => {
    const dir = createTempDataDir('molio-stderr-watchdog-', t);
    const prevIdle = process.env['MOLIO_SPAWN_IDLE_TIMEOUT_MS'];
    process.env['MOLIO_SPAWN_IDLE_TIMEOUT_MS'] = '700';
    t.after(() => {
      if (prevIdle === undefined) delete process.env['MOLIO_SPAWN_IDLE_TIMEOUT_MS'];
      else process.env['MOLIO_SPAWN_IDLE_TIMEOUT_MS'] = prevIdle;
      delete process.env['TEST_MODE'];
    });

    const binary = writeFakeAgent(
      dir,
      'codex',
      `#!/usr/bin/env node
if (process.argv.includes('--version')) {
  console.log('codex-cli 0.199.0');
} else if (process.env.TEST_MODE === 'silent-exit') {
  for await (const _ of process.stdin) {}
  process.exit(2);
} else if (process.env.TEST_MODE === 'warn-only-exit') {
  for await (const _ of process.stdin) {}
  console.error('Warning: optional cache miss');
  process.exit(137);
} else {
  for await (const _ of process.stdin) {}
  // Spam stderr every 150ms — raw events must NOT infinitely extend the 700ms watchdog.
  console.error('upstream socket reset by peer');
  const timer = setInterval(() => console.error('heartbeat stderr noise'), 150);
  setTimeout(() => { clearInterval(timer); process.exit(1); }, 5000);
}
`,
    );

    const manager = new RunManager({
      resolveCandidates: async (def) => (def.id === 'codex' ? [{ binary, source: 'env-override' }] : []),
    });
    t.after(() => manager.cancelAll());

    const t0 = Date.now();
    const hungId = await manager.createRun({ agentId: 'codex', message: 'ping' });
    const deadline = Date.now() + 10_000;
    while (!manager.isTerminal(hungId) && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 40));
    }
    const elapsed = Date.now() - t0;
    const hungInfo = manager.getRunInfo(hungId);
    assert.equal(hungInfo?.status, 'failed');
    assert.ok(elapsed < 4_000, `raw stderr spam must not extend watchdog indefinitely (took ${elapsed}ms)`);
    assert.match(hungInfo?.error ?? '', /模型无响应/);
    assert.match(hungInfo?.error ?? '', /upstream socket reset by peer|heartbeat stderr noise/);

    // Silent exit 2
    process.env['TEST_MODE'] = 'silent-exit';
    const silentId = await manager.createRun({ agentId: 'codex', message: 'ping' });
    while (!manager.isTerminal(silentId) && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 40));
    }
    const silentInfo = manager.getRunInfo(silentId);
    assert.equal(silentInfo?.status, 'failed');
    assert.match(silentInfo?.error ?? '', /exited with code 2/);

    // Warning-only stderr + exit 137 must preserve exit code alongside the warning
    process.env['TEST_MODE'] = 'warn-only-exit';
    const warnId = await manager.createRun({ agentId: 'codex', message: 'ping' });
    while (!manager.isTerminal(warnId) && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 40));
    }
    const warnInfo = manager.getRunInfo(warnId);
    assert.equal(warnInfo?.status, 'failed');
    assert.match(warnInfo?.error ?? '', /exited with code 137/);
    assert.match(warnInfo?.error ?? '', /Warning: optional cache miss/);
  });

  it('handles /api/agents/:id/test edge cases: stall fast-fail, warning slow-start, close(0) + fatal stderr, and FATAL + usage without reply', async (t) => {
    const dir = createTempDataDir('molio-probe-hang-', t);
    t.after(() => delete process.env['PROBE_MODE']);

    const binary = writeFakeAgent(
      dir,
      'claude',
      `#!/usr/bin/env node
if (process.argv.includes('--version')) {
  console.log('2.1.0 (Claude Code)');
  process.exit(0);
}
const mode = process.env.PROBE_MODE || 'stall';
if (mode === 'slow-warn-perm') {
  console.error('Warning: optional cache permission denied, continuing without cache');
  setTimeout(() => {
    console.log(JSON.stringify({ type: 'result', subtype: 'success', result: 'ok', is_error: false, usage: { input_tokens: 1, output_tokens: 1 } }));
  }, 350);
  setTimeout(() => process.exit(0), 2000);
} else if (mode === 'close0-fatal') {
  console.error('Error: Invalid API key sk-ant-secret1234567890abcdef');
  process.exit(0);
} else if (mode === 'fatal-plus-usage') {
  console.error('FATAL: Invalid API key Bearer eyJhbGciOiJIUzI1NiJ9.abcdef123456');
  console.log(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, usage: { input_tokens: 0, output_tokens: 0 } }));
  // Stay alive reading stdin so we prove usage alone with fatal stderr does NOT return ok:true
  setTimeout(() => process.exit(0), 12000);
} else {
  console.error('Error: Invalid API key format in ANTHROPIC_API_KEY');
  setTimeout(() => process.exit(0), 12000);
}
`,
    );

    const manager = new RunManager({
      resolveCandidates: async (def) => (def.id === 'claude' ? [{ binary, source: 'env-override' }] : []),
    });
    t.after(() => manager.cancelAll());
    const app = agentsRoutes(manager, { testTimeoutMs: 10_000, stderrStallMs: 150 });

    // 1. Fatal stderr + hung stdin fails fast via stderr-stall
    process.env['PROBE_MODE'] = 'stall';
    const stallRes = await app.request('/claude/test', { method: 'POST' });
    const stallBody = (await stallRes.json()) as { ok: boolean; status?: string; error?: string };
    assert.equal(stallRes.status, 200);
    assert.equal(stallBody.ok, false);
    assert.equal(stallBody.status, 'failed');
    assert.match(stallBody.error ?? '', /Invalid API key format/);

    // 2. Slow startup (> stderrStallMs) with Warning containing "permission denied" MUST NOT be killed
    process.env['PROBE_MODE'] = 'slow-warn-perm';
    const okRes = await app.request('/claude/test', { method: 'POST' });
    const okBody = (await okRes.json()) as { ok: boolean; status?: string; error?: string };
    assert.equal(okRes.status, 200);
    assert.equal(okBody.ok, true, `benign Warning: ... permission denied must not fail probe: ${okBody.error ?? ''}`);
    assert.equal(okBody.status, 'succeeded');

    // 3. Process exits with code 0 after fatal stderr and zero effective reply -> ok: false + redacted secret
    process.env['PROBE_MODE'] = 'close0-fatal';
    const close0Res = await app.request('/claude/test', { method: 'POST' });
    const close0Body = (await close0Res.json()) as { ok: boolean; status?: string; error?: string };
    assert.equal(close0Res.status, 200);
    assert.equal(close0Body.ok, false, 'close(0) with empty reply and fatal stderr must fail');
    assert.equal(close0Body.status, 'failed');
    assert.match(close0Body.error ?? '', /Invalid API key/);
    assert.doesNotMatch(close0Body.error ?? '', /sk-ant-secret/);
    assert.match(close0Body.error ?? '', /\[REDACTED\]/);

    // 4. FATAL stderr + usage event (no reply text/tool output) MUST NOT falsely return ok: true
    process.env['PROBE_MODE'] = 'fatal-plus-usage';
    const usageRes = await app.request('/claude/test', { method: 'POST' });
    const usageBody = (await usageRes.json()) as { ok: boolean; status?: string; error?: string };
    assert.equal(usageRes.status, 200);
    assert.equal(usageBody.ok, false, 'FATAL stderr + bare usage must not falsely succeed');
    assert.equal(usageBody.status, 'failed');
    assert.match(usageBody.error ?? '', /FATAL: Invalid API key/);
    assert.doesNotMatch(usageBody.error ?? '', /eyJhbGci/);
  });

  it('handles multi-turn rotation, duplicate turn_end preservation, post-turn chatter, and next-turn reset', async (t) => {
    const dir = createTempDataDir('molio-multiturn-stderr-', t);
    t.after(() => delete process.env['MT_MODE']);

    const binary = writeFakeAgent(
      dir,
      'claude',
      `#!/usr/bin/env node
import readline from 'node:readline';
if (process.argv.includes('--version')) {
  console.log('2.1.0 (Claude Code)');
  process.exit(0);
}
const mode = process.env.MT_MODE || 'two-turns';
let turn = 0;
const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
  if (!line.trim()) return;
  turn += 1;
  if (mode === 'dup-turn-end-crash') {
    console.error('FATAL: qwen upstream protocol fault');
    // First turn_end via assistant.stop_reason, second turn_end via result (Qwen shape)
    console.log(JSON.stringify({ type: 'assistant', message: { id: 'm1', content: [{ type: 'text', text: 'partial' }], stop_reason: 'end_turn' } }));
    console.log(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, usage: { input_tokens: 1, output_tokens: 1 } }));
    setTimeout(() => {
      // Post-turn cleanup chatter before dying must NOT overwrite the archived fatal diagnostic
      console.error('closing transport cleanly');
      process.exit(1);
    }, 60);
    return;
  }
  if (turn === 1) {
    console.error('turn-1 transient stderr warning');
    console.log(JSON.stringify({ type: 'result', subtype: 'success', result: 'turn1 ok', is_error: false, usage: { input_tokens: 1, output_tokens: 1 } }));
  } else {
    process.exit(3);
  }
});
`,
    );

    const manager = new RunManager({
      resolveCandidates: async (def) => (def.id === 'claude' ? [{ binary, source: 'env-override' }] : []),
    });
    t.after(() => manager.cancelAll());

    // Part 1: Duplicate turn_end + post-turn exit chatter must preserve the turn's fatal stderr
    process.env['MT_MODE'] = 'dup-turn-end-crash';
    const dupRunId = await manager.createRun({ agentId: 'claude', message: 'turn 1' });
    const deadline = Date.now() + 10_000;
    while (!manager.isTerminal(dupRunId) && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 30));
    }
    const dupInfo = manager.getRunInfo(dupRunId);
    assert.equal(dupInfo?.status, 'failed');
    assert.match(dupInfo?.error ?? '', /FATAL: qwen upstream protocol fault/);
    assert.match(dupInfo?.error ?? '', /closing transport cleanly/);

    // Part 2: Starting turn 2 clears turn 1's archived warning
    process.env['MT_MODE'] = 'two-turns';
    let turn1Done = false;
    const runId = await manager.createRun({ agentId: 'claude', message: 'turn 1' });
    manager.onEvent(runId, (ev) => {
      if (ev.type === 'turn_end') turn1Done = true;
    });

    while (!turn1Done && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 30));
    }
    assert.equal(turn1Done, true, 'turn 1 should complete cleanly despite stderr warning');
    assert.deepEqual(manager.getPendingStderr(runId), ['turn-1 transient stderr warning']);

    manager.sendMessage(runId, 'turn 2');
    while (!manager.isTerminal(runId) && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 30));
    }
    const info = manager.getRunInfo(runId);
    assert.equal(info?.status, 'failed');
    assert.doesNotMatch(info?.error ?? '', /turn-1 transient stderr warning/);
    assert.match(info?.error ?? '', /exited with code 3/);
  });

  it('fast-fails normal multiTurn chat on fatal stderr with zero stdout progress instead of waiting 10 minutes', async (t) => {
    const dir = createTempDataDir('molio-multiturn-fatal-stall-', t);
    const prevStall = process.env['MOLIO_SPAWN_FATAL_STDERR_STALL_MS'];
    const prevIdle = process.env['MOLIO_SPAWN_IDLE_TIMEOUT_MS'];
    process.env['MOLIO_SPAWN_FATAL_STDERR_STALL_MS'] = '250';
    process.env['MOLIO_SPAWN_IDLE_TIMEOUT_MS'] = '30000';
    t.after(() => {
      if (prevStall === undefined) delete process.env['MOLIO_SPAWN_FATAL_STDERR_STALL_MS'];
      else process.env['MOLIO_SPAWN_FATAL_STDERR_STALL_MS'] = prevStall;
      if (prevIdle === undefined) delete process.env['MOLIO_SPAWN_IDLE_TIMEOUT_MS'];
      else process.env['MOLIO_SPAWN_IDLE_TIMEOUT_MS'] = prevIdle;
    });

    const binary = writeFakeAgent(
      dir,
      'claude',
      `#!/usr/bin/env node
if (process.argv.includes('--version')) {
  console.log('2.1.0 (Claude Code)');
  process.exit(0);
}
console.error('Error: Invalid API key — please log in');
// Stay open reading stdin without producing text/tool progress
setInterval(() => {}, 1000);
`,
    );

    const manager = new RunManager({
      resolveCandidates: async (def) => (def.id === 'claude' ? [{ binary, source: 'env-override' }] : []),
    });
    t.after(() => manager.cancelAll());

    const t0 = Date.now();
    const runId = await manager.createRun({ agentId: 'claude', message: 'hello' });
    const deadline = Date.now() + 10_000;
    while (!manager.isTerminal(runId) && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 30));
    }
    const elapsed = Date.now() - t0;
    const info = manager.getRunInfo(runId);
    assert.equal(info?.status, 'failed');
    assert.ok(elapsed < 5_000, `should fast-fail well before 30s idle timeout (took ${elapsed}ms)`);
    assert.match(info?.error ?? '', /Invalid API key/);
  });

  it('triggers Gemini immediateErrors even when the trust-override prompt is split across two stderr chunks without trailing newline', async (t) => {
    const dir = createTempDataDir('molio-gemini-split-stderr-', t);
    const binary = writeFakeAgent(
      dir,
      'gemini',
      `#!/usr/bin/env node
if (process.argv.includes('--version')) {
  console.log('0.57.0');
  process.exit(0);
}
process.stderr.write('Approval mode overridden to "default" ');
setTimeout(() => {
  // Deliberately omit trailing newline to simulate interactive TTY hang
  process.stderr.write('because the current folder is not trusted.');
}, 80);
setTimeout(() => process.exit(0), 5000);
`,
    );

    const manager = new RunManager({
      resolveCandidates: async (def) => (def.id === 'gemini' ? [{ binary, source: 'env-override' }] : []),
    });
    t.after(() => manager.cancelAll());

    const errors: string[] = [];
    const runId = await manager.createRun({ agentId: 'gemini', message: 'hi' });
    manager.onEvent(runId, (ev: AgentEvent) => {
      if (ev.type === 'error') errors.push(ev.message);
    });

    const deadline = Date.now() + 3_000;
    while (errors.length === 0 && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 30));
    }
    assert.equal(errors.length, 1, 'split headless-blocking prompt must emit immediate error before process exit');
    assert.match(errors[0] ?? '', /Approval mode overridden to "default" because the current folder is not trusted\./);
    manager.cancelRun(runId, 'test:done');
  });

  it('retains head + tail stderr lines with omitted count and enforces total char cap on large crash dumps', async (t) => {
    const dir = createTempDataDir('molio-stderr-cap-', t);
    const binary = writeFakeAgent(
      dir,
      'codex',
      `#!/usr/bin/env node
if (process.argv.includes('--version')) {
  console.log('codex-cli 0.199.0');
  process.exit(0);
}
for await (const _ of process.stdin) {}
console.error('Error: ROOT_CAUSE_HEADER_LINE_001');
for (let i = 2; i <= 55; i++) {
  console.error('frame_' + String(i).padStart(3, '0') + ': ' + 'x'.repeat(300));
}
console.error('FINAL_SUMMARY_TAIL_LINE_056');
process.exit(1);
`,
    );

    const manager = new RunManager({
      resolveCandidates: async (def) => (def.id === 'codex' ? [{ binary, source: 'env-override' }] : []),
    });
    t.after(() => manager.cancelAll());

    const runId = await manager.createRun({ agentId: 'codex', message: 'ping' });
    const deadline = Date.now() + 10_000;
    while (!manager.isTerminal(runId) && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 30));
    }
    const info = manager.getRunInfo(runId);
    assert.equal(info?.status, 'failed');
    const err = info?.error ?? '';
    assert.ok(err.length <= MAX_STDERR_ERROR_CHARS, `run.error (${err.length}) must not exceed ${MAX_STDERR_ERROR_CHARS} chars`);
    assert.match(err, /ROOT_CAUSE_HEADER_LINE_001/, 'must preserve initial root-cause line');
    assert.match(err, /FINAL_SUMMARY_TAIL_LINE_056/, 'must preserve trailing summary line');
    assert.match(err, /truncated|lines omitted/, 'must indicate middle omission');
  });

  it('[F1] rejects empty-reply /api/agents/:id/test when fatal stderr arrives after empty result, without newline, or evicted between head/tail', async (t) => {
    const dir = createTempDataDir('molio-probe-f1-', t);
    t.after(() => delete process.env['F1_MODE']);

    const binary = writeFakeAgent(
      dir,
      'claude',
      `#!/usr/bin/env node
if (process.argv.includes('--version')) {
  console.log('2.1.0 (Claude Code)');
  process.exit(0);
}
const mode = process.env.F1_MODE;
if (mode === 'result-then-late-fatal') {
  // Empty result (no assistant text/tool output), then FATAL 30ms later, then exit 0
  console.log(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, usage: { input_tokens: 1, output_tokens: 0 } }));
  setTimeout(() => {
    console.error('FATAL: Invalid API key sk-ant-late1234567890');
    process.exit(0);
  }, 30);
} else if (mode === 'unterminated-fatal-then-result') {
  // FATAL without trailing newline, then empty result, then exit 0
  process.stderr.write('FATAL: Invalid API key (no newline)');
  console.log(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, usage: { input_tokens: 1, output_tokens: 0 } }));
  setTimeout(() => process.exit(0), 20);
} else if (mode === 'middle-evicted-fatal') {
  // 10 notice + 1 FATAL + 20 notice, no stdout, exit 0
  for (let i = 1; i <= 10; i++) console.error('notice head ' + i);
  console.error('FATAL: evicted middle auth failure');
  for (let i = 1; i <= 20; i++) console.error('notice tail ' + i);
  process.exit(0);
}
`,
    );

    const manager = new RunManager({
      resolveCandidates: async (def) => (def.id === 'claude' ? [{ binary, source: 'env-override' }] : []),
    });
    t.after(() => manager.cancelAll());
    const app = agentsRoutes(manager, { testTimeoutMs: 10_000, stderrStallMs: 150 });

    // Case 1: Empty result followed 30ms later by FATAL + exit 0
    process.env['F1_MODE'] = 'result-then-late-fatal';
    const r1 = await app.request('/claude/test', { method: 'POST' });
    const b1 = (await r1.json()) as { ok: boolean; status?: string; error?: string };
    assert.equal(r1.status, 200);
    assert.equal(b1.ok, false, `empty result + late FATAL must fail: ${JSON.stringify(b1)}`);
    assert.equal(b1.status, 'failed');
    assert.match(b1.error ?? '', /FATAL: Invalid API key/);
    assert.doesNotMatch(b1.error ?? '', /sk-ant-late/);

    // Case 2: Unterminated FATAL (no \n) + empty result + exit 0
    process.env['F1_MODE'] = 'unterminated-fatal-then-result';
    const r2 = await app.request('/claude/test', { method: 'POST' });
    const b2 = (await r2.json()) as { ok: boolean; status?: string; error?: string };
    assert.equal(r2.status, 200);
    assert.equal(b2.ok, false, `unterminated FATAL + empty result must fail: ${JSON.stringify(b2)}`);
    assert.equal(b2.status, 'failed');
    assert.match(b2.error ?? '', /FATAL: Invalid API key \(no newline\)/);

    // Case 3: 10 notice + 1 FATAL + 20 notice (evicted from head/tail), no stdout, exit 0
    process.env['F1_MODE'] = 'middle-evicted-fatal';
    const r3 = await app.request('/claude/test', { method: 'POST' });
    const b3 = (await r3.json()) as { ok: boolean; status?: string; error?: string };
    assert.equal(r3.status, 200);
    assert.equal(b3.ok, false, `middle-evicted FATAL on exit 0 must fail: ${JSON.stringify(b3)}`);
    assert.equal(b3.status, 'failed');
    assert.match(b3.error ?? '', /FATAL: evicted middle auth failure/);
  });

  it('[F2] resets unterminated stderr line fragment on sendMessage so turn-1 fragment cannot kill turn 2', async (t) => {
    const dir = createTempDataDir('molio-f2-unterminated-', t);
    const prevStall = process.env['MOLIO_SPAWN_FATAL_STDERR_STALL_MS'];
    process.env['MOLIO_SPAWN_FATAL_STDERR_STALL_MS'] = '200';
    t.after(() => {
      if (prevStall === undefined) delete process.env['MOLIO_SPAWN_FATAL_STDERR_STALL_MS'];
      else process.env['MOLIO_SPAWN_FATAL_STDERR_STALL_MS'] = prevStall;
    });

    const binary = writeFakeAgent(
      dir,
      'claude',
      `#!/usr/bin/env node
import readline from 'node:readline';
if (process.argv.includes('--version')) {
  console.log('2.1.0 (Claude Code)');
  process.exit(0);
}
let turn = 0;
const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
  if (!line.trim()) return;
  turn += 1;
  if (turn === 1) {
    // Write unterminated FATAL fragment without newline, then reply cleanly
    process.stderr.write('FATAL: turn-1 plugin failed');
    console.log(JSON.stringify({ type: 'assistant', message: { id: 'm1', content: [{ type: 'text', text: 'pong-1' }], stop_reason: 'end_turn' } }));
    console.log(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, usage: { input_tokens: 1, output_tokens: 1 } }));
  } else {
    // Turn 2 writes only a bare newline to stderr and replies after 450ms (> 200ms stall)
    process.stderr.write('\\n');
    setTimeout(() => {
      console.log(JSON.stringify({ type: 'assistant', message: { id: 'm2', content: [{ type: 'text', text: 'pong-2' }], stop_reason: 'end_turn' } }));
      console.log(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, usage: { input_tokens: 1, output_tokens: 1 } }));
    }, 450);
  }
});
`,
    );

    const manager = new RunManager({
      resolveCandidates: async (def) => (def.id === 'claude' ? [{ binary, source: 'env-override' }] : []),
    });
    t.after(() => manager.cancelAll());

    const errors: string[] = [];
    const replies: string[] = [];
    const runId = await manager.createRun({
      agentId: 'claude',
      message: 'turn 1',
      onTurnComplete: (text) => replies.push(text.trim()),
    });
    manager.onEvent(runId, (ev) => {
      if (ev.type === 'error') errors.push(ev.message);
    });

    const deadline = Date.now() + 10_000;
    while (replies.length < 1 && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 25));
    }
    assert.equal(replies[0], 'pong-1');

    // Start turn 2 — must discard turn 1's unterminated FATAL fragment
    manager.sendMessage(runId, 'turn 2');
    while (replies.length < 2 && !manager.isTerminal(runId) && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 25));
    }
    assert.equal(manager.getRunInfo(runId)?.status, 'running', 'turn 2 must not be killed by turn-1 stderr fragment');
    assert.equal(replies[1], 'pong-2');
    assert.deepEqual(errors, []);
  });

  it('[F11] defers fatal-stderr stall during declared recoverable 503 retry while keeping 401/403 fast-fail', async (t) => {
    const dir = createTempDataDir('molio-f11-retry-grace-', t);
    const prevStall = process.env['MOLIO_SPAWN_FATAL_STDERR_STALL_MS'];
    const prevIdle = process.env['MOLIO_SPAWN_IDLE_TIMEOUT_MS'];
    process.env['MOLIO_SPAWN_FATAL_STDERR_STALL_MS'] = '250';
    process.env['MOLIO_SPAWN_IDLE_TIMEOUT_MS'] = '30000';
    t.after(() => {
      if (prevStall === undefined) delete process.env['MOLIO_SPAWN_FATAL_STDERR_STALL_MS'];
      else process.env['MOLIO_SPAWN_FATAL_STDERR_STALL_MS'] = prevStall;
      if (prevIdle === undefined) delete process.env['MOLIO_SPAWN_IDLE_TIMEOUT_MS'];
      else process.env['MOLIO_SPAWN_IDLE_TIMEOUT_MS'] = prevIdle;
      delete process.env['F11_MODE'];
    });

    const binary = writeFakeAgent(
      dir,
      'claude',
      `#!/usr/bin/env node
if (process.argv.includes('--version')) {
  console.log('2.1.0 (Claude Code)');
  process.exit(0);
}
const mode = process.env.F11_MODE || '503-recover';
if (mode === '503-recover') {
  console.log(JSON.stringify({
    type: 'system',
    subtype: 'api_retry',
    attempt: 1,
    max_retries: 5,
    retry_delay_ms: 600,
    error_status: 503,
    error: 'service_unavailable',
  }));
  setTimeout(() => {
    console.error('Error: upstream unavailable, retrying in 600ms');
  }, 60);
  setTimeout(() => {
    console.log(JSON.stringify({ type: 'assistant', message: { id: 'm1', content: [{ type: 'text', text: 'pong' }], stop_reason: 'end_turn' } }));
    console.log(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, usage: { input_tokens: 1, output_tokens: 1 } }));
  }, 700);
  setTimeout(() => process.exit(0), 5000);
} else if (mode === '503-then-401-stderr') {
  console.log(JSON.stringify({
    type: 'system',
    subtype: 'api_retry',
    attempt: 1,
    max_retries: 5,
    retry_delay_ms: 9000,
    error_status: 503,
    error: 'service_unavailable',
  }));
  setTimeout(() => {
    console.error('Error: 401 Unauthorized — invalid API key');
  }, 60);
  setInterval(() => {}, 1000);
} else if (mode === '401-retry') {
  console.log(JSON.stringify({
    type: 'system',
    subtype: 'api_retry',
    attempt: 1,
    max_retries: 10,
    retry_delay_ms: 9000,
    error_status: 401,
    error: 'authentication_failed',
  }));
  setInterval(() => {}, 1000);
}
`,
    );

    const manager = new RunManager({
      resolveCandidates: async (def) => (def.id === 'claude' ? [{ binary, source: 'env-override' }] : []),
    });
    t.after(() => manager.cancelAll());

    // 1. Recoverable 503 retry + Error: stderr 60ms later must survive past 250ms stall and finish with 'pong'
    process.env['F11_MODE'] = '503-recover';
    const errors1: string[] = [];
    let reply1 = '';
    const run1 = await manager.createRun({
      agentId: 'claude',
      message: 'hi',
      onTurnComplete: (text) => { reply1 = text.trim(); },
    });
    manager.onEvent(run1, (ev) => {
      if (ev.type === 'error') errors1.push(ev.message);
    });
    const deadline1 = Date.now() + 10_000;
    while (!reply1 && !manager.isTerminal(run1) && Date.now() < deadline1) {
      await new Promise((r) => setTimeout(r, 25));
    }
    assert.equal(reply1, 'pong', `503 recoverable retry should complete with pong (errors=${JSON.stringify(errors1)})`);
    assert.deepEqual(errors1, []);
    manager.cancelRun(run1, 'test:done');

    // 2. Explicit 401 stderr during a 503 retry grace window must STILL fast-fail within stall budget
    process.env['F11_MODE'] = '503-then-401-stderr';
    const t2 = Date.now();
    const run2 = await manager.createRun({ agentId: 'claude', message: 'hi' });
    const deadline2 = Date.now() + 5_000;
    while (!manager.isTerminal(run2) && Date.now() < deadline2) {
      await new Promise((r) => setTimeout(r, 25));
    }
    const elapsed2 = Date.now() - t2;
    assert.equal(manager.getRunInfo(run2)?.status, 'failed');
    assert.ok(elapsed2 < 3_000, `401 stderr must fast-fail rather than wait 9s retry grace (took ${elapsed2}ms)`);
    assert.match(manager.getRunInfo(run2)?.error ?? '', /401 Unauthorized/);

    // 3. Structured 401 api_retry must still emit immediate auth error
    process.env['F11_MODE'] = '401-retry';
    const errors3: string[] = [];
    const t3 = Date.now();
    const run3 = await manager.createRun({ agentId: 'claude', message: 'hi' });
    manager.onEvent(run3, (ev) => {
      if (ev.type === 'error') errors3.push(ev.message);
    });
    const deadline3 = Date.now() + 5_000;
    while (errors3.length === 0 && Date.now() < deadline3) {
      await new Promise((r) => setTimeout(r, 25));
    }
    assert.ok(Date.now() - t3 < 3_000);
    assert.match(errors3[0] ?? '', /HTTP 401/);
    manager.cancelRun(run3, 'test:done');
  });
});
