import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  classifyStderr,
  createStderrBuffer,
  appendStderrBuffer,
  snapshotStderrLines,
  formatStderrError,
  hasFatalStderr,
  isFatalStderrLine,
  isUnrecoverableAuthOrCliStderrLine,
  redactSecrets,
  StderrLineBuffer,
  STDERR_HEAD_LINES,
  STDERR_TAIL_LINES,
  MAX_STDERR_ERROR_CHARS,
} from '../../src/core/runtimes/stderr.js';

const CUSTOMER_LINE =
  '[claude-code:unrecognized_model] {"model":"deepseek-v4-pro","query_source":"sdk"}';

it('only demotes the known Codex effort and analytics warnings, even with split color codes', () => {
  const lines = new StderrLineBuffer('codex');
  const warning = 'Warning: -c/--config for model_reasoning_effort is deprecated. Use --effort <LEVEL>.';
  const delivery = '2026-12-27Z WARN codex_analytics::delivery: analytics delivery failed event.name="codex.analytics.delivery_failed" reason="request" event_count=2';
  const other = delivery.replace('reason="request"', 'reason="auth"');
  assert.deepEqual(lines.push('\x1b[3'), []);
  const completed = lines.push(`3m${warning}\x1b[0m\n${delivery}\n${other}\n`);
  const result = classifyStderr('codex', completed.join('\n'));
  assert.deepEqual(result.deferredErrors, [other]);
  assert.deepEqual(result.rawEvents, [warning, delivery, other].map(line => ({ type: 'raw', line })));
  assert.deepEqual(classifyStderr('claude', warning).deferredErrors, [warning]);
});

describe('classifyStderr — claude diagnostics', () => {
  it('persists [claude-code:*] diagnostics as raw only (neither immediate nor deferred error)', () => {
    const res = classifyStderr('claude', CUSTOMER_LINE + '\n');
    assert.deepEqual(res.rawEvents, [{ type: 'raw', line: CUSTOMER_LINE }]);
    assert.deepEqual(res.immediateErrors, []);
    assert.deepEqual(res.deferredErrors, []);
  });

  it('demotes any future [claude-code:*] marker line cleanly', () => {
    const res = classifyStderr('claude', '[claude-code:some_future_kind] details\n');
    assert.deepEqual(res.rawEvents, [{ type: 'raw', line: '[claude-code:some_future_kind] details' }]);
    assert.deepEqual(res.immediateErrors, []);
    assert.deepEqual(res.deferredErrors, []);
  });

  it('buffers non-banner stderr lines (including unrecognized Warning: on claude) as deferredErrors', () => {
    const chunk = `${CUSTOMER_LINE}\nWarning: authentication config invalid\nAPI Error: 401 invalid api key\n`;
    const res = classifyStderr('claude', chunk);
    assert.equal(res.rawEvents.length, 3);
    assert.deepEqual(res.immediateErrors, []);
    assert.deepEqual(res.deferredErrors, [
      'Warning: authentication config invalid',
      'API Error: 401 invalid api key',
    ]);
  });

  it('does not treat mid-line marker mentions as startup banners', () => {
    const res = classifyStderr('claude', 'Failed, see [claude-code:docs] for help\n');
    assert.deepEqual(res.immediateErrors, []);
    assert.deepEqual(res.deferredErrors, ['Failed, see [claude-code:docs] for help']);
  });

  it('scopes [claude-code:*] banner exclusion to claude only', () => {
    for (const agentId of ['gemini', 'qwen', 'codex', 'unknown']) {
      const res = classifyStderr(agentId, CUSTOMER_LINE + '\n');
      assert.deepEqual(res.immediateErrors, [], `agent ${agentId}`);
      assert.deepEqual(res.deferredErrors, [CUSTOMER_LINE], `agent ${agentId}`);
    }
  });
});

const GEMINI_STARTUP_CHUNK = [
  'YOLO mode is enabled. All tool calls will be automatically approved.',
  'YOLO mode is enabled. All tool calls will be automatically approved.',
  'Ripgrep is not available. Falling back to GrepTool.',
  'Skill "skill-creator" from "C:\\Users\\dluty\\.agents\\skills\\skill-creator\\SKILL.md" is overriding the built-in skill.',
].join('\n');

describe('classifyStderr — gemini startup banners & headless trust guard', () => {
  it('excludes 0.57.0 startup chunk from both immediate and deferred errors', () => {
    const res = classifyStderr('gemini', GEMINI_STARTUP_CHUNK + '\n');
    assert.equal(res.rawEvents.length, 4);
    assert.deepEqual(res.immediateErrors, []);
    assert.deepEqual(res.deferredErrors, []);
  });

  it('buffers candidate failure lines in deferredErrors while keeping banners out', () => {
    const chunk = 'Ripgrep is not available. Falling back to GrepTool.\nAPI key not found. Please run gemini auth.\n';
    const res = classifyStderr('gemini', chunk);
    assert.equal(res.rawEvents.length, 2);
    assert.deepEqual(res.immediateErrors, []);
    assert.deepEqual(res.deferredErrors, ['API key not found. Please run gemini auth.']);
  });

  it('surfaces headless trust-degradation immediately because the child stalls waiting for TTY input', () => {
    const line = 'Approval mode overridden to "default" because the current folder is not trusted.';
    const res = classifyStderr('gemini', line + '\n');
    assert.deepEqual(res.immediateErrors, [line]);
    assert.deepEqual(res.deferredErrors, []);
  });

  it('excludes the known Gemini true-color notice without blanketing arbitrary Warning: lines', () => {
    const known = 'Warning: True color (24-bit) support not detected.';
    const resKnown = classifyStderr('gemini', known + '\n');
    assert.deepEqual(resKnown.deferredErrors, []);

    const unknownWarn = 'Warning: Failed to initialize credentials store';
    const resUnknown = classifyStderr('gemini', unknownWarn + '\n');
    assert.deepEqual(resUnknown.deferredErrors, [unknownWarn]);
  });
});

describe('classifyStderr — codex & empty input invariants', () => {
  it('excludes known codex stdin/WARN banners while keeping unknown WARN/Warning lines in deferredErrors', () => {
    const chunk = [
      'Reading prompt from stdin...',
      '(node:12345) ExperimentalWarning: CommonJS module loading',
      '2026-12-25T00:00:00Z WARN codex_unknown_subsystem::fatal: license check degraded',
      'model not found',
    ].join('\n');
    const res = classifyStderr('codex', chunk);
    assert.equal(res.rawEvents.length, 4);
    assert.deepEqual(res.immediateErrors, []);
    assert.deepEqual(res.deferredErrors, [
      '2026-12-25T00:00:00Z WARN codex_unknown_subsystem::fatal: license check degraded',
      'model not found',
    ]);
  });

  it('empty / whitespace-only chunks produce no events', () => {
    assert.deepEqual(classifyStderr('claude', ''), { rawEvents: [], immediateErrors: [], deferredErrors: [] });
    assert.deepEqual(classifyStderr('claude', '  \n\t '), { rawEvents: [], immediateErrors: [], deferredErrors: [] });
  });
});

describe('StderrLineBuffer, StderrBuffer truncation, fatal detection & secret redaction', () => {
  it('reassembles split chunks and eagerly flushes unterminated Gemini headless-blocking prompts', () => {
    const buf = new StderrLineBuffer('gemini');
    assert.deepEqual(buf.push('Approval mode overridden to "default" '), []);
    const lines = buf.push('because the current folder is not trusted.');
    assert.deepEqual(lines, ['Approval mode overridden to "default" because the current folder is not trusted.']);
    assert.deepEqual(buf.flush(), []);
  });

  it('bounds newline-less stderr streams against OOM and recovers on the next newline', () => {
    const buf = new StderrLineBuffer('claude', 64);
    const emitted = buf.push('a'.repeat(100));
    assert.equal(emitted.length, 1);
    assert.equal(emitted[0]!.length, 64);
    assert.deepEqual(buf.push('more-overflow-without-newline'), []);
    assert.deepEqual(buf.push('tail-before-nl\nnext line\n'), ['next line']);
  });

  it('keeps head + tail lines with omitted count and enforces max char budget', () => {
    const buf = createStderrBuffer();
    const total = STDERR_HEAD_LINES + STDERR_TAIL_LINES + 15;
    const lines = Array.from({ length: total }, (_, i) => `line-${i + 1}`);
    appendStderrBuffer(buf, lines);

    const snap = snapshotStderrLines(buf);
    assert.equal(snap[0], 'line-1');
    assert.equal(snap[STDERR_HEAD_LINES], '... (15 lines omitted) ...');
    assert.equal(snap[snap.length - 1], `line-${total}`);

    const hugeBuf = createStderrBuffer();
    appendStderrBuffer(hugeBuf, Array.from({ length: 30 }, (_, i) => `L${i}:${'z'.repeat(1000)}`));
    const formatted = formatStderrError(hugeBuf, MAX_STDERR_ERROR_CHARS);
    assert.ok(formatted.length <= MAX_STDERR_ERROR_CHARS);
    assert.match(formatted, /^L0:/);
    assert.match(formatted, /truncated \d+ chars/);
  });

  it('never classifies Warning/WARN/INFO prefixed lines as fatal stderr', () => {
    assert.equal(isFatalStderrLine('Warning: optional cache permission denied, continuing without cache'), false);
    assert.equal(isFatalStderrLine('WARN: unauthorized telemetry endpoint ignored'), false);
    assert.equal(isFatalStderrLine('2026-12-22T06:33:04Z WARN codex_core::shell_snapshot: PermissionDenied'), false);
    assert.equal(isFatalStderrLine('Error: Invalid API key'), true);
    assert.equal(isFatalStderrLine('FATAL: authentication failed'), true);
    assert.equal(isFatalStderrLine('unknown option --bad'), true);
  });

  it('retains firstFatalLine even when evicted between head and tail, and distinguishes unrecoverable auth errors', () => {
    const buf = createStderrBuffer();
    const headNotices = Array.from({ length: STDERR_HEAD_LINES }, (_, i) => `notice-head-${i}`);
    const tailNotices = Array.from({ length: STDERR_TAIL_LINES }, (_, i) => `notice-tail-${i}`);
    appendStderrBuffer(buf, [...headNotices, 'FATAL: middle auth error', ...tailNotices]);

    assert.equal(buf.dropped, 1);
    assert.equal(buf.firstFatalLine, 'FATAL: middle auth error');
    assert.equal(hasFatalStderr(buf), true);
    const snap = snapshotStderrLines(buf);
    assert.ok(snap.some((l) => l.includes('FATAL: middle auth error')));

    assert.equal(isUnrecoverableAuthOrCliStderrLine('Error: upstream unavailable, retrying in 9 seconds'), false);
    assert.equal(isUnrecoverableAuthOrCliStderrLine('Error: 401 Unauthorized'), true);
    assert.equal(isUnrecoverableAuthOrCliStderrLine('Error: Invalid API key'), true);
    assert.equal(isUnrecoverableAuthOrCliStderrLine('Warning: 401 on optional telemetry'), false);
  });

  it('redacts secret tokens while preserving human-readable error text', () => {
    assert.equal(
      redactSecrets('Error: Invalid API key format in ANTHROPIC_API_KEY'),
      'Error: Invalid API key format in ANTHROPIC_API_KEY',
    );
    assert.equal(
      redactSecrets('Error: Invalid key sk-ant-api03-1234567890abcdef'),
      'Error: Invalid key [REDACTED]',
    );
    assert.equal(
      redactSecrets('Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.payload.sig'),
      'Authorization: Bearer [REDACTED]',
    );
  });

  it('masks quoted JSON credentials in raw and deferred diagnostics', () => {
    const line = 'Error: {"api_key":"FAKE_REVIEW_VALUE","accessToken": "ANOTHER_TEST_VALUE","reason":"denied"}';
    const masked = 'Error: {"api_key":"[REDACTED]","accessToken": "[REDACTED]","reason":"denied"}';
    const result = classifyStderr('claude', line);
    assert.deepEqual(result.rawEvents, [{ type: 'raw', line: masked }]);
    assert.deepEqual(result.deferredErrors, [masked]);
    assert.equal(redactSecrets(masked), masked);
  });
});
