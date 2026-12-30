import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AgentEvent } from '@molio/contracts';
import { RunManager } from '../../src/core/RunManager.js';

/**
 * Error-driven integration tests driving real `RunManager` error deduplication
 * and multi-turn error-state isolation:
 *
 * 1. `finishRun` must not emit a duplicate `error` event when the current turn
 *    already emitted one — EVEN IF > MAX_EVENTS (2000) subsequent events evicted
 *    the original `error` event from `run.events`.
 * 2. When a multi-turn run emits an `error` in turn 1 and stays alive, starting
 *    turn 2 via `sendMessage` must reset `run.error` and `turnErrorEmitted` so
 *    a failure in turn 2 is surfaced cleanly rather than swallowed by turn 1's
 *    stale error state.
 * 3. When a run fails without any prior `error` event in the current turn,
 *    `finishRun` emits exactly one `error` event before `status: failed`.
 * 4. Succeeded runs never emit an `error` event.
 */

function setupFakeAgent(
  t: { after: (fn: () => void) => void },
  agentId: string,
  scriptBody: string,
): { manager: RunManager; dir: string } {
  const dir = mkdtempSync(join(tmpdir(), 'molio-finish-dedup-'));
  const prevData = process.env['MOLIO_DATA_DIR'];
  process.env['MOLIO_DATA_DIR'] = dir;
  t.after(() => {
    if (prevData === undefined) delete process.env['MOLIO_DATA_DIR'];
    else process.env['MOLIO_DATA_DIR'] = prevData;
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    } catch {
      /* Windows CWD lock release */
    }
  });

  const mjsName = `${agentId}.mjs`;
  const binary = join(dir, process.platform === 'win32' ? `${agentId}.cmd` : mjsName);
  writeFileSync(join(dir, mjsName), scriptBody, { mode: 0o755 });
  if (process.platform === 'win32') {
    writeFileSync(binary, `@node "%~dp0${mjsName}" %*\r\n`);
  }
  writeFileSync(
    join(dir, 'config.json'),
    JSON.stringify({ agents: { [agentId]: { env: { [`${agentId.toUpperCase()}_BIN`]: binary } } } }),
  );
  const manager = new RunManager({
    resolveCandidates: async (def) => (def.id === agentId ? [{ binary, source: 'env-override' }] : []),
  });
  t.after(() => manager.cancelAll('test:cleanup'));
  return { manager, dir };
}

describe('RunManager finishRun error deduplication & multi-turn reset', () => {
  it('does NOT emit a duplicate error even after >2000 subsequent events evict the earlier error from run.events', async (t) => {
    const { manager } = setupFakeAgent(
      t,
      'codex',
      `#!/usr/bin/env node
if (process.argv.includes('--version')) { console.log('codex-cli 0.199.0'); process.exit(0); }
for await (const _ of process.stdin) {}
console.log(JSON.stringify({ type: 'turn.failed', error: { message: 'Turn 1 primary error' } }));
// Emit > 2000 raw/text events to evict the error event from RunManager's 2000-entry ring buffer
for (let i = 0; i < 2100; i++) {
  console.log('noise-' + i);
}
process.exit(1);
`,
    );

    const emittedErrors: string[] = [];
    const runId = await manager.createRun({ agentId: 'codex', message: 'hi' });
    manager.onEvent(runId, (ev: AgentEvent) => {
      if (ev.type === 'error') emittedErrors.push(ev.message);
    });

    const deadline = Date.now() + 15_000;
    while (!manager.isTerminal(runId) && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 30));
    }

    assert.equal(manager.getRunInfo(runId)?.status, 'failed');
    assert.equal(manager.getRunInfo(runId)?.error, 'Turn 1 primary error');
    assert.deepEqual(
      emittedErrors,
      ['Turn 1 primary error'],
      'finishRun must deduplicate via turnErrorEmitted even when run.events evicted the original error',
    );
  });

  it('resets run.error and turnErrorEmitted on sendMessage so turn 2 failures are not swallowed by turn 1 error', async (t) => {
    const { manager } = setupFakeAgent(
      t,
      'claude',
      `#!/usr/bin/env node
import readline from 'node:readline';
if (process.argv.includes('--version')) { console.log('2.1.0 (Claude Code)'); process.exit(0); }
let turn = 0;
const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
  if (!line.trim()) return;
  turn += 1;
  if (turn === 1) {
    // Turn 1 emits a structured error result, yet the multi-turn process stays alive
    console.log(JSON.stringify({ type: 'result', is_error: true, errors: ['Turn 1 transient failure'] }));
  } else {
    // Turn 2 fails via stderr + non-zero exit (no stdout error frame)
    console.error('Error: Turn 2 fatal crash');
    process.exit(1);
  }
});
`,
    );

    const emittedErrors: string[] = [];
    const runId = await manager.createRun({ agentId: 'claude', message: 'turn 1' });
    manager.onEvent(runId, (ev: AgentEvent) => {
      if (ev.type === 'error') emittedErrors.push(ev.message);
    });

    const deadline = Date.now() + 10_000;
    while (emittedErrors.length < 1 && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 30));
    }
    assert.deepEqual(emittedErrors, ['Turn 1 transient failure']);
    assert.equal(manager.getRunInfo(runId)?.error, 'Turn 1 transient failure');

    // Start turn 2 — must clear stale turn-1 run.error & turnErrorEmitted
    manager.sendMessage(runId, 'turn 2');
    assert.equal(manager.getRunInfo(runId)?.error, null);

    while (!manager.isTerminal(runId) && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 30));
    }

    assert.equal(manager.getRunInfo(runId)?.status, 'failed');
    assert.match(manager.getRunInfo(runId)?.error ?? '', /Error: Turn 2 fatal crash/);
    assert.equal(emittedErrors.length, 2, 'turn 2 crash must emit its own error event');
    assert.match(emittedErrors[1] ?? '', /Error: Turn 2 fatal crash/);
  });

  it('emits exactly one error on failure without prior error and zero errors on clean success', async (t) => {
    const { manager } = setupFakeAgent(
      t,
      'codex',
      `#!/usr/bin/env node
if (process.argv.includes('--version')) { console.log('codex-cli 0.199.0'); process.exit(0); }
for await (const _ of process.stdin) {}
if (process.env.SHOULD_FAIL === '1') {
  console.error('Error: crash without stdout error frame');
  process.exit(1);
}
console.log(JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: 'ok' } }));
console.log(JSON.stringify({ type: 'turn.completed', usage: { output_tokens: 1 } }));
`,
    );
    t.after(() => delete process.env['SHOULD_FAIL']);

    // 1. Clean success -> 0 error events
    const okEvents: AgentEvent[] = [];
    const okId = await manager.createRun({ agentId: 'codex', message: 'hi' });
    manager.onEvent(okId, (ev) => okEvents.push(ev));
    const deadline = Date.now() + 10_000;
    while (!manager.isTerminal(okId) && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 30));
    }
    assert.equal(manager.getRunInfo(okId)?.status, 'succeeded');
    assert.equal(okEvents.filter((e) => e.type === 'error').length, 0);

    // 2. Failure without prior stdout error -> exactly 1 error event before status: failed
    process.env['SHOULD_FAIL'] = '1';
    const failEvents: AgentEvent[] = [];
    const failId = await manager.createRun({ agentId: 'codex', message: 'hi' });
    manager.onEvent(failId, (ev) => failEvents.push(ev));
    while (!manager.isTerminal(failId) && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 30));
    }
    assert.equal(manager.getRunInfo(failId)?.status, 'failed');
    const errorIndices = failEvents
      .map((e, i) => (e.type === 'error' ? i : -1))
      .filter((i) => i >= 0);
    const failedStatusIndex = failEvents.findIndex((e) => e.type === 'status' && e.label === 'failed');
    assert.equal(errorIndices.length, 1);
    assert.ok(failedStatusIndex > errorIndices[0]!, 'error must precede terminal failed status');
  });
});
