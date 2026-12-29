import type { AgentEvent } from '@molio/contracts';

/**
 * Classify a stderr chunk from a stdio-jsonl agent process into the AgentEvents
 * Molio should emit. Returns an empty array when the chunk carries nothing
 * actionable.
 *
 * Why not "every stderr line is an error": agent CLIs write informational
 * diagnostics to stderr too. Three known cases:
 *
 * 1. Codex CLI logs "Reading prompt from stdin..." / "Reading additional input
 *    from stdin..." on every run — pure info, must not surface as error.
 *    Demoted to `raw` (logged, ignored by UI). Per-line processing ensures a
 *    real error mixed with info lines is never silently dropped.
 *
 * 2. Claude Code (>= 2.1.233) writes `[claude-code:<kind>]` diagnostics to
 *    stderr in print mode. `[claude-code:unrecognized_model]` fires on EVERY
 *    request whose model id isn't a built-in Anthropic id — which is always
 *    the case for third-party providers (DeepSeek, OpenRouter, ...). The
 *    request still goes out; the line is informational (Claude Code docs tell
 *    harnesses reading stderr to match on the `[claude-code...]` marker).
 *    Emitting it as an `error` event shows a red banner AND flips the
 *    assistant message to streaming:false in the UI, which discards the real
 *    reply that follows — the customer-visible symptom behind this filter.
 *    Persist it as `raw` instead: still lands in events.jsonl for diagnosis,
 *    ignored by the frontend.
 *
 * 3. Gemini CLI (observed on 0.57.0) prints headless startup banners to
 *    stderr on EVERY run: the YOLO approval notice ("YOLO mode is enabled…",
 *    emitted twice because Molio passes both --yolo and --skip-trust), the
 *    ripgrep fallback note, and one "Skill … is overriding the built-in
 *    skill." line per shadowed builtin skill. The run itself succeeds — the
 *    reply arrives via stdout stream-json — but surfacing these banners as
 *    `error` events shows a red banner and makes the run look failed.
 *    Same treatment as the Claude marker: demote known banner lines to
 *    `raw`, keep anything else as an `error` event.
 */
export function classifyStderrChunk(agentId: string, text: string): AgentEvent[] {
  const trimmed = text.trim();
  if (!trimmed) return [];

  // Codex CLI informational stderr — demote known info lines to `raw`,
  // keep genuine error lines as `error`. Per-line processing avoids the
  // silent-drop bug: if a real error is mixed with "Reading prompt from
  // stdin" in the same chunk, the error still surfaces.
  if (agentId === 'codex') {
    const events: AgentEvent[] = [];
    const errorLines: string[] = [];
    for (const rawLine of trimmed.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line) continue;
      if (isCodexInfoLine(line)) {
        events.push({ type: 'raw', line });
      } else {
        errorLines.push(line);
      }
    }
    if (errorLines.length > 0) {
      events.push({ type: 'error', message: errorLines.join('\n') });
    }
    return events;
  }

  // Gemini CLI headless startup banners — demote known informational lines
  // to `raw`, keep any genuine error lines in the same chunk as an `error`
  // event.
  if (agentId === 'gemini') {
    const events: AgentEvent[] = [];
    const errorLines: string[] = [];
    for (const rawLine of trimmed.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line) continue;
      if (isGeminiInfoLine(line)) {
        events.push({ type: 'raw', line });
      } else {
        errorLines.push(line);
      }
    }
    if (errorLines.length > 0) {
      events.push({ type: 'error', message: errorLines.join('\n') });
    }
    return events;
  }

  // Claude Code print-mode diagnostics — demote marker lines to `raw`, keep
  // any genuine error lines in the same chunk as an `error` event.
  if (agentId === 'claude' && trimmed.includes('[claude-code:')) {
    const events: AgentEvent[] = [];
    const errorLines: string[] = [];
    for (const rawLine of trimmed.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line) continue;
      if (line.startsWith('[claude-code:')) {
        events.push({ type: 'raw', line });
      } else {
        errorLines.push(line);
      }
    }
    if (errorLines.length > 0) {
      events.push({ type: 'error', message: errorLines.join('\n') });
    }
    return events;
  }

  return [{ type: 'error', message: trimmed }];
}

/**
 * Codex 0.177–0.178 prints a multiline human-review notice even on successful
 * turns. Its hints may arrive separately. Match only the known lines so other
 * diagnostics (including actual approval failures) still reach the user.
 */
function isCodexInfoLine(line: string): boolean {
  return (
    line.includes('Reading prompt from stdin') ||
    line.includes('Reading additional input from stdin') ||
    line.startsWith('Warning:') ||
    line.startsWith('WARNING: This thread is configured to ask a human for approval.') ||
    line === '- To review requests yourself, run this turn from the TUI.' ||
    line.startsWith("- To change the thread's saved reviewer, pass `--config ") ||
    line.startsWith('- To disable approval prompts for this and future turns, pass `--config ') ||
    /^\S+\s+WARN codex_skills::interface: ignoring interface\.icon_(small|large):/.test(line) ||
    // Optional plugin recommendations can be unavailable on a successful turn.
    /^\S+\s+WARN codex_core_plugins::manager: failed to load recommended plugins$/.test(line) ||
    // Codex falls back to the rollout file and repairs the thread index before a normal turn.
    /^\S+\s+WARN codex_rollout::list: state db discrepancy during find_thread_path_by_id_str_in_subdir: falling_back$/.test(line) ||
    /^\S+\s+WARN codex_rollout::state_db: state db discrepancy during read_repair_rollout_path: upsert_needed \(slow path\)$/.test(line) ||
    // Concurrent Codex turns can clean up the same obsolete shell snapshot.
    // Only a missing file during deletion is benign, not permission or creation failures.
    /^\S+\s+WARN codex_core::shell_snapshot: Failed to delete shell snapshot at .+: Os \{ code: 2, kind: NotFound, message: "[^"]*" \}$/.test(line) ||
    // A stream retry is still in flight. Let turn.failed or process exit report a final failure.
    /^\S+\s+WARN codex_core::responses_retry: retrying response stream\b/.test(line) ||
    // Telemetry delivery can fail mid-answer independently of the model request.
    /^\S+\s+WARN codex_analytics::client: failed to send events request: /.test(line) ||
    // A denied filesystem access is logged even if Codex recovers with another read.
    /^\S+\s+WARN codex_sandboxing::violation: recorded sandbox violation: resource=filesystem backend=\S+ reason=policy_denied path=/.test(line) ||
    // A single image-tool invocation can fail while the turn continues via text.
    // Do not end streaming early. JSON turn.failed and process exit stay authoritative.
    /^\S+\s+ERROR codex_core::tools::router: error=unable to process image: invalid or unsupported image data$/.test(line) ||
    // A catalog refresh can time out while inference succeeds using cached models.
    // Keep this specific timeout in the log and wait for the turn or process exit.
    /^\S+\s+ERROR codex_models_manager::manager: failed to refresh available models: request timed out$/.test(line)
  );
}

/**
 * Gemini CLI stderr lines that are pure startup diagnostics (observed on
 * 0.57.0 headless runs). Deliberately NOT matched:
 * "Approval mode overridden to \"default\" because the current folder is not
 * trusted." — that one signals yolo being silently disabled, which genuinely
 * breaks a headless run (tool calls can't be auto-approved), so it must keep
 * surfacing as an error.
 *
 * The `Warning:` prefix is matched broadly (not per-message) because Gemini
 * CLI emits terminal-compatibility warnings in headless mode that are always
 * informational — new versions may add new ones, and a per-message whitelist
 * would break on every upgrade. Real API/auth errors never start with
 * "Warning:".
 */
function isGeminiInfoLine(line: string): boolean {
  return (
    line.startsWith('YOLO mode is enabled') ||
    line.startsWith('Ripgrep is not available') ||
    line.startsWith('Warning:') ||
    /is overriding the built-in skill\.?$/.test(line)
  );
}
