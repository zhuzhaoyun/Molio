/**
 * TurnTextCollector — accumulates text_delta fragments and tool events,
 * flushing the complete turn (text + tools snapshot) to a persistence
 * callback.
 *
 * Encapsulates the trim + empty-guard + try-catch logic that was
 * previously duplicated across emitEvent(), sendMessage(), and cancelRun().
 *
 * Tools persistence: RunManager feeds normalized tool_use / tool_result
 * events via addToolUse/addToolResult; flush() delivers a snapshot of the
 * assembled ToolEvent list alongside the turn text so the assistant message
 * can carry its own process record into messages.events_json. Snapshot +
 * clear on flush keeps multi-turn runs turn-scoped (each turn persists only
 * its own tools, not the whole run's history).
 */
export interface PersistedToolEvent {
  id: string;
  name: string;
  input: unknown;
  status: string;
  result?: string;
  isError?: boolean;
  textOffset?: number;
}

export type TurnComplete = (text: string, tools: PersistedToolEvent[], runId: string, durationMs?: number) => void;

export class TurnTextCollector {
  private buffer = '';
  // Insertion order is the tool_use order, even when results arrive out of order.
  private readonly pendingTools = new Map<string, PersistedToolEvent>();
  constructor(
    private readonly runId: string,
    private readonly callback?: TurnComplete,
    private startedAt: number | undefined = Date.now(),
  ) {}

  /** ACP may send the initial prompt after startup. Keep its original start. */
  beginTurn(): void {
    this.startedAt ??= Date.now();
  }

  /** Append a text delta fragment to the current turn buffer. */
  append(delta: string): void {
    this.buffer += delta;
  }

  /** Record a tool_use — new entry, status pending until its result lands. */
  addToolUse(ev: { id?: string; name?: string; input?: unknown }): void {
    if (!ev.id) return;
    if (this.pendingTools.has(ev.id)) return;
    this.pendingTools.set(ev.id, {
      id: ev.id,
      name: ev.name ?? 'unknown',
      input: ev.input ?? null,
      status: 'running',
    });
  }

  /**
   * Record a tool_result — fills the matching use entry (status/result/isError).
   * Orphan results (use never seen, e.g. resume-after-restart) are ignored.
   */
  addToolResult(ev: { toolUseId?: string; content?: string; isError?: boolean }): void {
    if (!ev.toolUseId) return;
    const target = this.pendingTools.get(ev.toolUseId);
    if (!target || target.status !== 'running') return;
    target.status = 'done';
    target.textOffset = this.buffer.length;
    target.result = ev.content ?? '';
    target.isError = ev.isError === true ? true : undefined;
  }

  /**
   * Flush accumulated turn data to the callback.
   *
   * - Trims whitespace
   * - Skips turns with no text AND no tools (pure noise)
   * - Delivers a snapshot of pending tools, then clears them (turn-scoped)
   * - Wraps callback in try-catch (never throws)
   * - Returns true if data was actually delivered to the callback
   *
   * Idempotent: calling flush() multiple times without intervening
   * append()/addToolUse() is safe — subsequent calls return false.
   */
  flush(): boolean {
    const durationMs = this.startedAt == null ? undefined : Date.now() - this.startedAt;
    this.startedAt = undefined;
    const text = this.buffer.trim();
    const leading = this.buffer.length - this.buffer.trimStart().length;
    this.buffer = '';
    const tools = Array.from(this.pendingTools.values());
    this.pendingTools.clear();

    if ((!text && tools.length === 0) || !this.callback) {
      return false;
    }

    // Persist only offsets, not a second copy of the answer. The client counts
    // completed tools, so delivery order (not invocation order) matters.
    for (const tool of tools) {
      if (tool.textOffset != null) tool.textOffset = Math.min(text.length, Math.max(0, tool.textOffset - leading));
    }
    try {
      this.callback(text, tools, this.runId, durationMs);
    } catch {
      // Callback error (e.g. DB write failure) — swallow silently.
      // The data has already been cleared from the buffer.
    }

    return true;
  }

  /** Discard accumulated text and tools without invoking the callback. */
  reset(): void {
    this.buffer = '';
    this.startedAt = undefined;
    this.pendingTools.clear();
  }
}
