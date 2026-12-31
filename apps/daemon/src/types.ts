/**
 * Internal daemon types — not part of the shared contracts.
 * RunState contains non-serializable fields (ChildProcess, Set).
 */
import type { ChildProcess } from 'node:child_process';
import type { WriteStream } from 'node:fs';
import type { AgentEvent, RunStatus } from '@molio/contracts';
import type { TurnTextCollector } from './core/turn-text-collector.js';
import type { AcpTransport } from './core/streams/acp-transport.js';

/**
 * Buffered event record for SSE replay.
 * Events are stored in run.events[] and optionally persisted to JSONL.
 */
export interface BufferedEvent {
  id: number;
  event: string;
  data: unknown;
  timestamp: number;
}

/**
 * ACP-specific state for runs using transport: 'acp-jsonrpc'.
 * 1 Molio run = 1 ACP session — but the process is SHARED: an AcpPool entry
 * (one warm process per agentId) owns the AcpTransport, and multiple runs
 * attach their sessions to it. Cancelling/finishing a run detaches its
 * session; the process survives for the other runs and is evicted after the
 * pool's idle TTL.
 */
export interface RunAcpState {
  transport: AcpTransport;
  sessionId: string;
  /** AcpPool entry id owning the shared process (liveness checks, stderr lookup, detach). */
  poolEntryId: string;
}

/**
 * Model entry returned by `session/new` (ACP agents like Hermes).
 * Replaces the static `fallbackModels` list after the first run initializes.
 */
export interface AcpModelOption {
  modelId: string;
  name: string;
}

import type { TranscriptWatcher } from './core/activity/transcript-watcher.js';
import type { StderrBuffer, StderrLineBuffer } from './core/runtimes/stderr.js';

export interface RunState {
  id: string;
  agentId: string;
  status: RunStatus;
  child: ChildProcess | null;
  stdinOpen: boolean;
  /** Only set for a knowledge-base question on a live stream-json runtime. */
  nextOpenUIHint?: (version?: number) => string;
  pendingHostAnswers: Set<string>;
  lastStopReason: string | null;
  eventListeners: Set<(event: AgentEvent) => void>;
  createdAt: number;

  // --- Phase 1: Event Buffer + SSE Replay ---
  projectId: string | null;
  conversationId: string | null;
  assistantMessageId: string | null;
  events: BufferedEvent[];
  nextEventId: number;
  eventsLogBytes?: number;
  betweenTurns?: boolean;
  eventsLogPath: string | null;
  eventsLogStream: WriteStream | null;
  updatedAt: number;
  exitCode: number | null;
  error: string | null;
  errorCode: string | null;

  // --- Turn-complete persistence ---
  /** Manages per-turn text accumulation and persistence. */
  turnText: TurnTextCollector;

  // --- ACP (Hermes) state ---
  /** Present only when the agent uses transport: 'acp-jsonrpc'. */
  acp?: RunAcpState;
  /** Models returned by session/new; pushed to frontend via SSE to replace fallbackModels. */
  acpModels?: AcpModelOption[];
  /** Last non-empty stderr line from the agent process — surfaced in idle/absolute
   *  timeout error messages so reporters can share what hermes logged right
   *  before going silent, without needing to find the JSONL log. */
  lastStderrLine?: string;
  /** Absolute path of the spawned agent binary — surfaced in init/prompt failure
   *  errors so users can compare it against `where <agent>` output from terminal
   *  and immediately spot "Molio found the wrong install" cases. */
  binaryPath?: string;

  // --- Subagent activity tracking (claude runtime only) ---
  /** Watches Claude Code transcript files to surface live subagent/workflow
   *  activity while the parent stream is silent. Started on the stream init
   *  event; finalized + stopped in finishRun. */
  activityWatcher?: TranscriptWatcher;

  // --- Spawn-path idle watchdog (stdio-jsonl runs only; ACP has its own
  // promptIdle/absolute timeouts on the transport) ---
  /** Pending idle-watchdog timer. Cleared on disarm and every terminal path
   *  (finishRun / cancelRun) so a finished run never leaks a timer. */
  idleWatchdog?: ReturnType<typeof setTimeout> | null;
  /** True while the watchdog is armed: from spawn (or sendMessage /
   *  submitToolResult) until turn_end for multiTurn agents, until child close
   *  for single-turn agents. Disarmed while waiting for a host answer
   *  (AskUserQuestion) — that wait is user-driven and unbounded.
   *  emitEvent re-arms (resets the countdown) on every event while armed. */
  watchdogArmed?: boolean;
  /** tool_use ids awaiting their tool_result — drives the phase-aware idle
   *  timeout (tool phase gets a longer budget than model-generation phase). */
  pendingToolUses?: Set<string>;
  /** Non-banner stderr lines buffered during an active turn (head + tail with
   *  omitted count). Retained until process close for single-turn agents, or
   *  merged into `lastTurnStderr` at `turn_end` for multi-turn agents so
   *  post-turn crash diagnostics survive without leaking across turns. */
  pendingStderr?: StderrBuffer;
  /** Buffered stderr archived from the most recently completed turn on a warm
   *  multi-turn process; cleared as soon as the next `sendMessage` begins. */
  lastTurnStderr?: StderrBuffer;
  /** Final snapshot of deferred stderr captured in `finishRun` so callers such
   *  as `/api/agents/:id/test` can still inspect fatal stderr after clean exit. */
  terminalStderr?: StderrBuffer;
  /** Whether an `error` event has been emitted during the current turn.
   *  Replaces scanning the sliding `run.events` buffer (which evicts past
   *  MAX_EVENTS and conflates prior turns on warm multi-turn runs). */
  turnErrorEmitted?: boolean;
  /** Non-blank text/thinking or a tool event in this turn. An empty
   *  result, usage or turn_end alone does not count. */
  turnHasProgress?: boolean;
  /** Fast-fail stall timer armed on multi-turn `stdinOpen` runs when fatal
   *  stderr arrives before any structured stdout progress. */
  fatalStderrTimer?: ReturnType<typeof setTimeout> | null;
  /** Wall-clock deadline (ms) for the currently armed `fatalStderrTimer`. */
  fatalStderrDeadlineMs?: number;
  /** Wall-clock deadline (ms) until which declared recoverable retries
   *  (e.g. 429/503 `system/api_retry`) suppress premature fast-fail on
   *  non-auth `Error:` stderr lines. */
  retryGraceUntilMs?: number;
  /** Incremental newline buffer for `child.stderr` (stdio-jsonl runs). */
  stderrLineBuffer?: StderrLineBuffer;
  /** Reset callback that discards unterminated stderr line fragments and
   *  streaming decoder bytes when a new turn begins on a warm multi-turn run. */
  resetStderrStream?: () => void;
}
