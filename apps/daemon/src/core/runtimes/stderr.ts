import { stripVTControlCharacters } from 'node:util';
import type { AgentEvent } from '@molio/contracts';

/** Empty result/usage frames alone don't prove the CLI answered the prompt. */
export function isEffectiveOutput(event: AgentEvent): boolean {
  return ((event.type === 'text_delta' || event.type === 'thinking_delta') && event.delta.trim().length > 0)
    || event.type === 'tool_use' || event.type === 'tool_result';
}

/**
 * Three-tier classification for agent CLI stderr chunks (`/correct` Level 1 Architecture):
 *
 * Premise change: previously, any unrecognized stderr line immediately emitted
 * `{ type: 'error' }` while the child process was still alive. Because the Web
 * UI flips `streaming: false` on `error` (and `/api/agents/:id/test` cancels
 * non-Codex probes on `error`), every new CLI version adding a benign stderr
 * warning or transient retry log silently broke conversations until another
 * regex was appended here (#183, #223, #240, #477, #494, #495, #496).
 *
 * Structured stdout frames (`turn.failed`, `result` with `is_error: true`) and
 * non-zero process exit are the authoritative failure signals:
 * - `rawEvents`: every non-empty stderr line is persisted to `events.jsonl`
 *   immediately for diagnostics (does NOT reset the idle watchdog).
 * - `immediateErrors`: reserved strictly for live headless-blocking degradations
 *   where the child will stall waiting for interactive TTY input instead of
 *   exiting (e.g. Gemini CLI silently dropping `--yolo` in an untrusted folder).
 * - `deferredErrors`: all non-banner stderr lines. Buffered on `RunState`,
 *   discarded once the turn/process succeeds cleanly, and promoted to an `error`
 *   event in `finishRun` (or appended to watchdog / probe timeouts) if the child
 *   fails or stalls without a structured stdout error frame.
 */
export interface ClassifiedStderr {
  rawEvents: AgentEvent[];
  immediateErrors: string[];
  deferredErrors: string[];
}

const MAX_DEFERRED_LINE_LEN = 2_000;
export const MAX_STDERR_LINE_BUFFER_LEN = 16_384;
export const STDERR_HEAD_LINES = 10;
export const STDERR_TAIL_LINES = 20;
export const MAX_STDERR_ERROR_CHARS = 6_000;

/**
 * Bounded head + tail stderr line buffer. Keeps the earliest `STDERR_HEAD_LINES`
 * lines (where root-cause error headers usually live) plus the latest
 * `STDERR_TAIL_LINES` lines (final stack/summary), tracking how many middle
 * lines were dropped.
 */
export interface StderrBuffer {
  head: string[];
  tail: string[];
  dropped: number;
  /** First fatal stderr line observed in this buffer — retained independently
   *  of head/tail eviction so middle-evicted fatal errors are never lost. */
  firstFatalLine: string | null;
}

export function createStderrBuffer(): StderrBuffer {
  return { head: [], tail: [], dropped: 0, firstFatalLine: null };
}

export function hasBufferedStderr(buf?: StderrBuffer): boolean {
  return !!buf && (buf.head.length > 0 || buf.tail.length > 0 || buf.firstFatalLine !== null);
}

export function appendStderrBuffer(buf: StderrBuffer, lines: readonly string[]): void {
  for (const line of lines) {
    if (buf.firstFatalLine === null && isFatalStderrLine(line)) {
      buf.firstFatalLine = line;
    }
    if (buf.head.length < STDERR_HEAD_LINES) {
      buf.head.push(line);
    } else {
      buf.tail.push(line);
      if (buf.tail.length > STDERR_TAIL_LINES) {
        buf.tail.shift();
        buf.dropped += 1;
      }
    }
  }
}

export function mergeStderrBuffers(first?: StderrBuffer, second?: StderrBuffer): StderrBuffer {
  const out = createStderrBuffer();
  out.firstFatalLine = first?.firstFatalLine ?? second?.firstFatalLine ?? null;
  if (first) {
    appendStderrBuffer(out, first.head);
    out.dropped += first.dropped;
    appendStderrBuffer(out, first.tail);
  }
  if (second) {
    appendStderrBuffer(out, second.head);
    out.dropped += second.dropped;
    appendStderrBuffer(out, second.tail);
  }
  return out;
}

export function snapshotStderrLines(buf?: StderrBuffer): string[] {
  if (!buf) return [];
  if (buf.dropped > 0) {
    const fatalEvicted =
      buf.firstFatalLine !== null &&
      !buf.head.includes(buf.firstFatalLine) &&
      !buf.tail.includes(buf.firstFatalLine);
    const marker = fatalEvicted
      ? `... (${buf.dropped} lines omitted, incl. fatal: ${buf.firstFatalLine}) ...`
      : `... (${buf.dropped} lines omitted) ...`;
    return [...buf.head, marker, ...buf.tail];
  }
  return [...buf.head, ...buf.tail];
}

export function truncateStderrText(text: string, maxChars = MAX_STDERR_ERROR_CHARS): string {
  if (text.length <= maxChars) return text;
  if (maxChars <= 40) return text.slice(0, maxChars);
  const maxOmittedDigits = String(text.length).length;
  const markerTemplateLen = `\n... (truncated ${'0'.repeat(maxOmittedDigits)} chars) ...\n`.length;
  const budget = Math.max(0, maxChars - markerTemplateLen);
  const headLen = Math.ceil(budget * 0.45);
  const tailLen = budget - headLen;
  const omitted = text.length - headLen - tailLen;
  const marker = `\n... (truncated ${omitted} chars) ...\n`;
  return `${text.slice(0, headLen)}${marker}${text.slice(text.length - tailLen)}`;
}

export function formatStderrError(buf?: StderrBuffer, maxChars = MAX_STDERR_ERROR_CHARS): string {
  const lines = snapshotStderrLines(buf);
  if (lines.length === 0) return '';
  return truncateStderrText(lines.join('\n'), maxChars);
}

/**
 * Redact common credential/token shapes before logging stderr or returning
 * HTTP probe responses. Preserves human-readable error causes (e.g.
 * `Error: Invalid API key format in ANTHROPIC_API_KEY`).
 */
export function redactSecrets(text: string): string {
  return text
    .replace(/\b(Bearer\s+)[A-Za-z0-9._~+/=-]{8,}/gi, '$1[REDACTED]')
    .replace(/\b(?:sk-[A-Za-z0-9_-]{12,}|AIza[0-9A-Za-z_-]{20,}|ghp_[0-9A-Za-z]{20,})/g, '[REDACTED]')
    .replace(/((?:api[_-]?key|auth[_-]?token|access[_-]?token|secret)["']?\s*[:=]\s*["']?)[^\s"',;}{]{8,}/gi, '$1[REDACTED]');
}

/**
 * Incremental newline-based line buffer for `child.stderr` chunks.
 * Prevents multi-chunk splits from breaking line-prefix classification
 * (especially `immediateErrors`), enforces a per-line cap against newline-less
 * streams, and eagerly flushes an unterminated fragment once it matches a known
 * headless-blocking prompt.
 */
export class StderrLineBuffer {
  private pending = '';
  private overflowing = false;

  constructor(
    private readonly agentId: string,
    private readonly maxLineLen = MAX_STDERR_LINE_BUFFER_LEN,
  ) {}

  push(chunk: string): string[] {
    if (!chunk) return [];
    const lines: string[] = [];
    let cursor = 0;

    while (cursor < chunk.length) {
      const nl = chunk.indexOf('\n', cursor);
      if (nl === -1) {
        const tail = chunk.slice(cursor);
        if (!this.overflowing) {
          this.pending += tail;
          if (this.pending.length >= this.maxLineLen) {
            const emitted = this.pending.slice(0, this.maxLineLen).replace(/\r$/, '');
            if (emitted) lines.push(emitted);
            this.pending = '';
            this.overflowing = true;
          }
        }
        break;
      }

      const segment = chunk.slice(cursor, nl);
      cursor = nl + 1;

      if (this.overflowing) {
        this.overflowing = false;
        continue;
      }

      const full = (this.pending + segment).replace(/\r$/, '');
      this.pending = '';
      if (full.length > this.maxLineLen) {
        lines.push(full.slice(0, this.maxLineLen));
      } else if (full) {
        lines.push(full);
      }
    }

    if (!this.overflowing && this.pending && isHeadlessBlockingLine(this.agentId, stripVTControlCharacters(this.pending).trim())) {
      lines.push(this.pending.replace(/\r$/, ''));
      this.pending = '';
    }

    return lines;
  }

  flush(): string[] {
    const remaining = this.pending.replace(/\r$/, '');
    this.pending = '';
    this.overflowing = false;
    return remaining ? [remaining] : [];
  }

  /** Discard any unterminated fragment and overflow state (used on multi-turn reset). */
  reset(): void {
    this.pending = '';
    this.overflowing = false;
  }

  /** Non-destructive view of the currently buffered unterminated fragment, if any. */
  peek(): string | null {
    if (this.overflowing || !this.pending) return null;
    const trimmed = this.pending.replace(/\r$/, '').trim();
    return trimmed || null;
  }
}

export function classifyStderr(agentId: string, text: string): ClassifiedStderr {
  const trimmed = text.trim();
  if (!trimmed) {
    return { rawEvents: [], immediateErrors: [], deferredErrors: [] };
  }

  const rawEvents: AgentEvent[] = [];
  const immediateErrors: string[] = [];
  const deferredErrors: string[] = [];

  for (const rawLine of trimmed.split(/\r?\n/)) {
    // Strip color after reassembly (including split CSI sequences), then mask
    // secrets before either the raw log or a deferred failure sees this line.
    const line = redactSecrets(stripVTControlCharacters(rawLine).trim());
    if (!line) continue;

    rawEvents.push({ type: 'raw', line });

    if (isHeadlessBlockingLine(agentId, line)) {
      immediateErrors.push(line);
      continue;
    }

    if (isKnownDiagnosticBanner(agentId, line)) {
      continue;
    }

    deferredErrors.push(
      line.length > MAX_DEFERRED_LINE_LEN ? `${line.slice(0, MAX_DEFERRED_LINE_LEN)}…` : line,
    );
  }

  return { rawEvents, immediateErrors, deferredErrors };
}

const NON_FATAL_LEVEL_PREFIX_RE = /^(?:warn(?:ing)?|info|debug|trace|notice)\b|^\S+\s+(?:WARN|INFO|DEBUG|TRACE)\b/i;
const FATAL_STDERR_LINE_RE = /^(?:error|fatal|panic|uncaught\s+\w*error|unhandled\w*error|api\s+error)\b|^\S+\s+(?:ERROR|FATAL)\b|\b(?:invalid api key|unauthorized|forbidden|authentication failed|not logged in|please log ?in|unknown option|unrecognized argument|permission denied)\b/i;
const UNRECOVERABLE_AUTH_OR_CLI_RE = /\b(?:401\b|403\b|invalid api key|unauthorized|forbidden|authentication failed|not logged in|please log ?in|unknown option|unrecognized argument)\b/i;

/**
 * Whether a single deferred stderr line looks like an unmistakable fatal error
 * (auth/CLI arg/runtime failure) rather than an ordinary warning or info log.
 * Warning/info/debug prefixed lines (e.g. `Warning: optional cache permission
 * denied, continuing without cache`) are never treated as fatal mid-run.
 */
export function isFatalStderrLine(line: string): boolean {
  const trimmed = line.trim();
  if (!trimmed) return false;
  if (NON_FATAL_LEVEL_PREFIX_RE.test(trimmed)) return false;
  return FATAL_STDERR_LINE_RE.test(trimmed);
}

/**
 * Whether a stderr line indicates an unrecoverable auth/CLI configuration
 * failure (401/403/invalid key/unknown flag) that should still fast-fail even
 * during a declared recoverable retry grace window.
 */
export function isUnrecoverableAuthOrCliStderrLine(line: string): boolean {
  const trimmed = line.trim();
  if (!trimmed) return false;
  if (NON_FATAL_LEVEL_PREFIX_RE.test(trimmed)) return false;
  return UNRECOVERABLE_AUTH_OR_CLI_RE.test(trimmed);
}

export function hasFatalStderr(input: readonly string[] | StderrBuffer | undefined): boolean {
  if (!input) return false;
  if (Array.isArray(input)) {
    return input.some(isFatalStderrLine);
  }
  const buf = input as StderrBuffer;
  if (buf.firstFatalLine !== null) return true;
  return buf.head.some(isFatalStderrLine) || buf.tail.some(isFatalStderrLine);
}

/**
 * Stderr lines indicating headless execution cannot proceed because the CLI
 * downgraded to interactive TTY approval and will hang instead of exiting.
 */
export function isHeadlessBlockingLine(agentId: string, line: string): boolean {
  if (agentId === 'gemini') {
    return line.startsWith('Approval mode overridden to "default" because the current folder is not trusted.');
  }
  return false;
}

const KNOWN_CODEX_BENIGN_WARN_PATTERNS: readonly RegExp[] = [
  /^\S+\s+WARN\s+codex_skills::interface:\s+ignoring interface\.icon_(small|large):/,
  // Optional plugin recommendations can be unavailable on a successful turn.
  /^\S+\s+WARN\s+codex_core_plugins::manager:\s+failed to load recommended plugins$/,
  // A denied filesystem access is logged even if Codex recovers with another read.
  /^\S+\s+WARN\s+codex_sandboxing::violation:\s+recorded sandbox violation: resource=filesystem backend=\S+ reason=policy_denied path=/,
  // Codex falls back to the rollout file and repairs the thread index before a normal turn.
  /^\S+\s+WARN\s+codex_rollout::list:\s+state db discrepancy during find_thread_path_by_id_str_in_subdir: falling_back$/,
  /^\S+\s+WARN\s+codex_rollout::state_db:\s+state db discrepancy during read_repair_rollout_path: upsert_needed \(slow path\)$/,
  // Telemetry delivery can fail mid-answer independently of the model request.
  /^\S+\s+WARN\s+codex_analytics::client:\s+failed to send events request: /,
  /^\S+\s+WARN\s+codex_analytics::delivery:\s+analytics delivery failed event\.name="codex\.analytics\.delivery_failed" reason="request" event_count=\d+$/,
  // Concurrent Codex turns can clean up the same obsolete shell snapshot.
  // Only a missing file during deletion is benign, not permission or creation failures.
  /^\S+\s+WARN\s+codex_core::shell_snapshot:\s+Failed to delete shell snapshot at .+: Os \{ code: 2, kind: NotFound, message: "[^"]*" \}$/,
  // A stream retry is still in flight. Let turn.failed or process exit report a final failure.
  /^\S+\s+WARN\s+codex_core::responses_retry:\s+retrying response stream\b/,
];

/**
 * Known startup/informational banners excluded even from `deferredErrors`, so a
 * subsequent silent non-zero exit does not misreport a routine startup banner as
 * the crash cause. Scoped strictly per-agent and per-message so unrecognized
 * warnings on failing runs remain available in `deferredErrors`.
 */
function isKnownDiagnosticBanner(agentId: string, line: string): boolean {
  if (/^\(node:\d+\)\s+(?:ExperimentalWarning|\[\w+\]\s+DeprecationWarning):/.test(line)) {
    return true;
  }

  if (agentId === 'claude') {
    return line.startsWith('[claude-code:');
  }

  if (agentId === 'gemini') {
    return (
      line.startsWith('YOLO mode is enabled') ||
      line.startsWith('Ripgrep is not available') ||
      line.startsWith('Warning: True color (24-bit) support not detected.') ||
      /is overriding the built-in skill\.?$/.test(line)
    );
  }

  if (agentId === 'codex') {
    return (
      line.includes('Reading prompt from stdin') ||
      line.includes('Reading additional input from stdin') ||
      line === 'Warning: -c/--config for model_reasoning_effort is deprecated. Use --effort <LEVEL>.' ||
      line.startsWith('WARNING: This thread is configured to ask a human for approval.') ||
      line === '- To review requests yourself, run this turn from the TUI.' ||
      line.startsWith("- To change the thread's saved reviewer, pass `--config ") ||
      line.startsWith('- To disable approval prompts for this and future turns, pass `--config ') ||
      KNOWN_CODEX_BENIGN_WARN_PATTERNS.some((re) => re.test(line))
    );
  }

  return false;
}
