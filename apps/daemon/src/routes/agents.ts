import { Hono } from 'hono';
import { stream } from 'hono/streaming';
import type { RunManager } from '../core/RunManager.js';
import { getAgentConfig, setAgentConfig } from '../core/config.js';
import { getAgentDef } from '../core/runtimes/registry.js';
import { installAgent } from '../core/runtimes/install.js';
import { CodexConfigError } from '../core/runtimes/codex-config.js';
import { CatalogAuthError, codexLaunch, codexProbeDirectory, codexSettings, discoverLocal, saveCodexSettings } from '../core/runtimes/codex-settings.js';
import {
  applyHermesProvider,
  getHermesProviderState,
  HermesConfigError,
  type ApplyHermesProviderOpts,
} from '../core/runtimes/hermes-config.js';
import {
  isFatalStderrLine,
  isUnrecoverableAuthOrCliStderrLine,
  redactSecrets,
  truncateStderrText,
} from '../core/runtimes/stderr.js';
import type { InstallEvent, ApiRetryInfo } from '@molio/contracts';

/** Agent ids whose provider config Molio manages (native config files). */
const PROVIDER_AGENTS = new Set(['codex', 'hermes']);

export interface AgentsRoutesOptions {
  /** Override connectivity test outer timeout budget (ms) — used by unit tests. */
  testTimeoutMs?: number;
  /** Grace window (ms) after deferred stderr appears with zero structured stdout before failing fast in `/test`. */
  stderrStallMs?: number;
}

export function agentsRoutes(runManager: RunManager, opts?: AgentsRoutesOptions): Hono {
  const app = new Hono();

  // GET / — list detected agents. Detection is async + TTL-cached + probed in
  // parallel (see RunManager.detectAgentsAsync): the old sync re-scan froze
  // the whole daemon event loop for seconds on every first-screen load.
  // ?refresh=1 drops the TTL cache first, so the settings 「重新扫描」 button
  // really re-probes instead of being handed the cached snapshot.
  app.get('/', async (c) => {
    if (c.req.query('refresh') === '1') runManager.invalidateAgentCache();
    const agents = await runManager.detectAgentsAsync();
    return c.json({ agents });
  });

  // POST /:agentId/test — test agent connectivity with a short run
  app.post('/:agentId/test', async (c) => {
    const agentId = c.req.param('agentId');
    const def = getAgentDef(agentId);
    // ACP agents (Hermes) have a slow cold start — plugin/MCP loading can
    // take well over 30s on a slow machine. Give them a longer outer budget.
    const isAcp = def?.transport === 'acp-jsonrpc';
    const timeoutMs = opts?.testTimeoutMs ?? (isAcp ? 120_000 : agentId === 'codex' ? 60_000 : 30_000);
    const stderrStallMs = opts?.stderrStallMs ?? 2_500;

    // Snapshot the exact draft before any asynchronous probe. Never persist a
    // test or retry a malformed request using the last saved provider.
    let probe: ReturnType<typeof codexLaunch> | undefined;
    if (agentId === 'codex') {
      try {
        const raw = await c.req.text();
        probe = codexLaunch(raw ? JSON.parse(raw) : undefined);
      } catch {
        return c.json({ ok: false, error: 'Invalid Codex settings', code: 'invalid' }, 400);
      }
    }

    // Explicit connectivity test — force a fresh probe, not the TTL cache.
    runManager.invalidateAgentCache();
    const agents = await runManager.detectAgentsAsync();
    const agent = agents.find((a) => a.id === agentId);
    if (!agent) {
      return c.json({ ok: false, error: `Unknown agent: ${agentId}` }, 404);
    }
    if (!agent.available) {
      return c.json({ ok: false, error: `${agentId} is not installed` }, 400);
    }

    const startedAt = Date.now();
    try {
      // ACP test depth — two modes:
      //   • Handshake-only (default; hermes): initialize + session/new. The
      //     `models` event signals the full handshake (MCP load, plugin
      //     discovery, provider connection) succeeded. Deliberately NOT a
      //     real LLM turn: LLM latency is environment-dependent (provider,
      //     network, model) and would make the test flaky for reasons
      //     unrelated to "is the runtime installed correctly".
      //   • Real minimal turn (acp.testWithPrompt; dsh): dsh's session/new
      //     succeeds WITHOUT credentials (models come from local
      //     configOptions), so a handshake-only test shows green while the
      //     first real message fails on a missing API key — the exact trap
      //     hit on a real machine (2026-10-04). Send the same "pong" ping
      //     the stdio agents use and require turn_end.
      // For stdio-jsonl agents, keep sending "pong" as before.
      const acpPromptTest = isAcp && def?.acp?.testWithPrompt === true;
      const message = isAcp && !acpPromptTest ? '' : 'Reply with exactly: "pong"';
      if (probe) {
        let reply = '';
        const id = await runManager.createRun({
          agentId, message, cwd: codexProbeDirectory(),
          onTurnComplete: text => { reply = text.trim(); },
        }, probe);
        const deadline = startedAt + timeoutMs;
        while (!runManager.isTerminal(id)) {
          // A completed text turn proves connectivity. Codex can spend tens
          // of seconds refreshing its catalog after turn_end before exiting.
          if (reply) {
            runManager.cancelRun(id, 'agent-test:done');
            return c.json({ ok: true, elapsed: Date.now() - startedAt, status: 'succeeded' });
          }
          if (c.req.raw.signal.aborted || Date.now() >= deadline) {
            runManager.cancelRun(id, 'agent-test:timeout');
            return c.json({ ok: false, elapsed: Date.now() - startedAt, error: 'Test timed out', code: 'timeout' }, 408);
          }
          await new Promise(resolve => setTimeout(resolve, 100));
        }
        const info = runManager.getRunInfo(id);
        const elapsed = Date.now() - startedAt;
        // Some incompatible endpoints exit cleanly with usage but no text.
        if (info?.status === 'succeeded' && reply) return c.json({ ok: true, elapsed, status: 'succeeded' });
        // Never echo provider responses (which can include credentials).
        const error = info?.error ?? '';
        const code = /401|403|unauthori[sz]ed|invalid.api.key/i.test(error) ? 'authError'
          : /404|model.not.found/i.test(error) ? 'notFound'
          : /connect|unreachable|refused|dns/i.test(error) ? 'offline'
          : info?.status === 'succeeded' ? 'noReply' : 'testFailed';
        const safeError = /\b401\b/.test(error) ? '401 Unauthorized'
          : /\b403\b/.test(error) ? '403 Forbidden' : 'Codex test failed';
        return c.json({ ok: false, elapsed, status: 'failed', error: safeError, code });
      }
      const runId = await runManager.createRun({ agentId, message });

      let turnCompleted = false;
      let turnError: string | null = null;
      // Last system/api_retry diagnostic (Claude Code retries failed API calls
      // with exponential backoff for minutes). Included in the timeout error
      // so "Test timed out" alone doesn't hide an ongoing 429/5xx retry storm.
      // 401/403 never reach here — the stream handler fails fast on those.
      // Holder object: TS CFA narrows closure-assigned `let`s to null/never.
      const retryState: { last: ApiRetryInfo | null } = { last: null };
      let retryGraceUntilMs = 0;
      let sawEffectiveOutput = false;
      let sawNormalTurnEnd = false;
      let firstFatalStderrAt: number | null = null;

      const getProbeStderrState = (): { lines: string[]; firstFatal: string | null } => {
        const lines = runManager.getPendingStderr?.(runId) ?? [];
        const firstFatal =
          runManager.getFirstFatalStderr?.(runId) ??
          lines.find((l) => isFatalStderrLine(l)) ??
          null;
        return { lines, firstFatal };
      };

      const maybeCompleteStdioTurn = (): void => {
        if (isAcp || turnCompleted) return;
        // Require BOTH a normal `turn_end` AND effective reply/tool output
        // before declaring early success on an open stdio process. Empty
        // `result` (`turn_end` + `usage` without text/tool output) must wait
        // for process exit (or real reply content) so late/unterminated fatal
        // stderr cannot be masked as ok:true.
        if (sawNormalTurnEnd && sawEffectiveOutput) {
          turnCompleted = true;
        }
      };

      const unsubscribe = runManager.onEvent(runId, (event) => {
        if (
          (event.type === 'text_delta' && event.delta.trim().length > 0) ||
          (event.type === 'thinking_delta' && event.delta.trim().length > 0) ||
          event.type === 'tool_use' ||
          event.type === 'tool_result'
        ) {
          sawEffectiveOutput = true;
        }
        if (acpPromptTest) {
          // Real-turn mode: `models` fires early (right after session/new)
          // and must NOT count as success — only turn_end proves credentials
          // and the LLM path actually work.
          if (event.type === 'turn_end') {
            turnCompleted = true;
          } else if (event.type === 'error') {
            turnError = event.message;
            turnCompleted = true;
          }
        } else if (isAcp && event.type === 'models') {
          // ACP handshake complete: initialize + session/new succeeded,
          // plugins loaded, provider connected, models returned.
          turnCompleted = true;
        } else if (event.type === 'error') {
          turnError = event.message;
          turnCompleted = true;
        } else if (!isAcp && event.type === 'turn_end') {
          if (event.stopReason === 'error') {
            const { lines: pending, firstFatal } = getProbeStderrState();
            const detail = pending.length > 0 ? pending.join('\n') : (firstFatal ?? 'Agent turn ended with error');
            turnError = redactSecrets(truncateStderrText(detail));
            turnCompleted = true;
          } else if (event.stopReason !== 'tool_use') {
            sawNormalTurnEnd = true;
            maybeCompleteStdioTurn();
          }
        } else if (event.type === 'status' && event.label === 'retrying' && event.retry) {
          retryState.last = event.retry;
          const retryStatus = event.retry.errorStatus;
          if (retryStatus !== 401 && retryStatus !== 403) {
            const delayMs =
              typeof event.retry.delayMs === 'number' &&
              Number.isFinite(event.retry.delayMs) &&
              event.retry.delayMs > 0
                ? event.retry.delayMs
                : stderrStallMs;
            retryGraceUntilMs = Math.max(retryGraceUntilMs, Date.now() + delayMs + 5_000);
          }
        }
      });

      // Poll until turn completes, process exits, stderr stall, or timeout
      const pollMs = Math.min(300, Math.max(25, Math.floor(stderrStallMs / 4)));
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        if (turnCompleted) {
          unsubscribe?.();
          runManager.cancelRun(runId, 'agent-test:done');
          const elapsed = Date.now() - startedAt;
          const ok = !turnError;
          return c.json({
            ok,
            elapsed,
            status: ok ? 'succeeded' : 'failed',
            error: ok ? undefined : redactSecrets(turnError!),
          });
        }

        if (runManager.isTerminal(runId)) {
          unsubscribe?.();
          const info = runManager.getRunInfo(runId);
          const elapsed = Date.now() - startedAt;
          const { lines: pendingStderr, firstFatal } = !isAcp
            ? getProbeStderrState()
            : { lines: [], firstFatal: null };
          if (
            !isAcp &&
            info?.status === 'succeeded' &&
            !sawEffectiveOutput &&
            firstFatal
          ) {
            const detail = pendingStderr.length > 0 ? pendingStderr.join('\n') : firstFatal;
            return c.json({
              ok: false,
              elapsed,
              status: 'failed',
              stopReason: info?.lastStopReason ?? null,
              error: redactSecrets(truncateStderrText(detail)),
            });
          }
          const ok = info?.status === 'succeeded';
          return c.json({
            ok,
            elapsed,
            status: info?.status ?? 'unknown',
            stopReason: info?.lastStopReason ?? null,
            error: ok ? undefined : (info?.error ? redactSecrets(info.error) : null),
          });
        }

        // Non-ACP stdio CLIs (e.g. multiTurn Claude) that emit fatal auth/arg
        // stderr on startup and stay alive reading stdin without producing any
        // effective output fail fast after `stderrStallMs` instead of hanging
        // 30s, while benign slow-startup warnings and declared recoverable
        // retry backoffs do not prematurely kill probes.
        if (!isAcp) {
          const { lines: pending, firstFatal } = getProbeStderrState();
          const hasAuthFatal =
            (firstFatal !== null && isUnrecoverableAuthOrCliStderrLine(firstFatal)) ||
            pending.some(isUnrecoverableAuthOrCliStderrLine);
          const inRetryGrace = !hasAuthFatal && retryGraceUntilMs > 0 && Date.now() < retryGraceUntilMs;
          if (!sawEffectiveOutput && firstFatal && !inRetryGrace) {
            firstFatalStderrAt ??= Date.now();
            if (Date.now() - firstFatalStderrAt >= stderrStallMs) {
              unsubscribe?.();
              runManager.cancelRun(runId, 'agent-test:stderr-stall');
              const detail = pending.length > 0 ? pending.join('\n') : firstFatal;
              return c.json({
                ok: false,
                elapsed: Date.now() - startedAt,
                status: 'failed',
                error: redactSecrets(truncateStderrText(detail)),
              });
            }
          } else {
            firstFatalStderrAt = null;
          }
        }

        await new Promise((r) => setTimeout(r, pollMs));
      }

      // Timeout — snapshot any buffered stderr BEFORE cancelRun clears state
      const pendingBeforeCancel = runManager.getPendingStderr?.(runId) ?? [];
      unsubscribe?.();
      runManager.cancelRun(runId, 'agent-test:timeout');
      const elapsed = Date.now() - startedAt;
      // If the agent was stuck retrying API errors (429/5xx/network), say so —
      // a bare "timed out" hides the real cause (observed: Claude Code retries
      // with exponential backoff for minutes on a dead/expired provider).
      const lastRetry = retryState.last;
      const retryHint = lastRetry
        ? ` (agent was retrying API errors — attempt ${lastRetry.attempt ?? '?'}/${lastRetry.maxRetries ?? '?'}`
          + `${lastRetry.errorStatus ? `, HTTP ${lastRetry.errorStatus}` : ''}`
          + `${lastRetry.error ? ` ${lastRetry.error}` : ''})`
        : '';
      const stderrHint = pendingBeforeCancel.length > 0
        ? ` (stderr: ${redactSecrets(truncateStderrText(pendingBeforeCancel.slice(-5).join(' | '), 1000))})`
        : '';
      return c.json({ ok: false, elapsed, error: `Test timed out after ${Math.round(timeoutMs / 1000)}s${retryHint}${stderrHint}` }, 408);
    } catch (err) {
      if (probe) return c.json({ ok: false, error: 'Codex test failed', code: 'testFailed' }, 500);
      const elapsed = Date.now() - startedAt;
      return c.json({
        ok: false,
        elapsed,
        error: (err as Error).message,
      }, 500);
    }
  });

  // POST /:agentId/install — one-click install an agent via SSE
  app.post('/:agentId/install', async (c) => {
    const agentId = c.req.param('agentId');
    const def = getAgentDef(agentId);

    if (!def) {
      return c.json({ error: `Unknown agent: ${agentId}` }, 404);
    }
    if (!def.install) {
      return c.json({ error: `Agent ${agentId} does not support auto-install` }, 400);
    }

    // Check if already installed — fresh probe, not the TTL cache.
    runManager.invalidateAgentCache();
    const agents = await runManager.detectAgentsAsync();
    const agent = agents.find((a) => a.id === agentId);
    if (agent?.available) {
      return c.json({ error: `${agentId} is already installed` }, 400);
    }

    c.header('Content-Type', 'text/event-stream');
    c.header('Cache-Control', 'no-cache');
    c.header('Connection', 'keep-alive');

    return stream(c, async (s) => {
      const ac = new AbortController();
      // Abort install when the client disconnects
      s.onAbort(() => ac.abort());

      try {
        await installAgent({
          agentId,
          signal: ac.signal,
          onEvent: (event: InstallEvent) => {
            s.write(`data: ${JSON.stringify(event)}\n\n`);
          },
        });
      } finally {
        // Success or failure: the on-disk binary situation may have changed
        // (installed / partially installed) — never serve a stale cache here,
        // or the UI would keep showing "not installed" for up to the TTL.
        runManager.invalidateAgentCache();
      }
    });
  });

  app.on(['GET', 'POST'], '/codex/models/:provider', async (c) => {
    const provider = c.req.param('provider');
    try {
      if (provider === 'official') {
        runManager.invalidateAgentCache();
        return c.json({ models: codexSettings(true).models });
      }
      const body = c.req.method === 'POST' ? await c.req.json() : {};
      return c.json({ models: await discoverLocal(provider, fetch, body) });
    } catch (err) {
      if (err instanceof CatalogAuthError) return c.json({ code: 'authError' }, 401);
      return c.json({ error: 'Model catalog unavailable' }, err instanceof CodexConfigError ? 400 : 503);
    }
  });

  app.get('/:agentId/provider', (c) => {
    const agentId = c.req.param('agentId');
    if (!PROVIDER_AGENTS.has(agentId)) {
      return c.json({ error: `Provider config is only supported for: ${[...PROVIDER_AGENTS].join(', ')}` }, 400);
    }

    if (agentId === 'hermes') {
      const state = getHermesProviderState();
      // Nothing configured in live files → fall back to the last preset saved
      // in Molio config so the UI shows the user's previous selection.
      if (!state.provider && !state.baseUrl && !state.model) {
        const saved = getAgentConfig('hermes').provider;
        if (saved?.presetId) {
          return c.json({ ...state, presetHint: saved.presetId });
        }
      }
      return c.json(state);
    }

    try {
      return c.json(codexSettings());
    } catch {
      return c.json({ error: 'Cannot read Codex settings' }, 500);
    }
  });

  app.put('/:agentId/provider', async (c) => {
    const agentId = c.req.param('agentId');
    if (!PROVIDER_AGENTS.has(agentId)) {
      return c.json({ error: `Provider config is only supported for: ${[...PROVIDER_AGENTS].join(', ')}` }, 400);
    }
    let body: Record<string, unknown>;
    try {
      body = await c.req.json<Record<string, unknown>>();
    } catch {
      return c.json({ error: 'Invalid JSON body' }, 400);
    }
    if (!body || typeof body !== 'object') {
      return c.json({ error: 'Invalid JSON body' }, 400);
    }

    if (agentId === 'hermes') {
      const opts = body as unknown as ApplyHermesProviderOpts;
      try {
        applyHermesProvider(opts);
      } catch (err) {
        if (err instanceof HermesConfigError) {
          return c.json({ error: err.message }, 400);
        }
        return c.json({ error: `Failed to apply provider config: ${(err as Error).message}` }, 500);
      }
      try {
        const existing = getAgentConfig('hermes');
        setAgentConfig('hermes', {
          ...existing,
          provider: {
            presetId: opts.presetId,
            baseUrl: opts.baseUrl,
            model: opts.model,
          },
        });
      } catch (err) {
        return c.json(
          { error: `Provider applied, but failed to persist selection: ${(err as Error).message}` },
          500,
        );
      }
      // Recycle the pooled warm hermes process (if any): it was spawned with
      // the OLD config.yaml/.env, and hermes loads those at startup — keeping
      // it alive would silently answer with the previous provider/credentials.
      // The next run respawns via AcpPool.acquire. (acquire's fingerprint check
      // is the fallback for hand-edited config that bypasses this route.)
      runManager.drainAcpPool('hermes');
      return c.json({ ok: true });
    }

    try {
      saveCodexSettings(body);
      runManager.invalidateAgentCache();
    } catch (err) {
      if (err instanceof CodexConfigError) return c.json({ error: err.message }, 400);
      return c.json({ error: 'Cannot save Codex settings' }, 500);
    }
    return c.json({ ok: true });
  });

  return app;
}
