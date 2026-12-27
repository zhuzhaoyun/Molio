import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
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
});
