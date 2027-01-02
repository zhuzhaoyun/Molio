import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { AgentEvent } from '@molio/contracts';
import { createClaudeStreamHandler } from '../../src/core/streams/claude-stream.js';

/**
 * Tests for Claude stream handler — parses Claude Code CLI JSONL output.
 * Each test feeds JSONL lines via handler.feed() and collects emitted events.
 */

function collectEvents(): { events: AgentEvent[]; onEvent: (ev: AgentEvent) => void } {
  const events: AgentEvent[] = [];
  return { events, onEvent: (ev: AgentEvent) => events.push(ev) };
}

function feedLines(handler: { feed: (chunk: string) => void }, ...lines: string[]): void {
  handler.feed(lines.join('\n') + '\n');
}

describe('Claude Code card delivery', () => {
  function session() {
    const { events, onEvent } = collectEvents();
    const handler = createClaudeStreamHandler(onEvent, () => true);
    function send(frame: object) { feedLines(handler, JSON.stringify(frame)); }
    function stream(event: object) { send({ type: 'stream_event', event }); }
    function start() {
      stream({ type: 'message_start', message: { id: 'm' } });
      stream({ type: 'content_block_start', index: 0, content_block: { type: 'text' } });
    }
    function chunk(text: string) {
      stream({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } });
    }
    function complete(text: string) {
      send({ type: 'assistant', message: { id: 'm', content: [{ type: 'text', text }] } });
      stream({ type: 'content_block_stop', index: 0 });
      send({ type: 'result' });
    }
    return { send, stream, start, chunk, complete, events };
  }

  it('shows the conclusion only once the card opener is unambiguous, keeping the original bytes', () => {
    const { events, start, chunk, complete } = session();
    const lead = '**同样的路程，速度翻倍，用时减半。**';
    for (const kind of ['openui', 'rule-sandbox']) {
      events.length = 0;
      start();
      const opener = '\r\n\r\n```' + kind;
      for (const char of lead + opener) chunk(char);
      assert.equal(events.length, 0);
      chunk('\r\n');
      assert.deepEqual(events, [{ type: 'answer_preview', text: lead }]);
      chunk('内容');
      assert.equal(events.length, 1, 'no partial protocol text in the work log');
      chunk('\n```');
      const rest = opener + '\r\n内容\n```';
      complete(lead + rest);
      assert.deepEqual(events.filter(e => e.type === 'text_delta'), [
        { type: 'text_delta', delta: lead, standalone: true },
        { type: 'text_delta', delta: rest, standalone: true },
      ]);
      assert.equal(events.filter(e => e.type === 'turn_end').length, 1);
    }
  });

  it('a native retry after an interrupted card commits only the replacement answer', () => {
    const { events, start, chunk, stream, send, complete } = session();
    const card = '\n\n```openui\nroot = Col([])\n```';
    start();
    chunk('第一遍。' + card.slice(0, -6));
    stream({ type: 'content_block_stop', index: 0 });
    stream({ type: 'message_stop' });
    send({ type: 'system', subtype: 'api_retry', attempt: 1 });
    start();
    chunk('新结论。' + card);
    complete('新结论。' + card);
    const text = events.filter(e => e.type === 'text_delta').map(e => e.delta).join('');
    assert.equal(text, '新结论。' + card);
    assert.equal(events.filter(e => e.type === 'turn_end').length, 1);
  });

  it('a non-streaming fallback waits for the authoritative result and ends the turn only once', () => {
    const { events, start, chunk, stream, send } = session();
    start();
    chunk('未完成的初稿。\n\n```openui\nroot = ');
    stream({ type: 'content_block_stop', index: 0 });
    stream({ type: 'message_stop' });
    // Native Claude Code may recover with a complete message carrying
    // stop_reason, without an intervening api_retry or message_start.
    send({ type: 'assistant', message: { id: 'new', content: [{ type: 'text', text: '完整答复。' }], stop_reason: 'end_turn' } });
    assert.equal(events.filter(e => e.type === 'turn_end').length, 0);
    send({ type: 'result' });
    assert.equal(events.filter(e => e.type === 'turn_end').length, 1);
    assert.deepEqual(events.filter(e => e.type === 'text_delta'), [{ type: 'text_delta', delta: '完整答复。' }]);
  });

  it('preserves ordinary replies, quizzes and code without announcing a card', () => {
    for (const text of ['回答。\n\n后续段落。', '题目\n```quiz\n{}', '示例\n```openui-example\n...',
      '```openui\nroot = Col([])', '示例\n```js\n```rule-sandbox\n{}', '字'.repeat(513) + '\n```openui\n..']) {
      const { start, chunk, complete, events } = session();
      start();
      chunk(text);
      assert.equal(events.length, 0);
      complete(text);
      assert.deepEqual(events.filter(e => e.type === 'text_delta'), [{ type: 'text_delta', delta: text }]);
    }
  });

  it('handles the native assistant tool wrapper before block_stop without duplicating Read', () => {
    const { stream, send, events } = session();
    const tool = { type: 'tool_use', id: 'read', name: 'Read', input: { file_path: 'test.md' } };
    stream({ type: 'message_start', message: { id: 'r' } });
    stream({ type: 'content_block_start', index: 0, content_block: { ...tool, input: {} } });
    stream({ type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: JSON.stringify(tool.input) } });
    send({ type: 'assistant', message: { id: 'r', content: [tool] } });
    stream({ type: 'content_block_stop', index: 0 });
    assert.deepEqual(events, [tool]);
  });
});

describe('Claude stream handler', () => {
  describe('system init event', () => {
    it('should emit status event with model on system/init', () => {
      const { events, onEvent } = collectEvents();
      const handler = createClaudeStreamHandler(onEvent);

      feedLines(handler, JSON.stringify({
        type: 'system',
        subtype: 'init',
        model: 'claude-sonnet-4-20250514',
      }));

      assert.equal(events.length, 1);
      assert.equal(events[0]!.type, 'status');
      if (events[0]!.type === 'status') {
        assert.equal(events[0]!.label, 'initializing');
        assert.equal(events[0]!.model, 'claude-sonnet-4-20250514');
      }
    });
  });

  describe('stream_event: message_start', () => {
    it('should emit streaming status with ttftMs', () => {
      const { events, onEvent } = collectEvents();
      const handler = createClaudeStreamHandler(onEvent);

      feedLines(handler, JSON.stringify({
        type: 'stream_event',
        event: {
          type: 'message_start',
          message: { id: 'msg_001' },
          ttft_ms: 142,
        },
      }));

      assert.equal(events.length, 1);
      assert.equal(events[0]!.type, 'status');
      if (events[0]!.type === 'status') {
        assert.equal(events[0]!.label, 'streaming');
        assert.equal(events[0]!.ttftMs, 142);
      }
    });
  });

  describe('stream_event: text streaming', () => {
    it('should emit text_delta for content_block_delta with text_delta', () => {
      const { events, onEvent } = collectEvents();
      const handler = createClaudeStreamHandler(onEvent);

      // Set up message context
      feedLines(handler, JSON.stringify({
        type: 'stream_event',
        event: { type: 'message_start', message: { id: 'msg_002' } },
      }));

      // Start content block
      feedLines(handler, JSON.stringify({
        type: 'stream_event',
        event: {
          type: 'content_block_start',
          index: 0,
          content_block: { type: 'text', text: '' },
        },
      }));

      // Text delta
      feedLines(handler, JSON.stringify({
        type: 'stream_event',
        event: {
          type: 'content_block_delta',
          index: 0,
          delta: { type: 'text_delta', text: 'Hello, world!' },
        },
      }));

      // Should have: status (message_start) + text_delta
      const textEvents = events.filter((e) => e.type === 'text_delta');
      assert.equal(textEvents.length, 1);
      if (textEvents[0]!.type === 'text_delta') {
        assert.equal(textEvents[0]!.delta, 'Hello, world!');
      }
    });

    it('should mark messageId as text-streamed to avoid duplicate in assistant block', () => {
      const { events, onEvent } = collectEvents();
      const handler = createClaudeStreamHandler(onEvent);

      // Stream the text via content_block_delta
      feedLines(handler, JSON.stringify({
        type: 'stream_event',
        event: { type: 'message_start', message: { id: 'msg_003' } },
      }));
      feedLines(handler, JSON.stringify({
        type: 'stream_event',
        event: {
          type: 'content_block_delta',
          index: 0,
          delta: { type: 'text_delta', text: 'Streamed text' },
        },
      }));

      // Now the full assistant message arrives with the same text
      feedLines(handler, JSON.stringify({
        type: 'assistant',
        message: {
          id: 'msg_003',
          content: [{ type: 'text', text: 'Streamed text' }],
          stop_reason: 'end_turn',
        },
      }));

      // Should NOT have a duplicate text_delta from the assistant block
      const textEvents = events.filter((e) => e.type === 'text_delta');
      assert.equal(textEvents.length, 1);
    });
  });

  describe('stream_event: thinking streaming', () => {
    it('should emit thinking_start then thinking_delta', () => {
      const { events, onEvent } = collectEvents();
      const handler = createClaudeStreamHandler(onEvent);

      feedLines(handler, JSON.stringify({
        type: 'stream_event',
        event: { type: 'message_start', message: { id: 'msg_004' } },
      }));
      feedLines(handler, JSON.stringify({
        type: 'stream_event',
        event: {
          type: 'content_block_start',
          index: 0,
          content_block: { type: 'thinking' },
        },
      }));
      feedLines(handler, JSON.stringify({
        type: 'stream_event',
        event: {
          type: 'content_block_delta',
          index: 0,
          delta: { type: 'thinking_delta', thinking: 'Let me think...' },
        },
      }));

      const thinkingStart = events.find((e) => e.type === 'thinking_start');
      assert.ok(thinkingStart);

      const thinkingDeltas = events.filter((e) => e.type === 'thinking_delta');
      assert.equal(thinkingDeltas.length, 1);
      if (thinkingDeltas[0]!.type === 'thinking_delta') {
        assert.equal(thinkingDeltas[0]!.delta, 'Let me think...');
      }
    });
  });

  describe('stream_event: tool_use via content_block_stop', () => {
    it('should emit tool_use with parsed JSON input on content_block_stop', () => {
      const { events, onEvent } = collectEvents();
      const handler = createClaudeStreamHandler(onEvent);

      feedLines(handler, JSON.stringify({
        type: 'stream_event',
        event: { type: 'message_start', message: { id: 'msg_005' } },
      }));
      feedLines(handler, JSON.stringify({
        type: 'stream_event',
        event: {
          type: 'content_block_start',
          index: 1,
          content_block: { type: 'tool_use', id: 'toolu_001', name: 'Read' },
        },
      }));
      // Stream partial JSON input
      feedLines(handler, JSON.stringify({
        type: 'stream_event',
        event: {
          type: 'content_block_delta',
          index: 1,
          delta: { type: 'input_json_delta', partial_json: '{"file_path":"' },
        },
      }));
      feedLines(handler, JSON.stringify({
        type: 'stream_event',
        event: {
          type: 'content_block_delta',
          index: 1,
          delta: { type: 'input_json_delta', partial_json: '/src/main.ts"}' },
        },
      }));
      // Close the block
      feedLines(handler, JSON.stringify({
        type: 'stream_event',
        event: { type: 'content_block_stop', index: 1 },
      }));

      const toolUseEvents = events.filter((e) => e.type === 'tool_use');
      assert.equal(toolUseEvents.length, 1);
      if (toolUseEvents[0]!.type === 'tool_use') {
        assert.equal(toolUseEvents[0]!.id, 'toolu_001');
        assert.equal(toolUseEvents[0]!.name, 'Read');
        assert.deepEqual(toolUseEvents[0]!.input, { file_path: '/src/main.ts' });
      }
    });

    it('should not emit tool_use if JSON input is malformed', () => {
      const { events, onEvent } = collectEvents();
      const handler = createClaudeStreamHandler(onEvent);

      feedLines(handler, JSON.stringify({
        type: 'stream_event',
        event: { type: 'message_start', message: { id: 'msg_006' } },
      }));
      feedLines(handler, JSON.stringify({
        type: 'stream_event',
        event: {
          type: 'content_block_start',
          index: 0,
          content_block: { type: 'tool_use', id: 'toolu_002', name: 'Bash' },
        },
      }));
      feedLines(handler, JSON.stringify({
        type: 'stream_event',
        event: {
          type: 'content_block_delta',
          index: 0,
          delta: { type: 'input_json_delta', partial_json: '{invalid json}' },
        },
      }));
      feedLines(handler, JSON.stringify({
        type: 'stream_event',
        event: { type: 'content_block_stop', index: 0 },
      }));

      const toolUseEvents = events.filter((e) => e.type === 'tool_use');
      assert.equal(toolUseEvents.length, 0);
    });
  });

  describe('assistant message block', () => {
    it('should emit turn_end on stop_reason', () => {
      const { events, onEvent } = collectEvents();
      const handler = createClaudeStreamHandler(onEvent);

      feedLines(handler, JSON.stringify({
        type: 'assistant',
        message: {
          id: 'msg_010',
          content: [],
          stop_reason: 'end_turn',
        },
      }));

      const turnEnd = events.find((e) => e.type === 'turn_end');
      assert.ok(turnEnd);
      if (turnEnd!.type === 'turn_end') {
        assert.equal(turnEnd!.stopReason, 'end_turn');
      }
    });

    it('should emit turn_end with tool_use stop_reason', () => {
      const { events, onEvent } = collectEvents();
      const handler = createClaudeStreamHandler(onEvent);

      feedLines(handler, JSON.stringify({
        type: 'assistant',
        message: {
          id: 'msg_011',
          content: [],
          stop_reason: 'tool_use',
        },
      }));

      const turnEnd = events.find((e) => e.type === 'turn_end');
      assert.ok(turnEnd);
      if (turnEnd!.type === 'turn_end') {
        assert.equal(turnEnd!.stopReason, 'tool_use');
      }
    });

    it('should emit tool_use for non-streamed tool blocks', () => {
      const { events, onEvent } = collectEvents();
      const handler = createClaudeStreamHandler(onEvent);

      feedLines(handler, JSON.stringify({
        type: 'assistant',
        message: {
          id: 'msg_012',
          content: [
            { type: 'tool_use', id: 'toolu_010', name: 'Write', input: { file: 'test.ts' } },
          ],
          stop_reason: 'tool_use',
        },
      }));

      const toolUseEvents = events.filter((e) => e.type === 'tool_use');
      assert.equal(toolUseEvents.length, 1);
      if (toolUseEvents[0]!.type === 'tool_use') {
        assert.equal(toolUseEvents[0]!.id, 'toolu_010');
        assert.equal(toolUseEvents[0]!.name, 'Write');
      }
    });

    it('should deduplicate tool_use already emitted from stream', () => {
      const { events, onEvent } = collectEvents();
      const handler = createClaudeStreamHandler(onEvent);

      // First: stream the tool_use (which emits tool_use event + adds to streamedToolUseIds)
      feedLines(handler, JSON.stringify({
        type: 'stream_event',
        event: { type: 'message_start', message: { id: 'msg_013' } },
      }));
      feedLines(handler, JSON.stringify({
        type: 'stream_event',
        event: {
          type: 'content_block_start',
          index: 0,
          content_block: { type: 'tool_use', id: 'toolu_020', name: 'Edit' },
        },
      }));
      feedLines(handler, JSON.stringify({
        type: 'stream_event',
        event: {
          type: 'content_block_delta',
          index: 0,
          delta: { type: 'input_json_delta', partial_json: '{"file":"a.ts"}' },
        },
      }));
      feedLines(handler, JSON.stringify({
        type: 'stream_event',
        event: { type: 'content_block_stop', index: 0 },
      }));

      // Then: the full assistant message arrives with the same tool_use
      feedLines(handler, JSON.stringify({
        type: 'assistant',
        message: {
          id: 'msg_013',
          content: [
            { type: 'tool_use', id: 'toolu_020', name: 'Edit', input: { file: 'a.ts' } },
          ],
          stop_reason: 'tool_use',
        },
      }));

      // Should only have one tool_use event (from stream), not duplicated
      const toolUseEvents = events.filter((e) => e.type === 'tool_use');
      assert.equal(toolUseEvents.length, 1);
    });
  });

  describe('user message with tool_result', () => {
    it('should emit tool_result event', () => {
      const { events, onEvent } = collectEvents();
      const handler = createClaudeStreamHandler(onEvent);

      feedLines(handler, JSON.stringify({
        type: 'user',
        message: {
          content: [
            { type: 'tool_result', tool_use_id: 'toolu_030', content: 'File contents...', is_error: false },
          ],
        },
      }));

      const toolResults = events.filter((e) => e.type === 'tool_result');
      assert.equal(toolResults.length, 1);
      if (toolResults[0]!.type === 'tool_result') {
        assert.equal(toolResults[0]!.toolUseId, 'toolu_030');
        assert.equal(toolResults[0]!.content, 'File contents...');
        assert.equal(toolResults[0]!.isError, false);
      }
    });

    it('should emit tool_result with isError=true', () => {
      const { events, onEvent } = collectEvents();
      const handler = createClaudeStreamHandler(onEvent);

      feedLines(handler, JSON.stringify({
        type: 'user',
        message: {
          content: [
            { type: 'tool_result', tool_use_id: 'toolu_031', content: 'Error: file not found', is_error: true },
          ],
        },
      }));

      const toolResults = events.filter((e) => e.type === 'tool_result');
      assert.equal(toolResults.length, 1);
      if (toolResults[0]!.type === 'tool_result') {
        assert.equal(toolResults[0]!.isError, true);
      }
    });
  });

  describe('result event (usage)', () => {
    it('should emit usage event with cost and duration', () => {
      const { events, onEvent } = collectEvents();
      const handler = createClaudeStreamHandler(onEvent);

      feedLines(handler, JSON.stringify({
        type: 'result',
        usage: { input_tokens: 1500, output_tokens: 300 },
        total_cost_usd: 0.0042,
        duration_ms: 3200,
      }));

      const usageEvents = events.filter((e) => e.type === 'usage');
      assert.equal(usageEvents.length, 1);
      if (usageEvents[0]!.type === 'usage') {
        assert.deepEqual(usageEvents[0]!.usage, { input_tokens: 1500, output_tokens: 300 });
        assert.equal(usageEvents[0]!.costUsd, 0.0042);
        assert.equal(usageEvents[0]!.durationMs, 3200);
      }
    });

    it('should emit error event when result has is_error=true', () => {
      const { events, onEvent } = collectEvents();
      const handler = createClaudeStreamHandler(onEvent);

      // Qwen Code outputs this when auth is not configured
      feedLines(handler, JSON.stringify({
        type: 'result',
        subtype: 'error_during_execution',
        is_error: true,
        duration_ms: 0,
        duration_api_ms: 0,
        num_turns: 0,
        usage: { input_tokens: 0, output_tokens: 0 },
        error: { message: 'No auth type is selected. Please configure an auth type.' },
      }));

      const errorEvents = events.filter((e) => e.type === 'error');
      assert.equal(errorEvents.length, 1);
      if (errorEvents[0]!.type === 'error') {
        assert.equal(errorEvents[0]!.message, 'No auth type is selected. Please configure an auth type.');
      }

      // Should NOT emit a usage event for error results
      const usageEvents = events.filter((e) => e.type === 'usage');
      assert.equal(usageEvents.length, 0);
    });

    it('should emit generic error message when is_error=true but no error.message', () => {
      const { events, onEvent } = collectEvents();
      const handler = createClaudeStreamHandler(onEvent);

      feedLines(handler, JSON.stringify({
        type: 'result',
        is_error: true,
        usage: { input_tokens: 0, output_tokens: 0 },
      }));

      const errorEvents = events.filter((e) => e.type === 'error');
      assert.equal(errorEvents.length, 1);
      if (errorEvents[0]!.type === 'error') {
        assert.equal(errorEvents[0]!.message, 'Agent returned error result');
      }
    });

    // Bug: real Claude Code error results do NOT carry `error.message` (that is
    // Qwen Code's shape). Claude Code puts the cause in `errors: string[]` /
    // `result` / `subtype` / `api_error_status`. The old code fell through to
    // the generic 'Agent returned error result', masking the real cause in the
    // runtimes test button and chat (e.g. "Invalid API key", provider 4xx/5xx).
    it('should surface errors[] from real Claude Code error_during_execution result', () => {
      const { events, onEvent } = collectEvents();
      const handler = createClaudeStreamHandler(onEvent);

      // Shape verified against real Claude Code 2.1.x stream-json output:
      // top-level subtype/result/api_error_status, no error.message object.
      feedLines(handler, JSON.stringify({
        type: 'result',
        subtype: 'error_during_execution',
        is_error: true,
        api_error_status: 401,
        duration_ms: 1200,
        num_turns: 1,
        errors: ['API Error: 401 {"error":{"type":"authentication_error","message":"invalid x-api-key"}}'],
        session_id: 'abc-123',
        usage: { input_tokens: 0, output_tokens: 0 },
      }));

      const errorEvents = events.filter((e) => e.type === 'error');
      assert.equal(errorEvents.length, 1);
      if (errorEvents[0]!.type === 'error') {
        assert.match(errorEvents[0]!.message, /authentication_error|invalid x-api-key/);
        assert.ok(!errorEvents[0]!.message.includes('Agent returned error result'));
      }
    });

    it('should fall back to result string when errors[] absent on error result', () => {
      const { events, onEvent } = collectEvents();
      const handler = createClaudeStreamHandler(onEvent);

      feedLines(handler, JSON.stringify({
        type: 'result',
        subtype: 'error_during_execution',
        is_error: true,
        result: 'API Error: Request was aborted.',
        usage: { input_tokens: 0, output_tokens: 0 },
      }));

      const errorEvents = events.filter((e) => e.type === 'error');
      assert.equal(errorEvents.length, 1);
      if (errorEvents[0]!.type === 'error') {
        assert.equal(errorEvents[0]!.message, 'API Error: Request was aborted.');
      }
    });

    // Bug (user report): expired GLM token → Claude Code retries the 401 with
    // exponential backoff (10 attempts, ~3 min) emitting system/api_retry
    // events, no result event — the runtimes test button just hit its 30s
    // timeout ("Test timed out after 30s") and chat showed a silent spinner.
    // Shape below captured live from Claude Code 2.1.116.
    it('should fail fast with auth error on system/api_retry 401', () => {
      const { events, onEvent } = collectEvents();
      const handler = createClaudeStreamHandler(onEvent);

      feedLines(handler, JSON.stringify({
        type: 'system',
        subtype: 'api_retry',
        attempt: 1,
        max_retries: 10,
        retry_delay_ms: 514.8312331673899,
        error_status: 401,
        error: 'authentication_failed',
        session_id: '45e728e5-0031-472a-aa0e-569382314d23',
      }));

      const statusEvents = events.filter((e) => e.type === 'status');
      assert.equal(statusEvents.length, 1);
      if (statusEvents[0]!.type === 'status') {
        assert.equal(statusEvents[0]!.label, 'retrying');
        assert.equal(statusEvents[0]!.retry?.errorStatus, 401);
        assert.equal(statusEvents[0]!.retry?.error, 'authentication_failed');
        assert.equal(statusEvents[0]!.retry?.attempt, 1);
        assert.equal(statusEvents[0]!.retry?.maxRetries, 10);
      }

      const errorEvents = events.filter((e) => e.type === 'error');
      assert.equal(errorEvents.length, 1, 'auth failures must fail fast, not retry');
      if (errorEvents[0]!.type === 'error') {
        assert.match(errorEvents[0]!.message, /authentication failed/i);
        assert.match(errorEvents[0]!.message, /401/);
        assert.match(errorEvents[0]!.message, /invalid or expired/i);
      }
    });

    it('should emit the auth error only once across repeated 401 retries', () => {
      const { events, onEvent } = collectEvents();
      const handler = createClaudeStreamHandler(onEvent);

      for (const attempt of [1, 2, 3]) {
        feedLines(handler, JSON.stringify({
          type: 'system',
          subtype: 'api_retry',
          attempt,
          max_retries: 10,
          retry_delay_ms: 500 * attempt,
          error_status: 401,
          error: 'authentication_failed',
        }));
      }

      assert.equal(events.filter((e) => e.type === 'error').length, 1);
      assert.equal(events.filter((e) => e.type === 'status').length, 3);
    });

    it('should emit retrying status without error for transient 429/5xx retries', () => {
      const { events, onEvent } = collectEvents();
      const handler = createClaudeStreamHandler(onEvent);

      feedLines(handler, JSON.stringify({
        type: 'system',
        subtype: 'api_retry',
        attempt: 2,
        max_retries: 10,
        retry_delay_ms: 1049.5,
        error_status: 429,
        error: 'rate_limit_exceeded',
      }));

      const statusEvents = events.filter((e) => e.type === 'status');
      assert.equal(statusEvents.length, 1);
      if (statusEvents[0]!.type === 'status') {
        assert.equal(statusEvents[0]!.label, 'retrying');
        assert.equal(statusEvents[0]!.retry?.errorStatus, 429);
      }
      // Transient errors may recover on retry — must NOT fail the run.
      assert.equal(events.filter((e) => e.type === 'error').length, 0);
    });

    it('should include subtype and api_error_status when no error text is present', () => {
      const { events, onEvent } = collectEvents();
      const handler = createClaudeStreamHandler(onEvent);

      feedLines(handler, JSON.stringify({
        type: 'result',
        subtype: 'error_max_turns',
        is_error: true,
        api_error_status: null,
        usage: { input_tokens: 0, output_tokens: 0 },
      }));

      const errorEvents = events.filter((e) => e.type === 'error');
      assert.equal(errorEvents.length, 1);
      if (errorEvents[0]!.type === 'error') {
        assert.match(errorEvents[0]!.message, /error_max_turns/);
      }
    });

    it('should emit turn_end when result arrives without prior stop_reason (Qwen fix)', () => {
      // Bug: Qwen Code assistant messages lack stop_reason, so turn_end was never
      // emitted. Messages stayed in "streaming" state forever in the frontend.
      // Fix: emit turn_end when result arrives if no turn_end was emitted yet.
      const { events, onEvent } = collectEvents();
      const handler = createClaudeStreamHandler(onEvent);

      // Simulate Qwen output: assistant message WITHOUT stop_reason
      feedLines(handler, JSON.stringify({
        type: 'assistant',
        message: {
          id: 'msg_qwen_001',
          content: [{ type: 'text', text: 'Here is my answer.' }],
          // Note: no stop_reason field — this is what Qwen produces
        },
      }));

      // Then result arrives (normal completion)
      feedLines(handler, JSON.stringify({
        type: 'result',
        usage: { input_tokens: 50, output_tokens: 10 },
        total_cost_usd: 0.001,
        duration_ms: 800,
      }));

      // Should have emitted turn_end before the usage event
      const turnEnds = events.filter((e) => e.type === 'turn_end');
      assert.equal(turnEnds.length, 1, 'should emit exactly one turn_end');
      if (turnEnds[0]!.type === 'turn_end') {
        assert.equal(turnEnds[0]!.stopReason, 'end_turn');
      }

      // usage event should still be emitted after turn_end
      const usageEvents = events.filter((e) => e.type === 'usage');
      assert.equal(usageEvents.length, 1);
    });

    it('emits turn_end from both assistant block and result (duplicates are harmless)', () => {
      // When an assistant message carries stop_reason, turn_end is emitted
      // from the assistant branch. The `result` event ALSO emits turn_end
      // unconditionally — `result` is the terminal turn signal and must always
      // fire it (real Claude Code has stop_reason: null on assistant blocks, so
      // without the result emission the last turn's reply is never flushed —
      // issue #87). A duplicate turn_end is safe: every downstream consumer
      // (RunManager.flush, frontend streaming=false, weixin finish() guard) is
      // idempotent.
      const { events, onEvent } = collectEvents();
      const handler = createClaudeStreamHandler(onEvent);

      feedLines(handler, JSON.stringify({
        type: 'assistant',
        message: {
          id: 'msg_claude_001',
          content: [{ type: 'text', text: 'Answer.' }],
          stop_reason: 'end_turn',
        },
      }));

      feedLines(handler, JSON.stringify({
        type: 'result',
        usage: { input_tokens: 100, output_tokens: 10 },
        total_cost_usd: 0.001,
        duration_ms: 1000,
      }));

      // Both turn_end events are emitted: one from the assistant block, one
      // from the result terminal signal.
      const turnEnds = events.filter((e) => e.type === 'turn_end');
      assert.equal(turnEnds.length, 2, 'assistant block and result each emit turn_end');
      assert.equal(turnEnds[0]!.stopReason, 'end_turn');
      assert.equal(turnEnds[1]!.stopReason, 'end_turn');
    });
  });

  describe('invalid JSON handling', () => {
    it('should emit raw event for non-JSON lines', () => {
      const { events, onEvent } = collectEvents();
      const handler = createClaudeStreamHandler(onEvent);

      feedLines(handler, 'this is not json');

      const rawEvents = events.filter((e) => e.type === 'raw');
      assert.equal(rawEvents.length, 1);
      if (rawEvents[0]!.type === 'raw') {
        assert.equal(rawEvents[0]!.line, 'this is not json');
      }
    });
  });

  describe('multi-turn event passthrough', () => {
    // The parser emits ALL events without suppression. Idle greeting
    // filtering is handled at the frontend (useChat.ts) via the
    // streaming: false guard — once a message finishes (turn_end with
    // non-tool_use stopReason), further content events are ignored.

    it('should emit all assistant text blocks including post-turn messages', () => {
      const { events, onEvent } = collectEvents();
      const handler = createClaudeStreamHandler(onEvent);

      // First turn: normal response
      feedLines(handler, JSON.stringify({
        type: 'assistant',
        message: {
          id: 'msg_200',
          content: [{ type: 'text', text: 'Task completed.' }],
          stop_reason: 'end_turn',
        },
      }));

      // CLI idle greeting — parser emits it; frontend will filter
      feedLines(handler, JSON.stringify({
        type: 'assistant',
        message: {
          id: 'msg_201',
          content: [{ type: 'text', text: "Hello! I'm ready to help." }],
        },
      }));

      const textEvents = events.filter((e) => e.type === 'text_delta');
      assert.equal(textEvents.length, 2);
    });

    it('should emit all stream_event text including post-turn messages', () => {
      const { events, onEvent } = collectEvents();
      const handler = createClaudeStreamHandler(onEvent);

      // First turn completes
      feedLines(handler, JSON.stringify({
        type: 'assistant',
        message: {
          id: 'msg_210',
          content: [{ type: 'text', text: 'Done.' }],
          stop_reason: 'end_turn',
        },
      }));

      // CLI outputs idle stream events — parser emits them
      feedLines(handler, JSON.stringify({
        type: 'stream_event',
        event: { type: 'message_start', message: { id: 'msg_211' } },
      }));
      feedLines(handler, JSON.stringify({
        type: 'stream_event',
        event: {
          type: 'content_block_delta',
          index: 0,
          delta: { type: 'text_delta', text: 'Hello! I\'m ready to help.' },
        },
      }));

      const textEvents = events.filter((e) => e.type === 'text_delta');
      assert.equal(textEvents.length, 2);
    });

    it('should emit text from all turns in a multi-turn conversation', () => {
      const { events, onEvent } = collectEvents();
      const handler = createClaudeStreamHandler(onEvent);

      // First turn
      feedLines(handler, JSON.stringify({
        type: 'assistant',
        message: {
          id: 'msg_220',
          content: [{ type: 'text', text: 'First response.' }],
          stop_reason: 'end_turn',
        },
      }));

      // User sends follow-up
      feedLines(handler, JSON.stringify({
        type: 'user',
        message: {
          content: [{ type: 'text', text: 'Follow-up question' }],
        },
      }));

      // Second turn response
      feedLines(handler, JSON.stringify({
        type: 'assistant',
        message: {
          id: 'msg_222',
          content: [{ type: 'text', text: 'Second response.' }],
          stop_reason: 'end_turn',
        },
      }));

      const textEvents = events.filter((e) => e.type === 'text_delta');
      assert.equal(textEvents.length, 2);
      if (textEvents[0]!.type === 'text_delta') {
        assert.equal(textEvents[0]!.delta, 'First response.');
      }
      if (textEvents[1]!.type === 'text_delta') {
        assert.equal(textEvents[1]!.delta, 'Second response.');
      }
    });

    it('should emit all text when stop_reason is tool_use then end_turn', () => {
      const { events, onEvent } = collectEvents();
      const handler = createClaudeStreamHandler(onEvent);

      // Turn ends with tool_use (agent wants to call a tool, not done)
      feedLines(handler, JSON.stringify({
        type: 'assistant',
        message: {
          id: 'msg_230',
          content: [{ type: 'text', text: 'Let me read the file.' }],
          stop_reason: 'tool_use',
        },
      }));

      // Tool result comes back
      feedLines(handler, JSON.stringify({
        type: 'user',
        message: {
          content: [{ type: 'tool_result', tool_use_id: 'toolu_050', content: 'file contents', is_error: false }],
        },
      }));

      // Agent continues
      feedLines(handler, JSON.stringify({
        type: 'assistant',
        message: {
          id: 'msg_231',
          content: [{ type: 'text', text: 'Here is what I found.' }],
          stop_reason: 'end_turn',
        },
      }));

      const textEvents = events.filter((e) => e.type === 'text_delta');
      assert.equal(textEvents.length, 2);

      // Verify turn_end events have correct stopReasons
      const turnEnds = events.filter((e) => e.type === 'turn_end');
      assert.equal(turnEnds.length, 2);
      if (turnEnds[0]!.type === 'turn_end') assert.equal(turnEnds[0]!.stopReason, 'tool_use');
      if (turnEnds[1]!.type === 'turn_end') assert.equal(turnEnds[1]!.stopReason, 'end_turn');
    });
  });

  describe('multi-turn conversation flow', () => {
    it('should handle a complete init → stream → result flow', () => {
      const { events, onEvent } = collectEvents();
      const handler = createClaudeStreamHandler(onEvent);

      feedLines(
        handler,
        // Init
        JSON.stringify({ type: 'system', subtype: 'init', model: 'claude-sonnet-4-20250514' }),
        // Message start
        JSON.stringify({
          type: 'stream_event',
          event: { type: 'message_start', message: { id: 'msg_100' }, ttft_ms: 200 },
        }),
        // Text delta
        JSON.stringify({
          type: 'stream_event',
          event: {
            type: 'content_block_delta',
            index: 0,
            delta: { type: 'text_delta', text: 'The answer is 42.' },
          },
        }),
        // Full assistant message
        JSON.stringify({
          type: 'assistant',
          message: {
            id: 'msg_100',
            content: [{ type: 'text', text: 'The answer is 42.' }],
            stop_reason: 'end_turn',
          },
        }),
        // Result
        JSON.stringify({
          type: 'result',
          usage: { input_tokens: 100, output_tokens: 10 },
          total_cost_usd: 0.001,
          duration_ms: 1500,
        }),
      );

      // Verify event sequence
      assert.equal(events[0]!.type, 'status'); // init
      assert.equal(events[1]!.type, 'status'); // streaming
      assert.equal(events[2]!.type, 'text_delta'); // streamed text
      // No duplicate text_delta from assistant block
      assert.equal(events[3]!.type, 'turn_end'); // from assistant block (stop_reason present)
      assert.equal(events[4]!.type, 'turn_end'); // from result terminal signal (always emitted)
      assert.equal(events[5]!.type, 'usage');
    });
  });
});
