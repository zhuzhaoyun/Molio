import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { RunManager } from '../../src/core/RunManager.js';
import { classifyStderrChunk } from '../../src/core/runtimes/stderr.js';
import { agentsRoutes } from '../../src/routes/agents.js';

// Captured from codex exec 0.178.0. These can all precede a successful turn.
const diagnostics = [
  'WARNING: This thread is configured to ask a human for approval. `codex exec` runs non-interactively and immediately rejects approval requests it receives.',
  '- To review requests yourself, run this turn from the TUI.',
  "- To change the thread's saved reviewer, pass `--config 'approvals_reviewer=\"auto_review\"'` to `codex exec resume`.",
  "- To disable approval prompts for this and future turns, pass `--config 'approval_policy=\"never\"'` to `codex exec resume`.",
  "2026-12-16T07:11:47.783957Z  WARN codex_skills::interface: ignoring interface.icon_small: icon path with '..' must resolve under plugin assets/",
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

describe('Codex non-interactive startup diagnostics', () => {
  it('logs each line even if the banner arrives in separate writes', () => {
    for (const line of diagnostics) {
      assert.deepEqual(classifyStderrChunk('codex', line), [{ type: 'raw', line }]);
    }
  });

  it('preserves actual errors in the same chunk and leaves other agents alone', () => {
    const errors = [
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
      'unable to process image: invalid or unsupported image data',
      '2026-12-16T07:11:47.695255Z ERROR codex_models_manager::manager: failed to refresh available models: 401 Unauthorized',
      '- To continue, log in again.',
    ];
    const events = classifyStderrChunk('codex', [...diagnostics, ...errors].join('\r\n'));
    assert.deepEqual(events.filter(e => e.type === 'error'), [{ type: 'error', message: errors.join('\n') }]);
    assert.equal(classifyStderrChunk('claude', diagnostics[0]!)[0]?.type, 'error');
  });

  for (const result of ['success', 'turn.failed', 'exit'] as const) {
    it(`waits for the Codex result after the banner (${result})`, async (t) => {
      const dir = mkdtempSync(join(tmpdir(), 'molio-codex-test-'));
      const previous = process.env['MOLIO_DATA_DIR'];
      process.env['MOLIO_DATA_DIR'] = dir;
      t.after(() => {
        if (previous === undefined) delete process.env['MOLIO_DATA_DIR'];
        else process.env['MOLIO_DATA_DIR'] = previous;
        rmSync(dir, { recursive: true, force: true });
      });
      const binary = join(dir, process.platform === 'win32' ? 'codex.cmd' : 'codex.mjs');
      writeFileSync(join(dir, 'codex.mjs'), `#!/usr/bin/env node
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
`, { mode: 0o755 });
      if (process.platform === 'win32') writeFileSync(binary, '@node "%~dp0codex.mjs" %*\r\n');
      writeFileSync(join(dir, 'config.json'), JSON.stringify({ agents: { codex: { env: { CODEX_BIN: binary } } } }));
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
});
