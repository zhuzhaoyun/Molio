import { spawn, type ChildProcess } from 'node:child_process';
import { randomUUID, createHash } from 'node:crypto';
import { mkdirSync, createWriteStream, readFileSync, existsSync, type WriteStream } from 'node:fs';
import path from 'node:path';
import { molioDataDir } from './data-dir.js';
import type {
  AgentEvent, AgentInfo, RuntimeAgentDef, RunInfo, RunStatus, ChatMessage,
} from '@molio/contracts';
import { getAgentDef, listAgentDefs } from './runtimes/registry.js';
import { TranscriptWatcher, claudeProjectDir } from './activity/transcript-watcher.js';
import {
  probeVersion, needsShellOnWindows,
  resolveAgentBinaryAsync, probeVersionAsync,
  resolveAgentBinaryCandidates, resolveAgentBinaryCandidatesAsync,
  pickFirstWorkingCandidate, pickFirstWorkingCandidateAsync,
  quoteForCmd, quoteArgForCmd, samePath,
  type ResolveResult, type ProbeResult, type ResolveOptions,
  type BinaryCandidate,
} from './runtimes/launch.js';
import { buildSpawnEnv, createStderrDecoder } from './runtimes/env.js';
import { codexLaunch, codexSettings } from './runtimes/codex-settings.js';
import {
  classifyStderr,
  createStderrBuffer,
  appendStderrBuffer,
  mergeStderrBuffers,
  hasBufferedStderr,
  snapshotStderrLines,
  formatStderrError,
  truncateStderrText,
  hasFatalStderr,
  isEffectiveOutput,
  isUnrecoverableAuthOrCliStderrLine,
  StderrLineBuffer,
  type StderrBuffer,
} from './runtimes/stderr.js';
import { CLAUDE_CARD_DELIVERY, CODEX_CARD_DELIVERY, createOpenUIHints } from './runtimes/openui-hint.js';
import { agentErrorHint } from './runtimes/error-hints.js';
import { checkShimArgs, FILE_PROPOSAL_HINT } from './runtimes/file-policy.js';
import {
  assertPermissionSupported,
  resolvePermission,
  permissionUnsupportedError,
} from './runtimes/permission.js';
import { getAiPermissionMode } from './config.js';
import { killAgentProcessTree } from './runtimes/kill-tree.js';
import { resolveClaudeModels } from './runtimes/claude-models.js';
import { createClaudeStreamHandler } from './streams/claude-stream.js';
import { createJsonEventStreamHandler } from './streams/json-event-stream.js';
import { AcpPool, type AcpSpawnSpec, type PoolEntry } from './streams/acp-pool.js';
import { formatAcpInitFailure } from './acp-errors.js';
import { ensureAcpExtra, HermesRepairError } from './runtimes/hermes.js';
import { resolveHermesHome } from './runtimes/hermes-config.js';
import type { StreamHandler } from '@molio/contracts';
import { createJsonlParser } from './streams/jsonl-parser.js';
import { loadConfig, getAgentConfig, buildAgentEnv, type AgentConfig } from './config.js';
import { buildTranscript, type TranscriptMessage } from './transcript.js';
import type { RunState, BufferedEvent } from '../types.js';
import { diagnosticLine } from './run-log-budget.js';
import { TurnTextCollector, type TurnComplete } from './turn-text-collector.js';
import { dbgLog } from './debug-log.js';
import { ThrottledWarn } from './throttled-warn.js';

const TERMINAL_STATUSES = new Set<RunStatus>(['succeeded', 'failed', 'canceled']);
const MAX_EVENTS = 2_000;
const RUN_TTL_MS = 30 * 60 * 1000; // 30 minutes

/**
 * Spawn-path (stdio-jsonl) idle watchdog defaults. The ACP path has its own
 * promptIdle/absolute timeouts on the transport; spawn-based agents (claude/
 * codex/gemini/qwen) previously had NONE — a child hung on a dead provider
 * request (2026-10-22 incident: qwen3.8-max silent for 20+ min mid-turn, zero
 * CPU) kept the run 'running' forever, occupying channel dispatchers.
 *
 * Phase-aware budgets:
 * - model phase (no pending tool_use): 10 min — must exceed worst-case
 *   first-token latency of slow reasoning models, and matches the web client's
 *   FALLBACK_IDLE_MS so daemon and UI surface the hang at the same time.
 * - tool phase (tool_use awaiting tool_result): 30 min — covers silent
 *   long-running tools (Bash caps at 10 min, but MCP/subagent tools don't).
 *   Subagent progress re-arms the timer anyway via transcript activity events.
 *
 * Any emitted event re-arms (resets) the countdown, so an ACTIVE run of any
 * length never false-fires. Override via MOLIO_SPAWN_IDLE_TIMEOUT_MS /
 * MOLIO_SPAWN_TOOL_IDLE_TIMEOUT_MS (tests use small values).
 */
const SPAWN_IDLE_MODEL_DEFAULT_MS = 10 * 60 * 1000;
const SPAWN_IDLE_TOOL_DEFAULT_MS = 30 * 60 * 1000;
/**
 * Grace window (ms) for multi-turn `stdinOpen` stdio CLIs that print an
 * unmistakable fatal stderr line before producing any structured turn progress
 * and then stay alive waiting on stdin. Avoids forcing users to wait the full
 * 10-minute idle watchdog budget. Override via MOLIO_SPAWN_FATAL_STDERR_STALL_MS.
 */
const SPAWN_FATAL_STDERR_STALL_DEFAULT_MS = 8_000;

/**
 * Map ACP PromptResponse.stopReason → Molio turn_end.stopReason.
 * ACP values: end_turn | max_tokens | max_turn_requests | refusal | cancelled
 */
function mapAcpStopReason(stop: string | undefined): string {
  switch (stop) {
    case 'end_turn':
    case 'max_tokens':
    case 'max_turn_requests':
    case 'refusal':
    case 'cancelled':
      return stop;
    default:
      return 'end_turn';
  }
}

/**
 * Map ACP Usage → Molio UsageInfo. Field names are unstable (ACP spec marks
 * Usage as UNSTABLE), so read defensively across snake/camel variants.
 */
function mapAcpUsage(u: any): import('@molio/contracts').UsageInfo {
  const out: import('@molio/contracts').UsageInfo = {};
  if (typeof u?.input_tokens === 'number') out.input_tokens = u.input_tokens;
  else if (typeof u?.inputTokens === 'number') out.input_tokens = u.inputTokens;
  if (typeof u?.output_tokens === 'number') out.output_tokens = u.output_tokens;
  else if (typeof u?.outputTokens === 'number') out.output_tokens = u.outputTokens;
  if (typeof u?.thought_tokens === 'number') out.thought_tokens = u.thought_tokens;
  else if (typeof u?.thoughtTokens === 'number') out.thought_tokens = u.thoughtTokens;
  if (typeof u?.cached_read_tokens === 'number') out.cached_read_tokens = u.cached_read_tokens;
  else if (typeof u?.cachedReadTokens === 'number') out.cached_read_tokens = u.cachedReadTokens;
  if (typeof u?.cached_write_tokens === 'number') out.cached_write_tokens = u.cached_write_tokens;
  else if (typeof u?.cachedWriteTokens === 'number') out.cached_write_tokens = u.cachedWriteTokens;
  return out;
}

/**
 * Parse the dsh-style `configOptions` shape returned by session/new into a
 * flat model list. Returns null when the session carries no model select
 * (hermes uses session.models instead).
 *
 * dsh's model configOption is a grouped select; each leaf option's `value`
 * is a JSON-encoded [provider, model] tuple string, e.g.
 * '["deepseek-official","deepseek-v4-pro"]'. The tuple's model slug becomes
 * the entry id (matching dshAgentDef.fallbackModels ids); `name` is the
 * display label. `value` is kept verbatim — session/set_config_option wants
 * the exact tuple string back.
 */
function parseConfigOptionsModels(session: any): {
  entries: { id: string; label: string; value: string }[];
  currentSlug?: string;
} | null {
  const configOptions: any = session?.configOptions;
  if (!Array.isArray(configOptions)) return null;
  const modelOption = configOptions.find(
    (o: any) => o && (o.category === 'model' || o.id === 'model') && o.type === 'select',
  );
  if (!modelOption || !Array.isArray(modelOption.options)) return null;

  // Flatten grouped options ({group, name, options:[…]}) and bare leaves.
  const leaves: any[] = [];
  for (const opt of modelOption.options) {
    if (Array.isArray(opt?.options)) leaves.push(...opt.options);
    else if (opt && typeof opt.value === 'string') leaves.push(opt);
  }

  const slugOf = (value: string): string | null => {
    try {
      const tuple = JSON.parse(value);
      if (Array.isArray(tuple) && typeof tuple[1] === 'string') return tuple[1];
    } catch { /* not a tuple — fall back to the display name below */ }
    return null;
  };

  const entries: { id: string; label: string; value: string }[] = [];
  for (const leaf of leaves) {
    if (typeof leaf?.value !== 'string') continue;
    const label = typeof leaf.name === 'string' && leaf.name ? leaf.name : leaf.value;
    entries.push({ id: slugOf(leaf.value) ?? label, label, value: leaf.value });
  }
  if (entries.length === 0) return null;

  const currentSlug = typeof modelOption.currentValue === 'string'
    ? (slugOf(modelOption.currentValue) ?? undefined)
    : undefined;
  return { entries, currentSlug };
}

/**
 * Build a system-hint prefix that tells the agent CLI which runtime
 * it is running as inside Molio.  Prepended to the first user message.
 */
export function buildRuntimeHint(def: RuntimeAgentDef): string {
  return `<system-hint>You are running as "${def.name}" (id: ${def.id}) inside Molio. When the user asks which AI runtime or agent is active, tell them this.</system-hint>\n\n`;
}

export interface CreateRunOptions {
  agentId: string;
  message: string;
  model?: string;
  cwd?: string;
  projectId?: string;
  conversationId?: string;
  assistantMessageId?: string;
  openUIVersion?: number;
  /** Prior conversation messages for transcript building (multi-turn). */
  history?: ChatMessage[];
  /**
   * Called when a turn completes with accumulated text and the tool events
   * that ran during this turn (assembled ToolEvents — use/result pairs).
   * Tools let the persistence layer store the assistant message's own
   * process record (messages.events_json), powering history reload of
   * work visibility (output panel / evidence jump).
   */
  onTurnComplete?: TurnComplete;
}

/** Injectable hooks for agent detection — tests override these to avoid
 * spawning real CLI processes; production defaults to the launch.ts impls. */
export interface AgentDetectDeps {
  resolve?: (def: RuntimeAgentDef, options?: ResolveOptions) => Promise<ResolveResult>;
  /**
   * 候选列表解析（可选）。提供时走「逐个探测直到成功」的回退逻辑；
   * 不提供则用 `resolve` 的单候选语义。
   */
  resolveCandidates?: (
    def: RuntimeAgentDef,
    options?: ResolveOptions,
  ) => Promise<BinaryCandidate[]>;
  probe?: (bin: string, args: string[], timeoutMs?: number) => Promise<ProbeResult>;
  now?: () => number;
}

/** Default TTL for the agent-detection cache. Override via env (0 disables). */
const DEFAULT_AGENT_CACHE_TTL_MS = 30_000;

export class RunManager {
  private runs = new Map<string, RunState>();
  private readonly stopping = new Map<string, Promise<void>>();

  async waitForStop(id: string): Promise<boolean> {
    const done = this.stopping.get(id);
    if (!done) return true;
    return new Promise(resolve => {
      const timer = setTimeout(() => resolve(false), 8000);
      void done.then(() => { clearTimeout(timer); resolve(true); });
    });
  }

  private stopProcess(run: RunState, afterExit: () => void): void {
    const child = run.child;
    if (!child?.pid || child.exitCode !== null || child.signalCode !== null) {
      afterExit();
      return;
    }
    this.stopping.set(run.id, new Promise<void>(resolve => {
      child.once('exit', () => {
        this.stopping.delete(run.id);
        afterExit();
        resolve();
      });
    }));
    killAgentProcessTree(child);
  }
  private runsLogDir: string;
  /** Optional host notification for deferred housekeeping. */
  onRunFinished?: (id: string) => void;
  /**
   * Shared warm-process pool for ACP agents (hermes/dsh): one long-running
   * process per agentId, one ACP session per run. New conversations / retries /
   * page reloads reuse the warm process instead of paying the ~14s cold start.
   * The pool owns process lifecycle (spawn/initialize, crash handling, idle
   * eviction); RunManager owns session lifecycle (session/new, prompt, cancel).
   */
  private readonly acpPool = new AcpPool();
  // Throttles the per-event "emit listeners=0" diagnostic per run — kept on the
  // dbgLog channel (stdout + debug file, NOT stderr) so it never reads as ERROR.
  private readonly noSubscriberWarn = new ThrottledWarn({ sink: (m) => dbgLog(m) });

  private readonly detectDeps: AgentDetectDeps;
  /** TTL cache for detectAgentsAsync — probing spawns CLI processes (cold
   * Claude start = 1-3s), so back-to-back GET /api/agents must not re-probe. */
  private agentCache: { at: number; agents: AgentInfo[] } | null = null;
  /** In-flight dedup — concurrent callers share one probe round. */
  private agentProbeInFlight: Promise<AgentInfo[]> | null = null;

  constructor(
    detectDeps: AgentDetectDeps = {},
    private readonly checkRuntime: (id: string) => void = assertPermissionSupported,
  ) {
    this.runsLogDir = path.join(molioDataDir(), 'runs');
    this.detectDeps = detectDeps;
  }

  /**
   * @deprecated Sync variant kept for internal/legacy callers — it blocks the
   * event loop while spawning `where`/CLI probes. Use {@link detectAgentsAsync}.
   */
  detectAgents(): AgentInfo[] {
    const config = loadConfig();
    return listAgentDefs().map((def) => {
      const agentConfig = config.agents[def.id] || {};
      const configuredEnv = agentConfig.env || {};
      const candidates = resolveAgentBinaryCandidates(def, { configuredEnv });
      const picked = pickFirstWorkingCandidate(candidates, def.versionArgs, probeVersion);
      const result: ResolveResult = picked
        ? { binary: picked.candidate.binary, source: picked.candidate.source }
        : { binary: null, source: 'not-found' };

      return this.toAgentInfo(
        def,
        result,
        { version: picked?.version ?? null, error: picked?.error },
        configuredEnv,
      );
    });
  }

  /**
   * Non-blocking agent detection with a short TTL cache. All agents are
   * resolved + version-probed **in parallel** via async spawns, so the total
   * cost is ~max(single probe) instead of sum, and the daemon event loop stays
   * responsive (other first-screen requests aren't queued behind it).
   *
   * Cache invalidation: TTL (default 30s, `MOLIO_AGENT_CACHE_TTL_MS`, 0 =
   * always re-probe) + explicit {@link invalidateAgentCache} from the install
   * and config-write routes so a freshly installed/configured agent shows up
   * immediately.
   */
  async detectAgentsAsync(): Promise<AgentInfo[]> {
    const now = (this.detectDeps.now ?? Date.now)();
    const ttl = this.agentCacheTtlMs();
    if (ttl > 0 && this.agentCache && now - this.agentCache.at < ttl) {
      return this.agentCache.agents;
    }
    if (this.agentProbeInFlight) return this.agentProbeInFlight;

    const promise = this.runAgentDetection().then(agents => {
      // A provider save can invalidate this round while other CLIs are probing.
      if (this.agentProbeInFlight === promise) {
        this.agentCache = { at: (this.detectDeps.now ?? Date.now)(), agents };
      }
      return agents;
    }).finally(() => {
      if (this.agentProbeInFlight === promise) this.agentProbeInFlight = null;
    });
    this.agentProbeInFlight = promise;
    return promise;
  }

  /** Drop the detection cache — next detectAgentsAsync re-probes. */
  invalidateAgentCache(): void {
    this.agentCache = null;
    this.agentProbeInFlight = null;
    this.verifiedBinaries.clear();
  }

  /**
   * 已探测通过、可以真正启动的二进制（agentId → 路径）。
   *
   * 探测一次要 1-3s（Claude Code 冷启动），而每条消息都要建 run——不缓存的话
   * 每发一条消息都白等一次探测。探测成功的路径记在这里，下次直接复用；
   * 文件没了（卸载/重装）就作废重探。
   */
  private verifiedBinaries = new Map<string, string>();

  /**
   * 选一个**能真的跑起来**的二进制。
   *
   * 与探测走同一套候选逻辑：探测认定的可用二进制必须也是运行时启动的那个，
   * 否则会出现「UI 显示可用、一发消息就起不来」的不一致。
   */
  private async resolveBinaryForRun(
    def: RuntimeAgentDef,
    configuredEnv: Record<string, string>,
  ): Promise<ResolveResult> {
    // 用异步版解析：`where.exe` / `which` 是子进程，同步版会卡住事件循环
    // （探测本身已经是异步的，这里没必要再同步阻塞）。
    const candidates = await resolveAgentBinaryCandidatesAsync(def, { configuredEnv });
    if (candidates.length === 0) return { binary: null, source: 'not-found' };

    // 先看已验证缓存（探测过一次就够，别每条消息都等一次冷启动）
    const verified = this.verifiedBinaries.get(def.id);
    if (verified) {
      const hit = candidates.find((c) => samePath(c.binary, verified));
      if (hit && existsSync(hit.binary)) return { binary: hit.binary, source: hit.source };
      this.verifiedBinaries.delete(def.id);
    }

    const picked = await pickFirstWorkingCandidateAsync(
      candidates, def.versionArgs, probeVersionAsync,
    );
    if (picked?.version) {
      this.verifiedBinaries.set(def.id, picked.candidate.binary);
      return { binary: picked.candidate.binary, source: picked.candidate.source };
    }
    // 全都探不通：仍返回首个候选，让 spawn 去报真实的启动错误
    // （错误信息比「未安装」有用得多）。
    const first = candidates[0]!;
    return { binary: first.binary, source: first.source };
  }

  private agentCacheTtlMs(): number {
    const raw = process.env['MOLIO_AGENT_CACHE_TTL_MS'];
    if (raw === undefined || raw.trim() === '') return DEFAULT_AGENT_CACHE_TTL_MS;
    const n = Number(raw);
    return Number.isFinite(n) && n >= 0 ? n : DEFAULT_AGENT_CACHE_TTL_MS;
  }

  private async runAgentDetection(): Promise<AgentInfo[]> {
    const resolve = this.detectDeps.resolve ?? resolveAgentBinaryAsync;
    const probe = this.detectDeps.probe ?? probeVersionAsync;
    // 默认走候选列表（逐个探测直到成功）；测试注入了 resolve 时才退回单候选
    const resolveCandidates = this.detectDeps.resolveCandidates
      ?? (this.detectDeps.resolve ? undefined : resolveAgentBinaryCandidatesAsync);
    const config = loadConfig();
    const agents = await Promise.all(
      listAgentDefs().map(async (def) => {
        const agentConfig = config.agents[def.id] || {};
        const configuredEnv = agentConfig.env || {};
        // 有候选列表接口就走「逐个探测直到成功」；否则退回旧的单候选路径
        // （测试注入的 resolve 仍是单候选语义）。
        if (resolveCandidates) {
          const candidates = await resolveCandidates(def, { configuredEnv });
          const picked = await pickFirstWorkingCandidateAsync(candidates, def.versionArgs, probe);
          const result: ResolveResult = picked
            ? { binary: picked.candidate.binary, source: picked.candidate.source }
            : { binary: null, source: 'not-found' };
          const probeResult: ProbeResult = {
            version: picked?.version ?? null,
            error: picked?.error,
          };
          return this.toAgentInfo(def, result, probeResult, configuredEnv);
        }
        const result = await resolve(def, { configuredEnv });
        let probeResult: ProbeResult = { version: null };
        if (result.binary) {
          probeResult = await probe(result.binary, def.versionArgs);
        }
        return this.toAgentInfo(def, result, probeResult, configuredEnv);
      }),
    );
    return agents;
  }

  /** Shared sync/async AgentInfo assembly — availability semantics live here:
   * a binary that exists on disk but fails its version probe is NOT usable
   * (stale/broken installs must not surface as available). */
  private toAgentInfo(
    def: RuntimeAgentDef,
    result: ResolveResult,
    probeResult: ProbeResult,
    configuredEnv: Record<string, string> = {},
  ): AgentInfo {
    let available = result.binary !== null;
    if (result.binary && !probeResult.version && probeResult.error) {
      available = false;
    }

    // claude 特有：从 ~/.claude/settings.json（CC Switch 等写入）解析真实
    // 模型视图——静态 fallbackModels 与第三方端点的实际接入对不上。
    // 合并顺序 settings.json → Molio agent env → 进程 env，与 spawn 一致。
    let models = def.fallbackModels;
    let defaultModel: AgentInfo['defaultModel'];
    if (def.id === 'codex') {
      try {
        const { models: catalog, model } = codexSettings();
        models = catalog.map(({ id, label }) => ({ id, label }));
        if (model) {
          defaultModel = models.find(m => m.id === model) ?? { id: model, label: model };
          if (!models.includes(defaultModel)) models.unshift(defaultModel);
        }
      } catch {
        // A malformed private selection must not break other runtimes.
        // The provider API and run creation still report the error.
      }
    }
    if (def.id === 'claude') {
      const mergedEnv: Record<string, string> = { ...configuredEnv };
      for (const [k, v] of Object.entries(process.env)) {
        if (typeof v === 'string') mergedEnv[k] = v;
      }
      const resolved = resolveClaudeModels({ env: mergedEnv });
      if (resolved) {
        models = resolved.models;
        defaultModel = resolved.defaultModel;
      }
    }

    return {
      id: def.id,
      name: def.name,
      available,
      binary: result.binary,
      source: result.source,
      version: probeResult.version,
      probeError: probeResult.error ?? null,
      models,
      defaultModel,
      installUrl: def.installUrl,
      installable: !!def.install,
      permissionModes: def.permissionModes ?? ['full'],
    };
  }

  listAgents(): AgentInfo[] {
    return this.detectAgents();
  }

  hasRun(runId: string): boolean {
    return this.runs.has(runId);
  }

  getRunInfo(runId: string): RunInfo | null {
    const run = this.runs.get(runId);
    if (!run) return null;
    return {
      id: run.id,
      agentId: run.agentId,
      status: this.stopping.has(run.id) ? 'running' : run.status,
      createdAt: run.createdAt,
      lastStopReason: run.lastStopReason,
      error: run.error,
      conversationId: run.conversationId,
    };
  }

  private getEffectiveStderrBuffer(run: RunState): StderrBuffer {
    const combined = mergeStderrBuffers(run.lastTurnStderr, run.pendingStderr);
    const peeked = !TERMINAL_STATUSES.has(run.status) ? run.stderrLineBuffer?.peek() : null;
    if (peeked) {
      const classified = classifyStderr(run.agentId, peeked);
      if (classified.deferredErrors.length > 0) {
        appendStderrBuffer(combined, classified.deferredErrors);
      }
    }
    if (hasBufferedStderr(combined)) {
      return combined;
    }
    return run.terminalStderr ?? createStderrBuffer();
  }

  /** Snapshot buffered non-banner stderr lines for an active, dying, or recently finished run (used by `/test` probes and diagnostics). */
  getPendingStderr(runId: string): string[] {
    const run = this.runs.get(runId);
    if (!run) return [];
    return snapshotStderrLines(this.getEffectiveStderrBuffer(run));
  }

  /** Return the first fatal stderr line captured for the run (survives head/tail eviction and clean-exit finishRun). */
  getFirstFatalStderr(runId: string): string | null {
    const run = this.runs.get(runId);
    if (!run) return null;
    return this.getEffectiveStderrBuffer(run).firstFatalLine;
  }

  getRunContext(runId: string): { agentId: string; conversationId: string | null } | null {
    const run = this.runs.get(runId);
    if (!run) return null;
    return {
      agentId: run.agentId,
      conversationId: run.conversationId,
    };
  }

  listRuns(): RunInfo[] {
    return Array.from(this.runs.values()).map((run) => ({
      id: run.id,
      agentId: run.agentId,
      status: this.stopping.has(run.id) ? 'running' : run.status,
      createdAt: run.createdAt,
      lastStopReason: run.lastStopReason,
      error: run.error,
      conversationId: run.conversationId,
    }));
  }

  /** A reusable session may be idle between two prompts for hours. */
  hasActiveTurn(): boolean {
    for (const run of this.runs.values()) {
      if (!TERMINAL_STATUSES.has(run.status) && !run.betweenTurns) return true;
    }
    return false;
  }

  /** Number of runs that have not yet reached a terminal state. */
  getActiveRunCount(): number {
    let count = 0;
    for (const run of this.runs.values()) {
      if (!TERMINAL_STATUSES.has(run.status)) count++;
    }
    return count;
  }

  onEvent(runId: string, callback: (event: AgentEvent) => void): (() => void) | null {
    const run = this.runs.get(runId);
    if (!run) return null;
    run.eventListeners.add(callback);
    dbgLog(`subscribe runId=${runId} listeners=${run.eventListeners.size}`);
    return () => {
      run.eventListeners.delete(callback);
      dbgLog(`unsubscribe runId=${runId} listeners=${run.eventListeners.size}`);
    };
  }

  /**
   * Get buffered events for SSE replay. Returns events with id > afterId.
   */
  getBufferedEvents(runId: string, afterId: number = 0): BufferedEvent[] | null {
    const run = this.runs.get(runId);
    if (!run) return null;
    return run.events.filter((e) => e.id > afterId);
  }

  /**
   * Check if a run is in a terminal state.
   */
  isTerminal(runId: string): boolean {
    const run = this.runs.get(runId);
    if (!run) return false;
    return TERMINAL_STATUSES.has(run.status);
  }

  /**
   * Get the last event id for a run (nextEventId - 1).
   */
  getLastEventId(runId: string): number {
    const run = this.runs.get(runId);
    if (!run) return 0;
    return run.nextEventId - 1;
  }

  async createRun(opts: CreateRunOptions, codexProbe?: ReturnType<typeof codexLaunch>): Promise<string> {
    const turnStartedAt = Date.now();
    const def = getAgentDef(opts.agentId);
    if (!def) throw new Error(`Unknown agent: ${opts.agentId}`);

    this.checkRuntime(def.id);
    // 权限档位在启动入口解析一次（设计稿 §2.4：所有入口都过 createRun）。
    // 不支持时抛结构化错误（agentId/requestedMode/supportedModes），
    // kbBound 为阶段 2 预留（只读档下普通会话改走询问）。
    const permission = resolvePermission(
      getAiPermissionMode(),
      def.id,
      Boolean(opts.cwd && opts.conversationId),
    );
    if ('error' in permission) throw permissionUnsupportedError(permission.error);
    const permissionMode = permission.effective;
    const agentConfig = getAgentConfig(opts.agentId);
    const configuredEnv = agentConfig.env || {};
    // 与探测一致的候选选择：探测认定的可用二进制必须也是运行时启动的那个。
    // 否则会出现「UI 显示可用，一发消息就起不来」的不一致。
    const result = await this.resolveBinaryForRun(def, configuredEnv);

    if (!result.binary) {
      throw new Error(
        `Binary not found for ${def.name}. Install it or set ${def.id.toUpperCase()}_BIN env var.`
        + (def.installUrl ? `\nInstall: ${def.installUrl}` : ''),
      );
    }

    // Resolve the provider's CLI home before selecting the permitted config
    // fields. Validate the complete launch before registering an active run.
    const codex = def.id === 'codex' ? (codexProbe ?? codexLaunch()) : null;
    const env = buildSpawnEnv(def, buildAgentEnv(opts.agentId, agentConfig));
    if (codex) {
      if (codex.managed) {
        for (const key of ['OPENAI_API_KEY', 'OPENAI_BASE_URL', 'CODEX_API_KEY', 'MOLIO_CODEX_PROVIDER_KEY']) delete env[key];
      }
      Object.assign(env, codex.env);
    }
    const args = def.buildArgs(
      opts.message,
      { model: codex && (!opts.model || opts.model === 'default') ? codex.model : opts.model },
      {
        cwd: opts.cwd,
        codexHome: env['CODEX_HOME'],
        codexProvider: codex?.managed ? (codex.nativeLogin ? 'openai' : 'molio') : undefined,
        permissionMode,
      },
    );
    if (codex) {
      args.push(...codex.args);
      if (codexProbe) {
        // 连接测试把沙箱一律压到 read-only（#478 之前的做法）：探测只要能
        // 起进程回话，不需要写权限；full 档在 Windows/WSL 会是
        // danger-full-access，这里同样收紧。
        const sandbox = args.indexOf('--sandbox');
        if (sandbox >= 0) args[sandbox + 1] = 'read-only';
        args.push('--ephemeral');
      }
    }
    // Only native Claude Code can supply partials alongside complete blocks.
    // Its process survives toggles (0 → 2), so negotiate the transport once
    // and check the current preference again when reading each response.
    const nativeClaude = def.id === 'claude' && (opts.openUIVersion === 2 || opts.openUIVersion === 0)
      && !/^openclaude(?:\.|$)/i.test(path.basename(result.binary));
    const delivery = nativeClaude ? CLAUDE_CARD_DELIVERY : def.id === 'codex' ? CODEX_CARD_DELIVERY : '';
    const nextHint = def.promptViaStdin && opts.cwd && opts.conversationId
      ? createOpenUIHints(opts.message, opts.history, delivery) : undefined;
    const controls = nextHint?.(opts.openUIVersion) ?? '';
    const answerFirst = controls && delivery ? nextHint?.isV2 : undefined;
    if (nativeClaude && answerFirst) args.push('--include-partial-messages');
    const isCmd = needsShellOnWindows(result.binary);
    if (isCmd) checkShimArgs([result.binary, ...args]);

    const runId = randomUUID();
    const now = Date.now();
    const eventsLogPath = path.join(this.runsLogDir, runId, 'events.jsonl');

    const run: RunState = {
      id: runId,
      agentId: opts.agentId,
      status: 'running',
      child: null,
      stdinOpen: false,
      pendingHostAnswers: new Set(),
      lastStopReason: null,
      eventListeners: new Set(),
      createdAt: now,
      // Phase 1 additions
      projectId: opts.projectId ?? null,
      conversationId: opts.conversationId ?? null,
      assistantMessageId: opts.assistantMessageId ?? null,
      events: [],
      nextEventId: 1,
      eventsLogPath,
      eventsLogStream: null,
      updatedAt: now,
      exitCode: null,
      error: null,
      errorCode: null,
      turnText: new TurnTextCollector(runId, opts.onTurnComplete, turnStartedAt),
      // Spawn-path idle watchdog state (no-op for ACP runs — never armed there).
      idleWatchdog: null,
      watchdogArmed: false,
      pendingToolUses: new Set<string>(),
      pendingStderr: createStderrBuffer(),
      lastTurnStderr: createStderrBuffer(),
      turnErrorEmitted: false,
      turnHasProgress: false,
      fatalStderrTimer: null,
    };
    this.runs.set(runId, run);

    const stdinMode = def.promptViaStdin || def.transport === 'acp-jsonrpc' ? 'pipe' : 'ignore';
    // On Windows with shell: true, Node.js concatenates args with spaces.
    // Wrap args containing spaces in double quotes so they remain single arguments.
    const spawnArgs = isCmd
      ? args.map((arg) => {
          if (arg.includes(' ') || arg.includes('"')) {
            return quoteArgForCmd(arg);
          }
          return arg;
        })
      : args;

    // shell: true 时 Node 拼成 `cmd.exe /d /s /c "<binary> <args>"`，
    // cmd 的 /s 剥掉最外层引号后按第一个空格断词——binary 路径必须自己加引号，
    // 否则 `C:\Program Files\nodejs\claude.cmd` 会被执行成 `C:\Program`。
    // 见 docs/windows-runtime-detection-fix.md 的 Bug 1。
    const spawnBinary = isCmd ? quoteForCmd(result.binary) : result.binary;

    if (def.transport === 'acp-jsonrpc') {
      // ── ACP path (Hermes, DeepSeek Harness) — pooled warm process ─────────
      // No per-run spawn: AcpPool keeps ONE process per agent (initialize runs
      // once); this run gets its own ACP session via initAcpPooled. New
      // conversations / retries / page reloads reuse the warm process instead
      // of paying the ~14s cold start. MOLIO_RUN_ID is deliberately NOT
      // injected — the process outlives any single run (and nothing consumes
      // the variable). ACP schema requires cwd to be absolute; resolve against
      // process.cwd() so a relative MOLIO_CWD env var doesn't silently break
      // session/new.
      const acpCwd = path.resolve(opts.cwd || agentConfig.env?.['MOLIO_CWD'] || process.cwd());
      const acp = def.acp!;
      // Test escape hatch: env overrides for ACP handshake timeouts so
      // integration tests don't wait the full 60s idle / 30min absolute
      // defaults. Fallbacks match hermes.ts (idle 60s covers session/new's
      // silent availableModels network fetch on a cold start).
      const envIdle = Number(process.env.MOLIO_ACP_IDLE_TIMEOUT_MS);
      const idleTimeout = envIdle > 0 ? envIdle : (acp.idleTimeoutMs ?? 60000);
      const envAbsolute = Number(process.env.MOLIO_ACP_ABSOLUTE_TIMEOUT_MS);
      const absoluteTimeout = envAbsolute > 0 ? envAbsolute : (acp.absoluteTimeoutMs ?? 1800000);

      // ── Just-in-time [acp] extra auto-repair (Hermes only) ───────────────
      // Before spawning, probe `hermes-acp --check`. If the venv is missing
      // the [acp] extra (agent-client-protocol), auto-install it so the user
      // doesn't have to drop into a terminal. See runtimes/hermes.ts:
      // ensureAcpExtra for the full state machine.
      // Gated on def.acp.preflightRepair: the probe assumes `--check` is a
      // valid invocation, which is hermes-specific — dsh rejects unknown flags
      // with exit 1, so running the probe against it would fail pre-spawn.
      // Skipped when a warm process is already alive: repair only matters
      // pre-spawn, and every-run re-probing was the "why does it check the
      // install integrity before EVERY answer" complaint.
      if (acp.preflightRepair && !this.acpPool.hasLiveEntry(opts.agentId)) {
        try {
          await ensureAcpExtra(result.binary, {
            onProgress: (message) => {
              this.emitEvent(run, { type: 'repairing', message });
            },
          });
        } catch (err) {
          const message = err instanceof HermesRepairError
            ? formatAcpInitFailure(err, undefined, result.binary)
            : `ACP pre-spawn repair failed: ${err instanceof Error ? err.message : String(err)}`;
          this.emitEvent(run, { type: 'error', message });
          this.finishRun(run, 'failed', 1, null);
          return runId;
        }
      }

      const spec: AcpSpawnSpec = {
        agentId: opts.agentId,
        binary: result.binary,
        args: spawnArgs,
        env,
        cwd: acpCwd,
        shell: isCmd,
        fingerprint: this.buildAcpFingerprint(opts.agentId, result.binary, agentConfig),
        idleTimeoutMs: idleTimeout,
        absoluteTimeoutMs: absoluteTimeout,
      };

      this.initAcpPooled(run, def, spec, acpCwd, opts.model)
        .then(() => {
          // After init, drive the first session/prompt with the user's message.
          // Subsequent turns go through sendMessage. Terminal guard: the user
          // may have cancelled while init was in flight — sendMessage would
          // throw, and its error would land on an already-cancelled run.
          if (opts.message && run.acp?.sessionId && !TERMINAL_STATUSES.has(run.status)) {
            this.sendMessage(runId, opts.message);
          }
        })
        .catch((err) => {
          // The run was cancelled while init was in flight (user hit stop, or
          // shutdown fired cancelAll) — it's already terminal. Don't drop an
          // "ACP init failed" banner on top of an intentional cancellation
          // (same spirit as sendMessage's .catch guard for cancelled prompts).
          if (TERMINAL_STATUSES.has(run.status)) return;
          this.finishRun(run, 'failed', 1, null);
          // The pool decorates acquire/session-new failures with the entry's
          // last stderr line (the entry — and its stderr buffer — dies with
          // the failure, so snapshot it on the error).
          const lastStderr = (err as { acpLastStderrLine?: string }).acpLastStderrLine
            ?? run.lastStderrLine;
          this.emitEvent(run, { type: 'error', message: formatAcpInitFailure(err, lastStderr, run.binaryPath ?? spec.binary) });
        });

      return runId;
    }

    // ── stdio-jsonl path (Claude/Codex/Gemini/Qwen) — existing behavior ──
    // 1 run = 1 process, so the run id travels with the spawn env.
    env['MOLIO_RUN_ID'] = runId;

    const child: ChildProcess = spawn(spawnBinary, spawnArgs, {
      env,
      stdio: [stdinMode, 'pipe', 'pipe'],
      cwd: opts.cwd || agentConfig.env?.['MOLIO_CWD'] || process.cwd(),
      // On Windows, .cmd/.bat shims and extensionless POSIX shims must be spawned
      // with shell: true — see launch.ts:needsShellOnWindows. Without it,
      // CreateProcess fails with EINVAL/ENOENT (D8 root cause).
      shell: isCmd,
      // Let Node preserve argument boundaries for native executables on Windows.
    });
    run.child = child;
    run.binaryPath = result.binary;

    child.stdin?.on('error', (err: NodeJS.ErrnoException) => {
      if (err.code === 'EPIPE' || err.code === 'EOF') return;
      this.emitEvent(run, { type: 'error', message: `stdin error: ${err.message}` });
    });

    child.stdout?.setEncoding('utf8');
    let stderrDecoder = createStderrDecoder();
    let utf8FallbackDecoder = stderrDecoder ? null : new TextDecoder('utf-8');
    const stderrLineBuffer = new StderrLineBuffer(def.id);
    run.stderrLineBuffer = stderrLineBuffer;
    run.resetStderrStream = () => {
      stderrLineBuffer.reset();
      stderrDecoder = createStderrDecoder();
      utf8FallbackDecoder = stderrDecoder ? null : new TextDecoder('utf-8');
    };

    const handleStderrLines = (lines: readonly string[]): void => {
      if (lines.length === 0) return;
      const classified = classifyStderr(def.id, lines.join('\n'));
      for (const event of classified.rawEvents) {
        this.emitEvent(run, event);
      }
      for (const message of classified.immediateErrors) {
        this.emitEvent(run, { type: 'error', message });
      }
      if (classified.deferredErrors.length > 0) {
        const pending = (run.pendingStderr ??= createStderrBuffer());
        appendStderrBuffer(pending, classified.deferredErrors);
        checkStall(classified.deferredErrors);
      }
    };

    const checkStall = (lines: readonly string[]): void => {
      if (
        def.multiTurn && run.stdinOpen && !run.turnHasProgress &&
        !run.turnErrorEmitted && hasFatalStderr(lines)
      ) {
        this.armFatalStderrTimer(run, lines.some(isUnrecoverableAuthOrCliStderrLine));
      }
    };

    // Runtime identity hint — prepended to the first message so the agent
    // CLI knows which runtime it is running as inside Molio.
    // FILE_PROPOSAL_HINT 只在「只读 + 挂库会话」注入（设计稿 §5.3）。
    if (def.promptViaStdin && child.stdin) {
      const runtimeHint = buildRuntimeHint(def)
        + controls
        + (permissionMode === 'readonly' && opts.cwd && opts.conversationId ? FILE_PROPOSAL_HINT : '');
      const prompt = this.composePrompt(runtimeHint + opts.message, opts.history, opts.agentId);
      if (def.promptInputFormat === 'stream-json') {
        // Pattern A: Stream-JSON agent — interactive stdin, stays open for multi-turn
        run.nextOpenUIHint = nextHint;
        const msg = JSON.stringify({
          type: 'user',
          message: { role: 'user', content: prompt },
        });
        child.stdin.write(msg + '\n', 'utf8');
        run.stdinOpen = true;
      } else {
        // Pattern B: Non-stream-json agent — build transcript + new message, close stdin
        child.stdin.end(prompt);
        run.stdinOpen = false;
      }
    }

    const parser = this.selectParser(def, (ev) => {
      // Terminal guard: once the run is canceled/finished, ignore any late
      // events parsed from buffered stdout of the dying child. This prevents
      // a late turn_end from triggering emitEvent → turnText.flush() →
      // onTurnComplete (which would append an orphan assistant reply after
      // the conversation has been truncated + a new run started).
      if (this.stopping.has(run.id) || TERMINAL_STATUSES.has(run.status)) return;

      this.emitEvent(run, ev);

      if (run.stdinOpen && ev.type === 'tool_use' && ev.name === 'AskUserQuestion') {
        run.pendingHostAnswers.add(ev.id);
        // Waiting for a human answer is unbounded (hours overnight) — the idle
        // watchdog must not kill the run for it. Re-armed in submitToolResult.
        this.disarmIdleWatchdog(run);
      }

      if (ev.type === 'turn_end') {
        run.lastStopReason = ev.stopReason;
        this.maybeCloseStdin(run);
        // Turn complete: stale tool bookkeeping cleared; multiTurn agents now
        // wait for the NEXT user message (weixin queue / desktop follow-up) —
        // that wait is user-driven and unbounded, so disarm until sendMessage
        // starts a new turn. Single-turn agents keep the watchdog armed: their
        // child should exit promptly after the result, and a hung exit is
        // exactly what the watchdog must catch.
        if (ev.stopReason !== 'tool_use') {
          run.pendingToolUses?.clear();
          if (def.multiTurn) {
            // An empty result may arrive before or after a fatal diagnostic.
            // Only actual output or a structured error settles that timer.
            if (run.turnHasProgress || run.turnErrorEmitted) this.clearFatalStderrTimer(run);
            run.retryGraceUntilMs = undefined;
            // Archive current turn's deferred stderr ONLY when non-empty,
            // merging into lastTurnStderr so a duplicate turn_end (e.g. Qwen
            // assistant.stop_reason followed by result) never clobbers the
            // first archive with an empty buffer.
            if (!run.error && hasBufferedStderr(run.pendingStderr)) {
              run.lastTurnStderr = mergeStderrBuffers(run.lastTurnStderr, run.pendingStderr);
              run.pendingStderr = createStderrBuffer();
            }
            this.disarmIdleWatchdog(run);
          }
        }
      }

      if (ev.type === 'usage') {
        this.maybeCloseStdin(run);
      }

      // The stream init event carries the Claude Code session id → start the
      // transcript watcher so background subagent/workflow activity surfaces
      // in the UI while the parent stream is silent. claude runtime only.
      if (ev.type === 'status' && ev.sessionId && def.id === 'claude' && !run.activityWatcher) {
        // Same cwd resolution as spawn() above — the transcript project dir is
        // derived from the directory Claude Code was launched in.
        const watchCwd = path.resolve(opts.cwd || agentConfig.env?.['MOLIO_CWD'] || process.cwd());
        const watcher = new TranscriptWatcher(
          claudeProjectDir(watchCwd),
          `${ev.sessionId}.jsonl`,
          (activity) => this.emitEvent(run, { type: 'activity', activity }),
        );
        run.activityWatcher = watcher;
        watcher.start();
      }
    }, answerFirst);

    child.stdout?.on('data', (chunk: string) => {
      parser.feed(chunk);
    });

    child.stderr?.on('data', (chunk: Buffer) => {
      if (this.stopping.has(run.id) || TERMINAL_STATUSES.has(run.status)) return;
      const text = stderrDecoder
        ? stderrDecoder(chunk)
        : utf8FallbackDecoder!.decode(chunk, { stream: true });
      handleStderrLines(stderrLineBuffer.push(text));
      // A prompt can block on stdin without printing a newline. Inspect the
      // partial line for a timer only. Never emit or consume it prematurely.
      const partial = def.multiTurn && stderrLineBuffer.peek();
      if (partial) checkStall(classifyStderr(def.id, partial).deferredErrors);
    });

    child.on('error', (err) => {
      if (this.stopping.has(run.id)) return;
      this.emitEvent(run, { type: 'error', message: `Spawn error: ${err.message}` });
      this.finishRun(run, 'failed', 1, null);
    });

    child.on('close', (code, signal) => {
      parser.flush();
      if (!this.stopping.has(run.id) && !TERMINAL_STATUSES.has(run.status)) {
        const trailingDecoded = utf8FallbackDecoder ? utf8FallbackDecoder.decode() : '';
        if (trailingDecoded) {
          handleStderrLines(stderrLineBuffer.push(trailingDecoded));
        }
        handleStderrLines(stderrLineBuffer.flush());
      }
      // Some CLIs exit 0 after reporting a startup/auth error. A normal
      // answer still wins over incidental diagnostics from optional tools.
      const emptyFailure = !run.turnHasProgress && (
        run.turnErrorEmitted || hasFatalStderr(run.pendingStderr) || hasFatalStderr(run.lastTurnStderr)
      );
      this.finishRun(run, code === 0 && !signal && !emptyFailure ? 'succeeded' : 'failed', code, signal);
    });

    // Arm the idle watchdog for the first turn (the prompt was just written to
    // stdin / passed as argv). Every emitted event re-arms it; see the constants
    // at the top of this file for phase budgets and the 2026-10-22 rationale.
    this.armIdleWatchdog(run);

    return runId;
  }

  /**
   * ACP initialization on the POOLED process — acquires (or spawns +
   * initializes) the agent's warm process from AcpPool, then creates this
   * run's own ACP session on it. Fire-and-forget from createRun so runId is
   * returned immediately; failures are decorated + rethrown for createRun's
   * catch to format. On success, sets run.acp (transport + sessionId +
   * poolEntryId), attaches the session sink, and pushes models to the frontend.
   *
   * `model` is the user-selected model id (undefined/'default' = agent's own
   * default). dsh applies it post-session/new via session/set_config_option;
   * hermes has no model-set RPC and ignores it.
   */
  private async initAcpPooled(
    run: RunState,
    def: RuntimeAgentDef,
    spec: AcpSpawnSpec,
    cwd: string,
    model?: string | null,
  ): Promise<void> {
    // acquire: reuse a live warm process (the fast path — no spawn, no
    // initialize, no ~14s cold start), or create a fresh one. Concurrent
    // acquires for the same agent share one spawn/initialize (pool dedups via
    // the entry's ready promise).
    let entry: PoolEntry;
    try {
      entry = await this.acpPool.acquire(spec);
    } catch (err) {
      // The pool decorates acquire failures with the dying entry's last stderr
      // line; snapshot it on the run as a fallback for createRun's error format.
      const decorated = (err as { acpLastStderrLine?: string }).acpLastStderrLine;
      if (decorated && !run.lastStderrLine) run.lastStderrLine = decorated;
      throw err;
    }

    const transport = entry.transport;
    // Assign run.acp early (sessionId filled in after session/new) so a
    // cancelRun landing mid-handshake can find the transport + pool entry.
    run.acp = { transport, sessionId: '', poolEntryId: entry.id };
    // Point run.child/binaryPath at the pooled process: canAcceptMessage's
    // stdin check and the `[binary: …]` error suffix read these. The pool owns
    // the child's lifecycle — RunManager must NEVER kill it directly (other
    // runs' sessions may be riding the same process).
    run.child = entry.child;
    run.binaryPath = spec.binary;

    // session/new — transport-level request (sent WITHOUT options.sessionId):
    // a process that can't create sessions is useless to every run, so a
    // timeout here goes through the pool's killChild hook and finalizes the
    // entry. Cheap on a warm process; per-run workspace isolation lives in the
    // cwd param (the process's OS-level cwd is just wherever the first
    // acquirer happened to be). ACP schema requires an absolute path.
    let session: any;
    try {
      session = await transport.request(
        'session/new',
        { mcpServers: [], cwd },
        { idleTimeoutMs: spec.idleTimeoutMs, absoluteTimeoutMs: spec.absoluteTimeoutMs },
      );
    } catch (err) {
      // Snapshot the entry-level stderr line for diagnostics — the entry may
      // already be finalized (and gone from the pool) by the time createRun's
      // catch formats the error message.
      if (entry.lastStderrLine) {
        run.lastStderrLine ??= entry.lastStderrLine;
        (err as Error & { acpLastStderrLine?: string }).acpLastStderrLine ??= entry.lastStderrLine;
      }
      // A JSON-RPC error leaves the entry alive with zero sessions — arm idle
      // eviction so the warm process doesn't linger until shutdown. (A timeout
      // already finalized the entry; arming is then a no-op.)
      this.acpPool.armIdleIfSessionless(entry.id);
      throw err;
    }
    const sessionId: string = session?.sessionId;
    if (!sessionId) {
      this.acpPool.armIdleIfSessionless(entry.id);
      throw new Error('session/new returned no sessionId');
    }
    run.acp.sessionId = sessionId;

    // The user may have hit stop (or shutdown fired cancelAll) while
    // session/new was in flight — the run is already terminal. Don't attach:
    // cancel the orphaned session best-effort and bail before registering a
    // sink that would keep the entry's session map non-empty forever.
    if (TERMINAL_STATUSES.has(run.status)) {
      // NOTIFICATION, not request (ACP spec): hermes registers session/cancel
      // only as a notification route — the request form makes its router raise
      // Method not found and dump a "Background task failed" traceback on
      // stderr (2026-10-10 red-conversation incident).
      transport.notify('session/cancel', { sessionId });
      this.acpPool.armIdleIfSessionless(entry.id);
      return;
    }

    // Attach BEFORE any session/update for this session can arrive: routes
    // notifications to the run's event stream (the transport demuxes by
    // sessionId), replays buffered cold-start diagnostics into this run, and
    // registers the process-death callback that terminates the run.
    this.acpPool.attachSession(entry, sessionId, {
      sink: (ev) => {
        // Terminal guard: ignore late events after cancel/finish (detach
        // mostly prevents them, but finalizeEntry's broadcast can race a
        // concurrent finishRun).
        if (TERMINAL_STATUSES.has(run.status)) return;
        this.emitEvent(run, ev);
      },
      onProcessExit: (info) => {
        // The shared process died (crash / drain / transport-level timeout /
        // idle eviction). Pick this run's terminal status exactly like the old
        // per-run close handler did: cancelled session → canceled; a prompt in
        // flight or non-zero exit → failed; clean exit → succeeded.
        const status = info.wasCancelled
          ? 'canceled'
          : info.hadPendingPrompt || info.code !== 0
            ? 'failed'
            : 'succeeded';
        if (status === 'failed' && !run.error) {
          run.error = info.exitError.message;
        }
        this.finishRun(run, status, info.code, null);
      },
    });

    // Capture available models for the frontend. Two session/new shapes exist:
    //  - hermes: session.models.availableModels [{modelId, name}] + currentModelId
    //  - dsh: session.configOptions — a grouped select whose option `value` is
    //    a JSON-encoded [provider, model] tuple; switching goes through
    //    session/set_config_option (no session/set_model support).
    const models: any = session?.models?.availableModels;
    if (Array.isArray(models)) {
      run.acpModels = models.map((m: any) => ({
        modelId: String(m.modelId),
        name: String(m.name ?? m.modelId),
      }));
      this.emitEvent(run, {
        type: 'models',
        models: run.acpModels.map((m) => ({ id: m.modelId, label: m.name })),
        currentModelId: typeof session?.models?.currentModelId === 'string'
          ? session.models.currentModelId
          : undefined,
      });
    } else {
      const dshModels = parseConfigOptionsModels(session);
      if (dshModels) {
        let currentModelId = dshModels.currentSlug;
        if (model && model !== 'default') {
          const match = dshModels.entries.find((m) => m.id === model || m.label === model);
          if (!match) {
            // User-preference rule: never silently fall back to another model.
            // Surface the mismatch and fail the run so the user can pick a
            // valid model.
            throw new Error(
              `Model "${model}" is not available in ${def.name}. Available: `
              + dshModels.entries.map((m) => m.id).join(', '),
            );
          }
          // Session-scoped (sessionId in options): a set_config_option timeout
          // must not kill the shared process other conversations are riding.
          await transport.request(
            'session/set_config_option',
            { sessionId, configId: 'model', value: match.value },
            { idleTimeoutMs: spec.idleTimeoutMs, absoluteTimeoutMs: spec.absoluteTimeoutMs, sessionId },
          );
          currentModelId = match.id;
        }
        run.acpModels = dshModels.entries.map((m) => ({ modelId: m.id, name: m.label }));
        this.emitEvent(run, {
          type: 'models',
          models: dshModels.entries.map((m) => ({ id: m.id, label: m.label })),
          currentModelId,
        });
      }
    }

    // Session is live — stdin stays open for multi-turn follow-ups via
    // sendMessage. Without this, canAcceptMessage would always return false
    // for ACP runs (it checks stdinOpen), blocking WeixinService's session
    // reuse path even on healthy long-running hermes processes.
    run.stdinOpen = true;
    this.emitEvent(run, { type: 'status', label: 'running' });
  }

  /**
   * Config fingerprint for a pooled ACP process. acquire() compares it against
   * the live entry's fingerprint — a mismatch (provider config changed, binary
   * moved, env edited) drains the old process and respawns, so stale
   * credentials never survive into the next message. Also covers hand-edits to
   * hermes' config.yaml/.env, which don't go through Molio's PUT /provider
   * route and therefore can't trigger its explicit drain hook.
   */
  private buildAcpFingerprint(
    agentId: string,
    binary: string,
    agentConfig: AgentConfig,
  ): string {
    const hash = createHash('sha256');
    hash.update(binary);
    hash.update('\0');
    hash.update(agentConfig.binaryPath ?? '');
    hash.update('\0');
    // Stable env subset: keys sorted so property order can't churn the
    // fingerprint. Per-run volatile env (MOLIO_RUN_ID etc.) is no longer
    // injected into ACP spawns, so everything here is config, not noise.
    const envEntries = Object.entries(agentConfig.env ?? {})
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    hash.update(JSON.stringify(envEntries));
    if (agentId === 'hermes') {
      // Hash hermes' native config files: PUT /provider writes them, and users
      // may hand-edit them — either way a live process started with the old
      // contents must be recycled.
      try {
        const home = resolveHermesHome();
        for (const file of ['config.yaml', '.env']) {
          hash.update('\0');
          try {
            hash.update(readFileSync(path.join(home, file)));
          } catch {
            hash.update('missing');
          }
        }
      } catch {
        hash.update('\0no-home');
      }
    }
    return hash.digest('hex');
  }

  /**
   * Drain an agent's pooled ACP process — called by PUT /:agentId/provider
   * after writing new provider config, so the next message spawns a fresh
   * process with the new credentials instead of riding the warm one.
   * (acquire()'s fingerprint check is the fallback for config changes that
   * don't go through the route.)
   */
  drainAcpPool(agentId: string): void {
    this.acpPool.drain(agentId, 'provider-config-changed');
  }

  /** Test seam: the ACP process pool (integration tests assert reuse/drain). */
  __getAcpPool(): AcpPool {
    return this.acpPool;
  }

  /**
   * Flush any accumulated assistant text for the given run.
   * Call this BEFORE inserting a new user message to ensure correct
   * position ordering in the database (assistant reply < next user message).
   */
  flushPendingReply(runId: string): void {
    const run = this.runs.get(runId);
    if (!run) return;
    run.turnText.flush();
  }

  /**
   * Whether a run is still alive and can accept a follow-up message via
   * sendMessage() — i.e. it is a multi-turn agent whose stdin is still open
   * and writable, and the run has not reached a terminal status.
   *
   * Non-throwing precheck so callers (e.g. WeixinService) can decide between
   * reusing an existing multi-turn session and spawning a fresh run without
   * catching sendMessage()'s thrown error.
   */
  canAcceptMessage(runId: string): boolean {
    const run = this.runs.get(runId);
    if (!run) return false;
    if (TERMINAL_STATUSES.has(run.status)) return false;
    const def = getAgentDef(run.agentId);
    if (!def?.multiTurn) return false;
    // ACP runs additionally require a live session on a LIVE pooled process —
    // the shared process may have crashed, been drained (provider config
    // change), or been idle-evicted since this run's last turn, and its stdin
    // can look writable while the internal session is dead. Without this
    // check, sendMessage would fire session/prompt at a stale sessionId and
    // the user wouldn't learn it's broken until the idle timeout 5min later.
    if (def.transport === 'acp-jsonrpc') {
      if (!run.acp?.sessionId) return false;
      if (!this.acpPool.isEntryAlive(run.acp.poolEntryId)) return false;
    }
    return run.stdinOpen && !!run.child?.stdin?.writable;
  }

  /**
   * Send a follow-up user message to an active run (multi-turn).
   * Writes to the existing stdin stream for stream-json agents.
   *
   * NOTE: Caller should invoke flushPendingReply() before inserting
   * the user message into the DB to maintain correct ordering.
   */
  sendMessage(runId: string, message: string, openUIVersion?: number): void {
    const run = this.runs.get(runId);
    if (!run) throw new Error(`Run not found: ${runId}`);
    const def = getAgentDef(run.agentId);

    if (def?.transport === 'acp-jsonrpc') {
      if (TERMINAL_STATUSES.has(run.status)) {
        throw new Error('Run is already in a terminal state — start a new run instead');
      }
      if (!run.acp) throw new Error('ACP session not initialized');
      const { transport, sessionId, poolEntryId } = run.acp;
      // initAcpPooled sets sessionId='' before session/new resolves; if
      // session/new failed, run.acp exists but sessionId is empty. Guard
      // against sending a malformed session/prompt with an empty sessionId.
      if (!sessionId) throw new Error('ACP session not initialized — sessionId is empty');
      run.turnText.beginTurn();
      run.betweenTurns = false;
      run.error = null;
      run.errorCode = null;
      run.turnErrorEmitted = false;
      run.turnHasProgress = false;
      const acp = def.acp!;
      // Prompt phase uses a longer idle timeout than handshake — hermes goes
      // silent while waiting for the LLM to respond (compiling system prompt,
      // loading tool defs, first-token latency). Fallbacks match hermes.ts
      // defaults (promptIdle 5min / absolute 30min) — the previous `|| 60000`
      // fallback was a stale 1min value that tripped on any real workflow.
      // `> 0` check preserves an explicit 0 from env (not that anyone would
      // want 0, but `||` would coerce it to the fallback and hide intent).
      const envPromptIdle = Number(process.env.MOLIO_ACP_PROMPT_IDLE_TIMEOUT_MS);
      const promptIdle = envPromptIdle > 0
        ? envPromptIdle
        : (acp.promptIdleTimeoutMs ?? 300000);
      const envAbsolute = Number(process.env.MOLIO_ACP_ABSOLUTE_TIMEOUT_MS);
      const absoluteTimeout = envAbsolute > 0
        ? envAbsolute
        : (acp.absoluteTimeoutMs ?? 1800000);
      // Fire-and-forget: events flow in via session/update notifications during the await;
      // turn_end is emitted when the prompt response arrives.
      // Session-scoped (sessionId in options): a hung prompt times out THIS
      // run only — the shared process survives for the other conversations.
      transport.request(
        'session/prompt',
        { sessionId, prompt: [{ type: 'text', text: message }] },
        { idleTimeoutMs: promptIdle, absoluteTimeoutMs: absoluteTimeout, sessionId },
      )
        .then((resp: any) => {
          // The run may have been cancelled (or the process drained → run
          // failed via onProcessExit) while the prompt was in flight — don't
          // emit a late turn_end that would resurrect the UI's streaming state
          // or trigger onTurnComplete on a terminal run.
          if (TERMINAL_STATUSES.has(run.status)) return;
          this.emitEvent(run, {
            type: 'turn_end',
            stopReason: mapAcpStopReason(resp?.stopReason),
          });
          if (resp?.usage) {
            this.emitEvent(run, { type: 'usage', usage: mapAcpUsage(resp.usage) });
          }
          transport.unmarkCancelled(sessionId);
        })
        .catch((err: Error) => {
          // If the session was cancelled, the cancel flow already handles termination — don't spam errors.
          if (transport.isCancelled(sessionId)) return;
          // cancelRun sets run.status='canceled' synchronously, then the pool's
          // finalizeEntry rejectAll rejects this prompt. By the time .catch
          // runs, rejectAll has already cleared cancelledSessionIds (so
          // isCancelled above returns false even for a cancelled session).
          // Guard on terminal status to suppress the spurious "prompt failed:
          // hermes-acp process exited" error event for runs the user already
          // cancelled or that onProcessExit already terminated.
          if (TERMINAL_STATUSES.has(run.status)) return;
          // Append the last stderr line hermes printed before going silent —
          // when idle/absolute timeout fires, the error alone gives reporters
          // no clue what hermes was doing. The last stderr line is usually
          // "connecting to provider X" or similar, which is the actual cause.
          // Pool-level now: stderr belongs to the shared process, so read it
          // from the entry (run.lastStderrLine is only set on init failures).
          // Also include the binary path so users can spot "wrong install" cases.
          const stderrLine = this.acpPool.getLastStderrLine(poolEntryId) ?? run.lastStderrLine;
          const lastStderr = stderrLine ? ` (last stderr: "${stderrLine}")` : '';
          const binarySuffix = run.binaryPath ? ` [binary: ${run.binaryPath}]` : '';
          // Agents report config problems in their own vocabulary (e.g. dsh's
          // "store DEEPSEEK_API_KEY through the credentials service" — a
          // concept Molio's UI doesn't have). Append a Molio-actionable hint
          // when the message matches a known pattern; original text stays for
          // diagnostics.
          const hint = agentErrorHint(run.agentId, err.message);
          const hintSuffix = hint ? ` | Molio 提示：${hint}` : '';
          this.emitEvent(run, { type: 'error', message: `prompt failed: ${err.message}${lastStderr}${binarySuffix}${hintSuffix}` });
          // Without finishRun here, the run stays in 'running' until the 30-min
          // TTL cleanup fires — the UI shows a spinner forever after a prompt failure.
          this.finishRun(run, 'failed', 1, null);
        });
      return;
    }

    if (!run.child?.stdin?.writable || !run.stdinOpen) {
      throw new Error('Run not active or stdin closed — start a new run instead');
    }

    const msg = JSON.stringify({
      type: 'user',
      message: { role: 'user', content: (run.nextOpenUIHint?.(openUIVersion) ?? '') + message },
    });
    this.clearFatalStderrTimer(run);
    run.retryGraceUntilMs = undefined;
    run.resetStderrStream?.();
    run.error = null;
    run.errorCode = null;
    run.turnErrorEmitted = false;
    run.turnHasProgress = false;
    run.pendingStderr = createStderrBuffer();
    run.lastTurnStderr = createStderrBuffer();
    run.turnText.beginTurn();
    run.child.stdin.write(msg + '\n', 'utf8');
    run.betweenTurns = false;
    // A new turn starts — re-arm the idle watchdog (disarmed at the previous
    // turn_end for multiTurn agents).
    this.armIdleWatchdog(run);
  }

  submitToolResult(runId: string, toolUseId: string, content: string): void {
    const run = this.runs.get(runId);
    if (!run) throw new Error(`Run not found: ${runId}`);
    const def = getAgentDef(run.agentId);

    if (def?.transport === 'acp-jsonrpc') {
      throw new Error('ACP transport does not support host tool results — Hermes executes tools internally');
    }

    if (!run.child?.stdin?.writable || !run.stdinOpen) {
      throw new Error('Run not active or stdin closed');
    }

    const msg = JSON.stringify({
      type: 'user',
      message: {
        role: 'user',
        content: [{
          type: 'tool_result',
          tool_use_id: toolUseId,
          content,
          is_error: false,
        }],
      },
    });
    run.child.stdin.write(msg + '\n', 'utf8');
    run.pendingHostAnswers.delete(toolUseId);
    this.maybeCloseStdin(run);
    // The model resumes once every pending host answer is in — re-arm the idle
    // watchdog (disarmed while AskUserQuestion waited on the human).
    if (run.pendingHostAnswers.size === 0) {
      this.armIdleWatchdog(run);
    }
  }

  /**
   * Cancel a run and kill its child process.
   *
   * `reason` is a short caller tag (`api:delete-run`, `shutdown:graceful`, …)
   * that is logged — a cancel is destructive and previously left no trace at
   * all, so a run that died mid-reply could not be attributed to a caller
   * after the fact (2026-09-28 investigation: two unexplained cancellations,
   * no way to tell whether a user hit 停止 or something cancelled on its own).
   * Add a reason whenever you add a caller.
   */
  cancelRun(runId: string, reason = 'unspecified'): void {
    const run = this.runs.get(runId);
    if (!run) {
      console.log(`[runs] cancel ignored run=${runId} reason=${reason} (unknown run)`);
      return;
    }
    const def = getAgentDef(run.agentId);

    // Synchronously mark the run terminal so that:
    //  (a) isTerminal(runId) returns true immediately — lets callers (e.g.
    //      rewind-resend) safely truncate + start a new run without a late
    //      onTurnComplete from the dying run appending an orphan reply.
    //  (b) the parser callback's terminal guard short-circuits any late
    //      stream events (including turn_end → onTurnComplete) from buffered
    //      stdout of the killed child.
    // We do this BEFORE flushing so the defense-in-depth gate in
    // run-starter.ts:onTurnComplete (which checks isTerminal) blocks the
    // append. Local onTurnComplete callbacks that don't check isTerminal
    // (e.g. the shutdown-flush path) still receive the buffered text.
    // Stop the idle watchdog & fatal-stderr stall timer first — a cancel must
    // not race a watchdog fire (both would try to terminate the run; cancel wins).
    this.disarmIdleWatchdog(run);
    this.clearFatalStderrTimer(run);

    const wasTerminal = TERMINAL_STATUSES.has(run.status);
    console.log(
      `[runs] cancel run=${runId} reason=${reason} agent=${run.agentId}`
        + ` status=${run.status}${wasTerminal ? ' (already terminal — no-op)' : ''}`,
    );
    if (this.stopping.has(runId)) return;
    if (!wasTerminal) {
      run.status = 'canceled';
      run.stdinOpen = false;
      run.updatedAt = Date.now();
    }

    // Flush any accumulated text before killing the process.
    run.turnText.flush();

    if (def?.transport === 'acp-jsonrpc' && run.acp) {
      const { transport, sessionId, poolEntryId } = run.acp;
      transport.markCancelled(sessionId);
      // NOTIFICATION, not request (ACP spec): hermes registers session/cancel
      // only as a notification route — the request form made its router raise
      // Method not found and dump a "Background task failed" traceback on
      // stderr, which the pool then replayed into the NEXT run's event stream
      // (2026-10-10 red-conversation incident). No ack to wait for; the
      // detach below is what actually frees this run.
      if (sessionId) {
        transport.notify('session/cancel', { sessionId });
      }
      // Detach NOW (before any late session/update races in): stops routing
      // events to this run and — when it was the entry's last session — arms
      // the pool's idle-eviction timer. The process itself SURVIVES: that's
      // the point of the pool (next conversation/retry/reload reuses it
      // instead of paying the cold start).
      this.acpPool.detachSession(poolEntryId, sessionId);
      // Mirror the non-ACP tail: emit the canceled status so SSE listeners
      // close cleanly, and close the JSONL log. finishRun can't do this — it
      // early-returns on the 'canceled' status set synchronously above.
      if (!wasTerminal) {
        this.emitEvent(run, { type: 'status', label: 'canceled' });
        this.onRunFinished?.(run.id);
        try { run.eventsLogStream?.end(); } catch { /* ignore */ }
        run.eventsLogStream = null;
      }
      return;
    }

    if (wasTerminal) return;
    run.activityWatcher?.stop();
    run.activityWatcher = undefined;
    // The internal terminal flag rejects late replies immediately. Clients
    // only see the terminal event after the child has actually exited.
    this.stopProcess(run, () => {
      this.emitEvent(run, { type: 'status', label: 'canceled' });
      this.onRunFinished?.(run.id);
      try { run.eventsLogStream?.end(); } catch { /* ignore */ }
      run.eventsLogStream = null;
      setTimeout(() => {
        this.runs.delete(run.id);
        this.noSubscriberWarn.delete(run.id);
      }, RUN_TTL_MS).unref();
    });
  }

  cancelAll(reason = 'unspecified'): void {
    for (const [id] of this.runs) {
      this.cancelRun(id, reason);
    }
    // Drain pooled ACP processes: cancelAll runs on daemon shutdown (SIGINT,
    // graceful close, desktop shutdown request) and in test cleanup — warm
    // hermes/dsh processes must not outlive their owner. cancelRun alone only
    // detaches sessions and deliberately keeps the shared process alive.
    this.acpPool.drainAll(`cancelAll:${reason}`);
  }

  /**
   * Emit an event: buffer it, write to JSONL log, and fan out to listeners.
   */
  private emitEvent(run: RunState, event: AgentEvent): void {
    // Track error details & per-turn progress
    if (event.type === 'error') {
      run.error = event.message;
      run.turnErrorEmitted = true;
      this.clearFatalStderrTimer(run);
    } else if (isEffectiveOutput(event)) {
      run.turnHasProgress = true;
      this.clearFatalStderrTimer(run);
    } else if (event.type === 'status' && event.label === 'retrying') {
      const retryStatus = event.retry?.errorStatus;
      const isNonRecoverableAuth = retryStatus === 401 || retryStatus === 403;
      if (!isNonRecoverableAuth) {
        const declaredDelay =
          typeof event.retry?.delayMs === 'number' &&
          Number.isFinite(event.retry.delayMs) &&
          event.retry.delayMs > 0
            ? event.retry.delayMs
            : this.fatalStderrStallTimeoutMs();
        const graceUntil = Date.now() + declaredDelay + 5_000;
        run.retryGraceUntilMs = Math.max(run.retryGraceUntilMs ?? 0, graceUntil);
        // Leave an existing timer armed. At expiry it honors the grace
        // period for transient errors, but never postpones an auth failure.
      }
    }

    // Idle-watchdog bookkeeping (spawn path only; the Set exists on every run
    // but is only consumed by armIdleWatchdog, which ACP runs never call):
    // pending tool_use ids select the phase budget, and non-`raw` structured
    // progress events prove the run is alive and reset the countdown. `raw`
    // stderr/unstructured lines deliberately do NOT reset the watchdog so a
    // looping/spammy stderr stream cannot keep a hung run alive indefinitely.
    if (event.type === 'tool_use') {
      run.pendingToolUses?.add(event.id);
    } else if (event.type === 'tool_result') {
      run.pendingToolUses?.delete(event.toolUseId);
    }
    if (run.watchdogArmed && event.type !== 'raw') {
      this.armIdleWatchdog(run);
    }

    // Accumulate text for turn-complete persistence
    if (event.type === 'text_delta') {
      run.turnText.append(event.delta);
    }

    // Accumulate tool events for turn-complete persistence (use/result pairs →
    // assembled ToolEvents; see TurnTextCollector.addToolUse/addToolResult).
    if (event.type === 'tool_use') {
      run.turnText.addToolUse(event);
    }
    if (event.type === 'tool_result') {
      run.turnText.addToolResult(event);
    }

    // Flush on turn completion or terminal status
    if (event.type === 'turn_end' && event.stopReason !== 'tool_use') {
      run.turnText.flush();
      run.betweenTurns = true;
      this.onRunFinished?.(run.id);
    } else if (event.type === 'tool_use' || event.type === 'text_delta') {
      run.betweenTurns = false;
    } else if (event.type === 'status' && (event.label === 'completed' || event.label === 'failed')) {
      run.turnText.flush();
    }

    // Buffer the event
    const id = run.nextEventId++;
    const record: BufferedEvent = {
      id,
      event: event.type,
      data: event,
      timestamp: Date.now(),
    };
    run.events.push(record);
    if (run.events.length > MAX_EVENTS) {
      run.events.splice(0, run.events.length - MAX_EVENTS);
    }
    run.updatedAt = Date.now();

    // Write to JSONL log (best-effort)
    const line = diagnosticLine(record, run.eventsLogBytes ?? 0);
    if (line) {
      run.eventsLogBytes = (run.eventsLogBytes ?? 0) + Buffer.byteLength(line);
      this.ensureLogStream(run)?.write(line);
    }

    // Fan out to listeners
    const listeners = run.eventListeners.size;
    if (listeners === 0) {
      // Diagnostic: an event was emitted but no SSE stream is subscribed. If this
      // happens mid-run (not terminal cleanup), it's the smoking gun for assumption 3
      // — the SSE listener was cleaned up (e.g. spurious abort) while the run is still
      // active, so the frontend never receives this event. This is on the per-event
      // hot path, so throttle per runId — a run that lost its subscriber would
      // otherwise log this for every remaining event (throttled-warn.ts).
      this.noSubscriberWarn.warn(
        run.id,
        `emit listeners=0 (NO SSE SUBSCRIBER) runId=${run.id} type=${event.type} status=${run.status}`,
      );
    }
    for (const listener of run.eventListeners) {
      try { listener(event); } catch { /* listener error, skip */ }
    }
  }

  /**
   * Finish a run: set terminal status, emit end event, close log stream, schedule cleanup.
   */
  private finishRun(
    run: RunState,
    status: 'succeeded' | 'failed' | 'canceled',
    code: number | null,
    signal: string | null,
  ): void {
    if (TERMINAL_STATUSES.has(run.status)) return;

    // Terminal transition — stop the idle watchdog & fatal-stderr stall timer
    // so a finished run never keeps a timer alive.
    this.disarmIdleWatchdog(run);
    this.clearFatalStderrTimer(run);
    run.retryGraceUntilMs = undefined;

    run.status = status;
    run.exitCode = code;
    run.stdinOpen = false;
    run.updatedAt = Date.now();

    // Detach the ACP session from the pooled process (idempotent — cancelRun
    // may have detached already). Arms the pool's idle-eviction timer when
    // this was the entry's last session; the process itself survives for the
    // other runs riding it.
    if (run.acp?.poolEntryId && run.acp.sessionId) {
      this.acpPool.detachSession(run.acp.poolEntryId, run.acp.sessionId);
    }

    // Stop subagent activity tracking; emit a final snapshot so the UI can
    // flip running workers to their terminal state.
    if (run.activityWatcher) {
      const final = run.activityWatcher.finalize();
      run.activityWatcher.stop();
      run.activityWatcher = undefined;
      if (final.agents.length > 0) {
        this.emitEvent(run, { type: 'activity', activity: final });
      }
    }

    // Snapshot merged deferred stderr (preserving lastTurnStderr ahead of any
    // post-turn exit chatter) so probes like `/api/agents/:id/test` can still
    // inspect fatal stderr even after a clean-exit (`code === 0`) finishRun.
    const combinedStderr = mergeStderrBuffers(run.lastTurnStderr, run.pendingStderr);
    run.terminalStderr = combinedStderr;
    run.pendingStderr = createStderrBuffer();
    run.lastTurnStderr = createStderrBuffer();

    // Promote buffered non-banner stderr diagnostics on stdio-jsonl failures
    // without an authoritative structured error frame on stdout; always preserve
    // exit code / signal when terminated by signal or when only warnings were
    // logged so failures are never silent or misleading.
    const isAcpRun = getAgentDef(run.agentId)?.transport === 'acp-jsonrpc';
    if (status === 'failed' && !run.error && !isAcpRun) {
      const exitSummary = signal
        ? `Agent process terminated by signal ${signal}`
        : `Agent process exited with code ${code ?? 1}`;
      if (hasBufferedStderr(combinedStderr)) {
        const formatted = formatStderrError(combinedStderr);
        run.error = (signal || !hasFatalStderr(combinedStderr))
          ? truncateStderrText(`${exitSummary}\n${formatted}`)
          : formatted;
      } else {
        run.error = exitSummary;
      }
    }

    if (status === 'failed' && run.error && !run.turnErrorEmitted) {
      this.emitEvent(run, { type: 'error', message: run.error });
    }

    // Emit end event
    this.emitEvent(run, {
      type: 'status',
      label: status === 'succeeded' ? 'completed' : status,
    });

    // Close the JSONL log stream
    try { run.eventsLogStream?.end(); } catch { /* ignore */ }
    run.eventsLogStream = null;

    this.onRunFinished?.(run.id);

    // Schedule cleanup: remove from memory after TTL
    setTimeout(() => {
      if (TERMINAL_STATUSES.has(run.status)) {
        this.runs.delete(run.id);
        // Drop this run's throttle state too — noSubscriberWarn is keyed by
        // run.id (a UUID), so without this its state map grows unbounded over
        // the daemon's lifetime (one entry per run that lost its subscriber).
        this.noSubscriberWarn.delete(run.id);
      }
    }, RUN_TTL_MS).unref?.();
  }

  /**
   * Lazily create the JSONL log stream for a run.
   */
  private ensureLogStream(run: RunState): WriteStream | null {
    if (!run.eventsLogPath) return null;
    if (run.eventsLogStream) return run.eventsLogStream;

    try {
      mkdirSync(path.dirname(run.eventsLogPath), { recursive: true });
      run.eventsLogStream = createWriteStream(run.eventsLogPath, { flags: 'a' });
      run.eventsLogStream.on('error', () => {
        try { run.eventsLogStream?.destroy(); } catch { /* ignore */ }
        run.eventsLogStream = null;
      });
      return run.eventsLogStream;
    } catch {
      return null;
    }
  }

  // ─── Spawn-path idle watchdog ─────────────────────────────────────────────
  // See SPAWN_IDLE_* constants at the top of this file for rationale. Only
  // stdio-jsonl runs are armed; ACP runs have transport-level promptIdle /
  // absolute timeouts and never touch these methods.

  /** Resolve the phase budgets (env override for tests, `> 0` semantics
   *  matching the ACP timeout knobs). */
  private spawnIdleTimeoutsMs(): { model: number; tool: number } {
    const envModel = Number(process.env.MOLIO_SPAWN_IDLE_TIMEOUT_MS);
    const envTool = Number(process.env.MOLIO_SPAWN_TOOL_IDLE_TIMEOUT_MS);
    return {
      model: envModel > 0 ? envModel : SPAWN_IDLE_MODEL_DEFAULT_MS,
      tool: envTool > 0 ? envTool : SPAWN_IDLE_TOOL_DEFAULT_MS,
    };
  }

  /**
   * Arm (or re-arm) the idle countdown for a spawn-path run. Called on turn
   * start (createRun / sendMessage / submitToolResult) and on EVERY emitted
   * event while armed, so only genuine silence can fire it. The phase budget
   * is picked at arm time from pendingToolUses (tool phase = a tool_use is
   * awaiting its tool_result).
   */
  private armIdleWatchdog(run: RunState): void {
    if (TERMINAL_STATUSES.has(run.status)) return;
    const { model, tool } = this.spawnIdleTimeoutsMs();
    const inToolPhase = (run.pendingToolUses?.size ?? 0) > 0;
    const timeoutMs = inToolPhase ? tool : model;
    run.watchdogArmed = true;
    if (run.idleWatchdog) clearTimeout(run.idleWatchdog);
    run.idleWatchdog = setTimeout(() => {
      run.idleWatchdog = null;
      this.onSpawnIdleTimeout(run, inToolPhase, timeoutMs);
    }, timeoutMs);
  }

  /** Stop the countdown (turn_end of a multiTurn agent, host-answer wait,
   *  cancel, or any terminal transition). Idempotent. */
  private disarmIdleWatchdog(run: RunState): void {
    run.watchdogArmed = false;
    if (run.idleWatchdog) {
      clearTimeout(run.idleWatchdog);
      run.idleWatchdog = null;
    }
  }

  private fatalStderrStallTimeoutMs(): number {
    const envMs = Number(process.env.MOLIO_SPAWN_FATAL_STDERR_STALL_MS);
    return envMs > 0 ? envMs : SPAWN_FATAL_STDERR_STALL_DEFAULT_MS;
  }

  private armFatalStderrTimer(run: RunState, hasUnrecoverableAuth = false): void {
    if (TERMINAL_STATUSES.has(run.status)) return;
    const baseStallMs = this.fatalStderrStallTimeoutMs();
    let delayMs = baseStallMs;

    // During a declared recoverable retry grace window (e.g. 503/429 backoff),
    // defer non-auth Error: fast-fail until after the retry grace expires;
    // explicit auth/CLI errors still fast-fail on the normal stall budget.
    if (!hasUnrecoverableAuth && run.retryGraceUntilMs) {
      const remainingGrace = run.retryGraceUntilMs - Date.now();
      if (remainingGrace > delayMs) {
        delayMs = remainingGrace;
      }
    }

    const nextDeadline = Date.now() + delayMs;
    if (run.fatalStderrTimer) {
      if (hasUnrecoverableAuth && (run.fatalStderrDeadlineMs ?? 0) > nextDeadline) {
        clearTimeout(run.fatalStderrTimer);
        run.fatalStderrTimer = null;
      } else {
        return;
      }
    }

    run.fatalStderrDeadlineMs = nextDeadline;
    run.fatalStderrTimer = setTimeout(() => {
      run.fatalStderrTimer = null;
      run.fatalStderrDeadlineMs = undefined;
      this.onFatalStderrStall(run);
    }, delayMs);
  }

  private clearFatalStderrTimer(run: RunState): void {
    if (run.fatalStderrTimer) {
      clearTimeout(run.fatalStderrTimer);
      run.fatalStderrTimer = null;
    }
    run.fatalStderrDeadlineMs = undefined;
  }

  private onFatalStderrStall(run: RunState): void {
    if (
      TERMINAL_STATUSES.has(run.status) ||
      run.turnHasProgress ||
      run.turnErrorEmitted
    ) {
      return;
    }
    const combined = this.getEffectiveStderrBuffer(run);
    // A partial "Error" can have grown into a non-fatal line since arming.
    if (!hasFatalStderr(combined)) return;
    const lines = snapshotStderrLines(combined);
    const hasAuthFatal =
      (combined.firstFatalLine !== null && isUnrecoverableAuthOrCliStderrLine(combined.firstFatalLine)) ||
      lines.some(isUnrecoverableAuthOrCliStderrLine);
    if (!hasAuthFatal && run.retryGraceUntilMs && Date.now() < run.retryGraceUntilMs) {
      this.armFatalStderrTimer(run, false);
      return;
    }
    const formatted = formatStderrError(combined);
    if (!formatted) return;
    this.disarmIdleWatchdog(run);
    this.clearFatalStderrTimer(run);
    console.log(
      `[runs] fatal stderr stall fired run=${run.id} agent=${run.agentId}`,
    );
    this.emitEvent(run, { type: 'error', message: formatted });
    run.stdinOpen = false;
    this.stopProcess(run, () => this.finishRun(run, 'failed', 1, null));
    if (run.child?.stdin?.writable) {
      try { run.child.stdin.end(); } catch { /* ignore */ }
    }
  }

  /**
   * The child produced nothing for a full phase budget — treat the run as
   * hung (2026-10-22: qwen3.8-max blocked on a dead provider request, alive
   * but 0% CPU for 20+ min; nothing ever terminated the run). Emit a
   * descriptive error, mark the run failed, and tree-kill the child so a
   * zombie CLI doesn't outlive the run.
   */
  private onSpawnIdleTimeout(run: RunState, inToolPhase: boolean, timeoutMs: number): void {
    if (TERMINAL_STATUSES.has(run.status)) return;
    // Disarm FIRST: the error/status events below flow through emitEvent,
    // which would otherwise re-arm a fresh countdown on a dying run.
    this.disarmIdleWatchdog(run);
    this.clearFatalStderrTimer(run);
    const mins = Math.round(timeoutMs / 60_000);
    const phase = inToolPhase ? '工具执行' : '模型生成';
    const binarySuffix = run.binaryPath ? ` [binary: ${run.binaryPath}]` : '';
    const deferredStderr = snapshotStderrLines(this.getEffectiveStderrBuffer(run));
    const stderrSuffix = deferredStderr.length > 0
      ? ` (stderr: ${truncateStderrText(deferredStderr.slice(-5).join(' | '), 1000)})`
      : '';
    console.log(
      `[runs] idle watchdog fired run=${run.id} agent=${run.agentId} phase=${phase} timeoutMs=${timeoutMs}`,
    );
    this.emitEvent(run, {
      type: 'error',
      message: `模型无响应：agent 已 ${mins} 分钟无任何输出（${phase}阶段）—— 判定为挂起，正在停止该任务${binarySuffix}${stderrSuffix}`,
    });
    run.stdinOpen = false;
    this.stopProcess(run, () => this.finishRun(run, 'failed', 1, null));
    if (run.child?.stdin?.writable) {
      try { run.child.stdin.end(); } catch { /* ignore */ }
    }
  }

  private maybeCloseStdin(run: RunState): void {
    if (run.pendingHostAnswers.size > 0) return;
    if (run.lastStopReason === 'tool_use') return;

    // Multi-turn agents (e.g. Claude Code with stream-json stdin) keep stdin
    // open between turns so follow-up messages can be sent to the same process.
    // Only close stdin on cancelRun() or when the child process exits.
    const def = getAgentDef(run.agentId);
    if (def?.multiTurn) return;

    if (run.child?.stdin?.writable && run.stdinOpen) {
      try { run.child.stdin.end(); } catch { /* ignore */ }
      run.stdinOpen = false;
    }
  }

  /**
   * Compose the full prompt for non-stream-json agents.
   * Combines conversation history (transcript) with the new user message.
   */
  private composePrompt(
    message: string,
    history?: ChatMessage[],
    agentId?: string,
  ): string {
    if (!history || history.length === 0) {
      return message;
    }

    // Convert ChatMessage[] to TranscriptMessage[]
    const transcriptHistory: TranscriptMessage[] = history
      .filter((m) => m.role === 'user' || m.role === 'assistant')
      .map((m) => ({
        role: m.role as 'user' | 'assistant',
        content: m.content,
        agentId: m.agentId,
      }));

    const transcript = buildTranscript(transcriptHistory, agentId);
    if (!transcript) return message;

    return `${transcript}\n\n## user\n${message}`;
  }

  private selectParser(
    def: RuntimeAgentDef,
    onEvent: (ev: AgentEvent) => void,
    answerFirst?: () => boolean,
  ): StreamHandler {
    if (def.streamFormat === 'claude-stream-json') {
      return createClaudeStreamHandler(onEvent, answerFirst);
    }
    if (def.streamFormat === 'json-event-stream') {
      // Use multi-kind dispatcher for all json-event-stream agents
      return createJsonEventStreamHandler(def.eventParser ?? 'unknown', onEvent, answerFirst?.() ?? false);
    }
    // Plain text or unrecognized format — pass through as raw
    return createJsonlParser((line: string) => {
      onEvent({ type: 'raw', line });
    });
  }
}
