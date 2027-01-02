import type { AgentEvent, StreamHandler, UsageInfo } from '@molio/contracts';
import { isAnswerPreviewText, MAX_ANSWER_PREVIEW_CHARS } from '@molio/contracts';
import { createJsonlParser } from './jsonl-parser.js';

interface BlockState {
  type?: string;
  name?: string;
  id?: string;
  input: string;
}

// --include-partial-messages adds a second copy of EVERY block, including
// tool arguments and reasoning. Keep using the complete assistant wrappers
// for those. Peek at only the first paragraph, never forwarding a half-card
// or filling the run's replay buffer with one event per token.
function createCardPreview(onEvent: (ev: AgentEvent) => void) {
  const limit = MAX_ANSWER_PREVIEW_CHARS + 32; // include the next fence header
  let prefix: string | undefined;
  let published: string | undefined;

  function reset() {
    prefix = published = undefined;
  }

  function observe(event: Record<string, unknown>) {
    if (event.type === 'message_start') reset();
    if (event.type === 'content_block_stop') prefix = undefined;
    if (event.type === 'content_block_start') {
      const block = event.content_block as Record<string, unknown> | undefined;
      prefix = block?.type === 'text' && !published ? '' : undefined;
    }
    if (prefix == null || event.type !== 'content_block_delta') return;
    const delta = event.delta as Record<string, unknown> | undefined;
    if (delta?.type !== 'text_delta' || typeof delta.text !== 'string') return;
    const head = prefix + delta.text.slice(0, limit - prefix.length);
    const fence = head.search(/\r?\n[ \t]*`{3}(?:openui|rule-sandbox)[ \t]*\r?\n/);
    prefix = fence < 0 && head.length < limit ? head : undefined;
    if (fence < 0) return;
    const lead = head.slice(0, fence).trimEnd();
    if (!isAnswerPreviewText(lead)) return;
    published = lead;
    onEvent({ type: 'answer_preview', text: lead });
  }

  function complete(text: string) {
    const lead = published;
    reset();
    if (!lead || !text.startsWith(lead)) {
      onEvent({ type: 'text_delta', delta: text });
    } else {
      onEvent({ type: 'text_delta', delta: lead, standalone: true });
      if (text.length > lead.length) {
        onEvent({ type: 'text_delta', delta: text.slice(lead.length), standalone: true });
      }
    }
  }
  return { observe, complete, reset };
}

/**
 * Extract a human-readable cause from an error `result` event.
 *
 * Different agents put the error text in different fields:
 * - Qwen Code:        `error: { message: string }`
 * - Claude Code 2.x:  `errors: string[]` (verified live; also `subtype`,
 *                     `api_error_status`, and `result` are top-level — there
 *                     is NO `error.message` object)
 * - some builds:      `result: string` carries the error text
 *
 * The old code only checked `error.message` and fell back to a generic
 * 'Agent returned error result', which masked the real cause (bad API key,
 * provider 4xx/5xx, max turns…) in the runtimes test button and chat.
 */
function extractResultError(obj: Record<string, unknown>): string {
  // 1. Qwen Code shape: error.message
  const err = obj['error'];
  if (typeof err === 'object' && err !== null) {
    const m = (err as Record<string, unknown>)['message'];
    if (typeof m === 'string' && m.trim()) return m;
  }
  if (typeof err === 'string' && err.trim()) return err;

  // 2. Claude Code shape: errors[]
  if (Array.isArray(obj['errors'])) {
    const parts = obj['errors'].filter(
      (e): e is string => typeof e === 'string' && e.trim() !== '',
    );
    if (parts.length > 0) return parts.join('; ');
  }

  // 3. Error text in the result string
  if (typeof obj['result'] === 'string' && obj['result'].trim()) {
    return obj['result'];
  }

  // 4. No text anywhere — surface subtype / api_error_status so the message
  //    is still diagnostic instead of a contentless generic string.
  const details: string[] = [];
  if (typeof obj['subtype'] === 'string' && obj['subtype'].trim()) {
    details.push(obj['subtype']);
  }
  if (typeof obj['api_error_status'] === 'number') {
    details.push(`api_error_status=${obj['api_error_status']}`);
  }
  return details.length > 0
    ? `Agent returned error result (${details.join(', ')})`
    : 'Agent returned error result';
}

export function createClaudeStreamHandler(
  onEvent: (ev: AgentEvent) => void,
  answerFirst?: () => boolean,
): StreamHandler {
  const preview = answerFirst && createCardPreview(onEvent);
  const blocks = new Map<string, BlockState>();
  const streamedToolUseIds = new Set<string>();
  let currentMessageId: string | null = null;
  const textStreamed = new Set<string>();
  const thinkingStreamed = new Set<string>();
  let authRetryErrorEmitted = false;

  function blockKey(index: unknown): string {
    return `${currentMessageId ?? 'anon'}:${index}`;
  }

  function handleObject(obj: Record<string, unknown>): void {
    // Claude Code retries failed API calls with exponential backoff — up to
    // 10 attempts spanning ~3 minutes — emitting one system/api_retry per
    // attempt (shape captured live from CC 2.1.116 against a 401 provider).
    // Auth failures (401/403) can NEVER succeed on retry, so fail fast with
    // an actionable message instead of letting the runtimes test button hit
    // its 30s timeout and chat sit on a silent spinner for minutes.
    // Transient statuses (429/5xx/network) only surface a 'retrying' status.
    if (obj['type'] === 'system' && obj['subtype'] === 'api_retry') {
      preview?.reset();
      const errorStatus = typeof obj['error_status'] === 'number'
        ? obj['error_status'] as number
        : undefined;
      const errorReason = typeof obj['error'] === 'string'
        ? obj['error'] as string
        : undefined;
      onEvent({
        type: 'status',
        label: 'retrying',
        retry: {
          attempt: typeof obj['attempt'] === 'number' ? obj['attempt'] as number : undefined,
          maxRetries: typeof obj['max_retries'] === 'number' ? obj['max_retries'] as number : undefined,
          delayMs: typeof obj['retry_delay_ms'] === 'number' ? obj['retry_delay_ms'] as number : undefined,
          errorStatus,
          error: errorReason,
        },
      });
      if ((errorStatus === 401 || errorStatus === 403) && !authRetryErrorEmitted) {
        authRetryErrorEmitted = true;
        onEvent({
          type: 'error',
          message: `API authentication failed (HTTP ${errorStatus}${errorReason ? `: ${errorReason}` : ''}) — the API key/token is invalid or expired; retrying will not help. Check the provider configuration (e.g. CC Switch / ANTHROPIC_AUTH_TOKEN / ANTHROPIC_BASE_URL).`,
        });
      }
      return;
    }

    if (obj['type'] === 'system' && obj['subtype'] === 'init') {
      onEvent({
        type: 'status',
        label: 'initializing',
        model: obj['model'] as string,
        // Carries the Claude Code session id → RunManager keys the transcript
        // watcher (subagent activity) on ~/.claude/projects/<slug>/<id>.jsonl.
        sessionId: typeof obj['session_id'] === 'string' ? (obj['session_id'] as string) : undefined,
      });
      return;
    }

    if (obj['type'] === 'stream_event' && typeof obj['event'] === 'object') {
      const event = obj['event'] as Record<string, unknown>;
      if (!preview) handleStreamEvent(event);
      else if (!obj['parent_tool_use_id'] && answerFirst?.()) preview.observe(event);
      return;
    }

    if (obj['type'] === 'assistant' && typeof obj['message'] === 'object') {
      const msg = obj['message'] as Record<string, unknown>;
      const msgId = typeof msg['id'] === 'string' ? msg['id'] : null;
      if (msgId) currentMessageId = msgId;

      const content = Array.isArray(msg['content']) ? msg['content'] : [];
      for (const block of content) {
        if (typeof block !== 'object' || block === null) continue;
        const b = block as Record<string, unknown>;

        if (b['type'] === 'tool_use' && typeof b['id'] === 'string') {
          if (streamedToolUseIds.has(b['id'] as string)) {
            streamedToolUseIds.delete(b['id'] as string);
            continue;
          }
          onEvent({
            type: 'tool_use',
            id: b['id'] as string,
            name: b['name'] as string,
            input: b['input'] ?? null,
          });
        } else if (b['type'] === 'text' && typeof b['text'] === 'string') {
          if (preview && !obj['parent_tool_use_id']) {
            preview.complete(b['text']);
          } else if (!textStreamed.has(msgId ?? '')) {
            onEvent({ type: 'text_delta', delta: b['text'] as string });
          }
        } else if (b['type'] === 'thinking' && typeof b['thinking'] === 'string') {
          if (!thinkingStreamed.has(msgId ?? '')) {
            onEvent({ type: 'thinking_delta', delta: b['thinking'] as string });
          }
        }
      }

      // Native partial mode can fall back to a non-streamed message with a
      // stop_reason after an interrupted block. Only result ends that turn.
      // Preserve the assistant signal for other clients such as Qwen Code.
      if (!preview && typeof msg['stop_reason'] === 'string') {
        onEvent({ type: 'turn_end', stopReason: msg['stop_reason'] as string });
      }
      return;
    }

    if (obj['type'] === 'user' && typeof obj['message'] === 'object') {
      const msg = obj['message'] as Record<string, unknown>;
      const content = Array.isArray(msg['content']) ? msg['content'] : [];
      for (const block of content) {
        if (typeof block !== 'object' || block === null) continue;
        const b = block as Record<string, unknown>;
        if (b['type'] === 'tool_result') {
          onEvent({
            type: 'tool_result',
            toolUseId: b['tool_use_id'] as string,
            content: typeof b['content'] === 'string'
              ? b['content'] as string
              : JSON.stringify(b['content']),
            isError: Boolean(b['is_error']),
          });
        }
      }
      return;
    }

    if (obj['type'] === 'result') {
      preview?.reset();
      // Handle error results — emit error event instead of usage
      if (obj['is_error'] === true) {
        onEvent({ type: 'error', message: extractResultError(obj) });
        return;
      }
      // Native streamed assistant blocks normally have a null stop_reason.
      // Without this signal the last turn's reply is never flushed (#87).
      onEvent({ type: 'turn_end', stopReason: 'end_turn' });
      onEvent({
        type: 'usage',
        usage: obj['usage'] as UsageInfo,
        costUsd: obj['total_cost_usd'] as number,
        durationMs: obj['duration_ms'] as number,
      });
      return;
    }
  }

  function handleStreamEvent(ev: Record<string, unknown>): void {
    if (ev['type'] === 'message_start') {
      const msg = typeof ev['message'] === 'object'
        ? ev['message'] as Record<string, unknown>
        : {};
      currentMessageId = typeof msg['id'] === 'string' ? msg['id'] as string : null;
      if (typeof ev['ttft_ms'] === 'number') {
        onEvent({ type: 'status', label: 'streaming', ttftMs: ev['ttft_ms'] as number });
      }
      return;
    }

    if (ev['type'] === 'content_block_start' && typeof ev['content_block'] === 'object') {
      const block = ev['content_block'] as Record<string, unknown>;
      blocks.set(blockKey(ev['index']), {
        type: block['type'] as string,
        name: block['name'] as string,
        id: block['id'] as string,
        input: '',
      });
      if (block['type'] === 'thinking') {
        onEvent({ type: 'thinking_start' });
      }
      return;
    }

    if (ev['type'] === 'content_block_delta' && typeof ev['delta'] === 'object') {
      const delta = ev['delta'] as Record<string, unknown>;
      const state = blocks.get(blockKey(ev['index']));

      if (delta['type'] === 'text_delta' && typeof delta['text'] === 'string') {
        if (currentMessageId) textStreamed.add(currentMessageId);
        onEvent({ type: 'text_delta', delta: delta['text'] as string });
        return;
      }
      if (delta['type'] === 'thinking_delta' && typeof delta['thinking'] === 'string') {
        if (currentMessageId) thinkingStreamed.add(currentMessageId);
        onEvent({ type: 'thinking_delta', delta: delta['thinking'] as string });
        return;
      }
      if (delta['type'] === 'input_json_delta'
        && typeof delta['partial_json'] === 'string'
        && state) {
        state.input += delta['partial_json'] as string;
        return;
      }
    }

    if (ev['type'] === 'content_block_stop') {
      const state = blocks.get(blockKey(ev['index']));
      if (state?.type === 'tool_use' && state.id && state.input.trim()) {
        try {
          onEvent({
            type: 'tool_use',
            id: state.id,
            name: state.name ?? '',
            input: JSON.parse(state.input),
          });
          streamedToolUseIds.add(state.id);
        } catch {
          // Malformed JSON -- let the assistant wrapper handle it
        }
      }
      blocks.delete(blockKey(ev['index']));
      return;
    }
  }

  return createJsonlParser((line) => {
    try {
      handleObject(JSON.parse(line));
    } catch {
      onEvent({ type: 'raw', line });
    }
  });
}
