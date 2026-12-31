import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { Hono } from 'hono';
import Database from 'better-sqlite3';
import { conversationRoutes } from '../../src/routes/conversations.js';
import { runsRoutes } from '../../src/routes/runs.js';
import { projectRoutes } from '../../src/routes/projects.js';
import { ConversationService } from '../../src/core/conversations/service.js';
import { RunManager } from '../../src/core/RunManager.js';
import { startConversationRun } from '../../src/core/conversations/run-starter.js';
import {
  closeDatabase,
  openDatabase,
  upsertMessage,
  createProject,
  createConversation,
  createDesktopConversation,
  listMessages,
  searchConversationIds,
} from '../../src/core/db.js';
import type { ChatMessage, RewindResendResponse } from '@molio/contracts';

type CreateRunOpts = {
  agentId: string;
  message: string;
  conversationId?: string;
  history?: ChatMessage[];
  cwd?: string;
  openUIVersion?: number;
  model?: string;
  onTurnComplete?: (t: string, tools: NonNullable<ChatMessage['tools']>, r: string) => void;
};

class MockRunManager {
  readonly calls: Array<{ op: string; agentId?: string; message?: string; history?: ChatMessage[]; cwd?: string; openUIVersion?: number; model?: string }> = [];
  readonly cancelled: string[] = [];
  readonly cancelReasons: Array<{ runId: string; reason?: string }> = [];
  readonly waitedForStop: string[] = [];
  createRunError: Error | null = null;
  createRunImpl: ((opts: CreateRunOpts, defaultImpl: (opts: CreateRunOpts) => Promise<string>) => Promise<string>) | null = null;
  waitForStopImpl: ((runId: string) => Promise<boolean>) | null = null;
  private terminal = new Set<string>();
  private contexts = new Map<string, { agentId: string; conversationId: string | null }>();
  /** Stored onTurnComplete callbacks for runs registered via registerDeferredRun. */
  private deferredCallbacks = new Map<string, (text: string, rid: string) => void>();

  private defaultCreateRun = (opts: CreateRunOpts): Promise<string> => {
    this.calls.push({ op: 'createRun', agentId: opts.agentId, message: opts.message, history: opts.history, cwd: opts.cwd, model: opts.model, openUIVersion: opts.openUIVersion });
    if (this.createRunError) {
      return Promise.reject(this.createRunError);
    }
    const runId = `run-${this.calls.length}`;
    this.contexts.set(runId, { agentId: opts.agentId, conversationId: opts.conversationId ?? null });
    // simulate immediate turn completion → persist assistant reply
    opts.onTurnComplete?.(`reply-${this.calls.length}`, [], runId);
    return Promise.resolve(runId);
  };

  createRun(opts: CreateRunOpts): Promise<string> {
    if (this.createRunImpl) {
      return this.createRunImpl(opts, this.defaultCreateRun);
    }
    return this.defaultCreateRun(opts);
  }
  getRunContext(runId: string) { return this.contexts.get(runId) ?? null; }
  async waitForStop(runId: string) {
    this.waitedForStop.push(runId);
    if (this.waitForStopImpl) return this.waitForStopImpl(runId);
    return true;
  }
  isTerminal(runId: string) { return this.terminal.has(runId); }
  // Mirrors the real RunManager.cancelRun after the Option A fix: cancelRun
  // synchronously marks the run terminal so isTerminal returns true immediately.
  cancelRun(runId: string, reason?: string) {
    this.cancelled.push(runId);
    this.cancelReasons.push({ runId, reason });
    this.terminal.add(runId);
  }

  /** Register a run whose onTurnComplete is NOT called immediately — mirrors a
   * real run that is still streaming when it gets cancelled. */
  registerDeferredRun(
    runId: string,
    ctx: { agentId: string; conversationId: string | null },
    onTurnComplete: (text: string, rid: string) => void,
  ): void {
    this.contexts.set(runId, ctx);
    this.deferredCallbacks.set(runId, onTurnComplete);
  }

  /** Simulate a late buffered turn_end from a dying run. */
  triggerDeferredTurnEnd(runId: string, text: string): void {
    const cb = this.deferredCallbacks.get(runId);
    if (cb) cb(text, runId);
  }
}

function mkMsg(role: 'user' | 'assistant', content: string, runId?: string): ChatMessage {
  return { id: `${role}-${content}`, role, content, timestamp: Date.now(), runId };
}

describe('POST /api/conversations/:id/rewind-resend', () => {
  let dir: string;
  let db: ReturnType<typeof openDatabase>;
  let conversations: ConversationService;
  let runManager: MockRunManager;
  let app: Hono;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'molio-rr-'));
    db = openDatabase(join(dir, 'app.sqlite'));
    conversations = new ConversationService(db);
    runManager = new MockRunManager();
    app = new Hono();
    app.route('/api/conversations', conversationRoutes(db, runManager as unknown as Parameters<typeof conversationRoutes>[1], conversations));
    app.route('/api/projects', projectRoutes(db));
  });

  afterEach(() => {
    closeDatabase(db);
    rmSync(dir, { recursive: true, force: true });
  });

  async function postRewind(convId: string, body: { newContent: string; agentId?: string; cwd?: string; openUIVersion?: number; model?: string }) {
    const res = await app.request(`/api/conversations/${convId}/rewind-resend`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    return { status: res.status, body: await res.json() as RewindResendResponse & { error?: { code: string; message: string } } };
  }

  async function withFakeRuntime(agentId: 'claude' | 'dsh', test: (manager: RunManager) => Promise<void>) {
    const oldEnv = { ...process.env };
    const fixture = agentId === 'claude' ? 'fake-claude' : 'fake-dsh-acp';
    const binary = join(process.cwd(), 'test/fixtures/fake-agents', fixture + (process.platform === 'win32' ? '.cmd' : '.mjs'));
    process.env.MOLIO_DATA_DIR = dir;
    process.env[agentId.toUpperCase() + '_BIN'] = binary;
    process.env.MOLIO_ACP_IDLE_TIMEOUT_MS = '5000';
    const manager = new RunManager();
    try {
      app = new Hono();
      app.route('/api/conversations', conversationRoutes(db, manager, conversations));
      app.route('/api/runs', runsRoutes(db, manager, conversations));
      await test(manager);
    } finally {
      manager.cancelAll();
      process.env = oldEnv;
    }
  }

  for (const agentId of ['claude', 'dsh'] as const) {
    it(`preserves history when ${agentId} fails asynchronously during startup`, async () => {
      const conv = createDesktopConversation(db, 'original');
      upsertMessage(db, conv.id, mkMsg('user', 'question'));
      upsertMessage(db, conv.id, mkMsg('assistant', 'answer', 'previous'));
      const before = listMessages(db, conv.id);
      await withFakeRuntime(agentId, async manager => {
        process.env.FAKE_DSH_MODEL_MISSING = '1';
        const { status, body } = await postRewind(conv.id, {
          newContent: 'replacement', agentId,
          // Invalid cwd produces an async spawn error. ACP fails later, at model selection.
          ...(agentId === 'claude' ? { cwd: join(dir, 'missing') } : { cwd: dir, model: 'deepseek-v4-pro' }),
        });
        assert.equal(status, 500);
        assert.equal(body.error?.code, 'REWIND_FAILED');
        assert.match(body.error!.message, agentId === 'claude' ? /ENOENT|spawn/i : /not available/);
        assert.deepEqual(listMessages(db, conv.id), before);
        assert.equal(manager.getActiveRunCount(), 0);
      });
    });
  }

  it('accepts later turns on the same process after a successful rewind', async () => {
    const conv = createDesktopConversation(db, 't');
    upsertMessage(db, conv.id, mkMsg('user', 'original'));
    await withFakeRuntime('claude', async manager => {
      process.env.FAKE_CLAUDE_MULTI_TURN = '1';
      const { status, body } = await postRewind(conv.id, { newContent: 'edit', agentId: 'claude', cwd: dir });
      assert.equal(status, 200);
      const waitForMessages = async (count: number) => {
        const deadline = Date.now() + 6000;
        while (listMessages(db, conv.id).length < count && Date.now() < deadline) await delay(20);
        assert.equal(listMessages(db, conv.id).length, count);
      };
      await waitForMessages(2);
      assert.equal(manager.canAcceptMessage(body.runId), true);
      const response = await app.request('/api/runs/' + body.runId + '/messages', {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ message: 'follow up' }),
      });
      assert.equal(response.status, 200);
      await waitForMessages(4);
      assert.deepEqual(listMessages(db, conv.id).map(m => m.content), ['edit', 'Reply #1', 'follow up', 'Reply #2']);
    });
  });

  for (const lateFirst of [true, false]) {
    it(`keeps only the current reply when a second edit precedes the first reply (lateFirst=${lateFirst})`, async () => {
      const conv = createDesktopConversation(db, 't');
      upsertMessage(db, conv.id, mkMsg('user', 'original'));
      runManager.createRunImpl = async opts => {
        const rid = 'pending-' + opts.message;
        runManager.registerDeferredRun(rid, { agentId: opts.agentId, conversationId: conv.id },
          (text, id) => opts.onTurnComplete?.(text, [], id));
        return rid;
      };
      const first = await postRewind(conv.id, { newContent: 'first', agentId: 'claude' });
      const second = await postRewind(conv.id, { newContent: 'second', agentId: 'claude' });
      assert.equal(first.status, 200);
      assert.equal(second.status, 200);
      // Even if a transport delivers an old callback before acknowledging cancellation,
      // the replaced question must no longer authorize a database write.
      runManager.isTerminal = () => false;
      const order = lateFirst ? [second, first] : [first, second];
      for (const { body } of order) runManager.triggerDeferredTurnEnd(body.runId, 'reply to ' + body.runId);
      assert.deepEqual(listMessages(db, conv.id).map(m => m.content), ['second', 'reply to pending-second']);
      assert.deepEqual(runManager.cancelled, [first.body.runId]);
      assert.deepEqual(runManager.waitedForStop, [first.body.runId]);
    });
  }

  it('drops an in-flight ordinary reply when the first edit replaces its question', async () => {
    const conv = createDesktopConversation(db, 't');
    runManager.createRunImpl = async opts => {
      runManager.registerDeferredRun('original', { agentId: opts.agentId, conversationId: conv.id },
        (text, rid) => opts.onTurnComplete?.(text, [], rid));
      return 'original';
    };
    await startConversationRun(conversations, runManager as unknown as RunManager,
      { agentId: 'claude', message: 'original', conversationId: conv.id });
    runManager.createRunImpl = null;
    const edit = await postRewind(conv.id, { newContent: 'edited', agentId: 'claude' });
    assert.equal(edit.status, 200);
    runManager.triggerDeferredTurnEnd('original', 'stale');
    assert.deepEqual(listMessages(db, conv.id).map(m => m.content), ['edited', 'reply-1']);
    assert.deepEqual(runManager.cancelled, ['original']);
  });

  it('cancels a fresh run if its question was replaced during creation', async () => {
    const conv = createDesktopConversation(db, 't');
    let resolveRun!: (id: string) => void;
    runManager.createRunImpl = () => new Promise(resolve => { resolveRun = resolve; });
    const pending = startConversationRun(conversations, runManager as unknown as RunManager,
      { agentId: 'claude', message: 'original', conversationId: conv.id });
    runManager.createRunImpl = null;
    const edit = await postRewind(conv.id, { newContent: 'edited', agentId: 'claude' });
    assert.equal(edit.status, 200);
    resolveRun('superseded');
    await assert.rejects(pending, /replaced/);
    assert.deepEqual(runManager.cancelled, ['superseded']);
    assert.deepEqual(listMessages(db, conv.id).map(m => m.content), ['edited', 'reply-1']);
  });

  it('truncates from last user message and starts a new run with surviving history', async () => {
    const conv = createDesktopConversation(db, 't');
    upsertMessage(db, conv.id, mkMsg('user', 'q1'));
    upsertMessage(db, conv.id, mkMsg('assistant', 'a1', 'run-old'));
    upsertMessage(db, conv.id, mkMsg('user', 'q2'));
    upsertMessage(db, conv.id, mkMsg('assistant', 'a2', 'run-old'));

    const { status, body } = await postRewind(conv.id, { newContent: 'q2', agentId: 'claude' });
    assert.equal(status, 200);
    assert.equal(body.runId, 'run-1');
    assert.equal(body.conversationId, conv.id);

    // createRun was called with history = messages before last user msg = [q1, a1]
    const last = runManager.calls.at(-1)!;
    assert.equal(last.history?.length, 2);
    assert.equal(last.history![0]!.content, 'q1');
    assert.equal(last.history![1]!.content, 'a1');
    assert.equal(last.message, 'q2');

    // DB: q2-old + a2-old deleted; new user 'q2' + assistant 'reply-1' appended
    const msgs = listMessages(db, conv.id).map((m) => m.content);
    assert.equal(listMessages(db, conv.id).at(-1)?.runId, body.runId);
    assert.deepEqual(msgs, ['q1', 'a1', 'q2', 'reply-1']);
  });

  it('uses the current client capability when regenerating, without persisting it', async () => {
    const conv = createDesktopConversation(db, 't');
    upsertMessage(db, conv.id, mkMsg('user', 'q1'));
    upsertMessage(db, conv.id, mkMsg('assistant', 'a1', 'run-old'));
    const { status } = await postRewind(conv.id, { newContent: 'q2', agentId: 'codex', openUIVersion: 1 });
    assert.equal(status, 200);
    assert.equal(runManager.calls.at(-1)?.openUIVersion, 1);
    assert.deepEqual(listMessages(db, conv.id).map(m => m.content), ['q2', 'reply-1']);
  });

  it('passes body.model through to runManager.createRun', async () => {
    const conv = createDesktopConversation(db, 't');
    upsertMessage(db, conv.id, mkMsg('user', 'q1'));
    upsertMessage(db, conv.id, mkMsg('assistant', 'a1', 'run-old'));

    const { status } = await postRewind(conv.id, { newContent: 'q1', agentId: 'claude', model: 'sonnet' });
    assert.equal(status, 200);
    const last = runManager.calls.at(-1)!;
    assert.equal(last.model, 'sonnet');
  });

  it('omits model when body.model absent (follow CLI default)', async () => {
    const conv = createDesktopConversation(db, 't');
    upsertMessage(db, conv.id, mkMsg('user', 'q1'));
    upsertMessage(db, conv.id, mkMsg('assistant', 'a1', 'run-old'));

    const { status } = await postRewind(conv.id, { newContent: 'q1', agentId: 'claude' });
    assert.equal(status, 200);
    const last = runManager.calls.at(-1)!;
    assert.equal(last.model, undefined);
  });

  it('cancels the active run if still alive', async () => {
    const conv = createDesktopConversation(db, 't');
    upsertMessage(db, conv.id, mkMsg('user', 'q1'));
    upsertMessage(db, conv.id, mkMsg('assistant', 'a1', 'run-alive'));
    // register the alive run in the mock
    (runManager as unknown as { contexts: Map<string, unknown> }).contexts.set('run-alive', { agentId: 'claude', conversationId: conv.id });

    await postRewind(conv.id, { newContent: 'q1', agentId: 'claude' });
    assert.deepEqual(runManager.cancelled, ['run-alive']);
  });

  it('uses edited content as the new user message', async () => {
    const conv = createDesktopConversation(db, 't');
    upsertMessage(db, conv.id, mkMsg('user', 'original'));
    upsertMessage(db, conv.id, mkMsg('assistant', 'a1', 'run-old'));

    await postRewind(conv.id, { newContent: 'edited question', agentId: 'claude' });
    const last = runManager.calls.at(-1)!;
    assert.equal(last.message, 'edited question');
    const msgs = listMessages(db, conv.id).map((m) => m.content);
    assert.deepEqual(msgs, ['edited question', 'reply-1']);
  });

  it('falls back to last assistant agentId when body.agentId absent', async () => {
    const conv = createDesktopConversation(db, 't');
    upsertMessage(db, conv.id, mkMsg('user', 'q1'));
    upsertMessage(db, conv.id, { ...mkMsg('assistant', 'a1', 'run-old'), agentId: 'codex' });

    await postRewind(conv.id, { newContent: 'q1' });
    const last = runManager.calls.at(-1)!;
    assert.equal(last.agentId, 'codex');
  });

  it('retains history when the requested adapter cannot enforce protection (readonly)', async () => {
    // 权限档位化后，qwen 只在 readonly 档被拒（默认 full 放行）。
    const cfgDir = mkdtempSync(join(tmpdir(), 'molio-rr-cfg-'));
    const prevDataDir = process.env['MOLIO_DATA_DIR'];
    process.env['MOLIO_DATA_DIR'] = cfgDir;
    try {
      writeFileSync(join(cfgDir, 'config.json'), JSON.stringify({ agents: {}, aiPermissionMode: 'readonly' }), 'utf8');
      const conv = createDesktopConversation(db, 't');
      upsertMessage(db, conv.id, mkMsg('user', 'q1'));
      upsertMessage(db, conv.id, { ...mkMsg('assistant', 'a1', 'run-old'), agentId: 'qwen' });
      const { status, body } = await postRewind(conv.id, { newContent: 'replacement' });
      assert.equal(status, 409);
      assert.equal(body.error?.code, 'PERMISSION_MODE_UNSUPPORTED');
      assert.deepEqual(listMessages(db, conv.id).map(m => m.content), ['q1', 'a1']);
      assert.equal(runManager.calls.length, 0);
    } finally {
      if (prevDataDir === undefined) delete process.env['MOLIO_DATA_DIR'];
      else process.env['MOLIO_DATA_DIR'] = prevDataDir;
      rmSync(cfgDir, { recursive: true, force: true });
    }
  });

  it('returns 400 when newContent is empty', async () => {
    const conv = createDesktopConversation(db, 't');
    upsertMessage(db, conv.id, mkMsg('user', 'q1'));
    const { status, body } = await postRewind(conv.id, { newContent: '  ' });
    assert.equal(status, 400);
    assert.equal(body.error?.code, 'BAD_REQUEST');
  });

  it('returns 404 when conversation does not exist', async () => {
    const { status } = await postRewind('no-such-conv', { newContent: 'x', agentId: 'claude' });
    assert.equal(status, 404);
  });

  it('does not truncate when no user message exists', async () => {
    const conv = createDesktopConversation(db, 't');
    const { status, body } = await postRewind(conv.id, { newContent: 'x', agentId: 'claude' });
    assert.equal(status, 400);
    assert.equal(body.error?.code, 'BAD_REQUEST');
  });

  it('drops a late onTurnComplete from the cancelled run (no orphan assistant reply)', async () => {
    // Reproduces the cancel-then-truncate race: the rewind-resend endpoint
    // cancels the active run, truncates history, and starts a fresh run. A
    // late turn_end from the dying run must NOT append an orphan assistant
    // reply after the new user message.
    const conv = createDesktopConversation(db, 't');
    upsertMessage(db, conv.id, mkMsg('user', 'q1'));
    upsertMessage(db, conv.id, mkMsg('assistant', 'a1', 'run-old'));
    upsertMessage(db, conv.id, mkMsg('user', 'q2'));
    // A partial/streaming reply from 'run-alive' — getRewindPoint uses this
    // assistant message's run_id as the activeRunId to cancel.
    upsertMessage(db, conv.id, mkMsg('assistant', 'partial-reply', 'run-alive'));

    // Pre-register the alive run with a DEFERRED onTurnComplete that mirrors
    // run-starter.ts (including the isTerminal defense-in-depth gate).
    runManager.registerDeferredRun(
      'run-alive',
      { agentId: 'claude', conversationId: conv.id },
      (text, rid) => {
        if (runManager.isTerminal(rid)) return;
        conversations.appendMessage(conv.id, {
          id: randomUUID(),
          role: 'assistant',
          content: text,
          timestamp: Date.now(),
          agentId: 'claude',
          runId: rid,
        });
      },
    );

    const { status, body } = await postRewind(conv.id, { newContent: 'q2', agentId: 'claude' });
    assert.equal(status, 200);
    assert.deepEqual(runManager.cancelled, ['run-alive']);

    // Simulate a late buffered turn_end from the dying 'run-alive' process —
    // its onTurnComplete fires AFTER the new run already appended 'reply-1'.
    runManager.triggerDeferredTurnEnd('run-alive', 'orphan-old-assistant');

    // Expected: [q1, a1, q2, reply-1] — NO orphan 'orphan-old-assistant'.
    const msgs = listMessages(db, conv.id).map((m) => m.content);
    assert.equal(listMessages(db, conv.id).at(-1)?.runId, body.runId);
    assert.deepEqual(msgs, ['q1', 'a1', 'q2', 'reply-1']);
  });

  it('rejects unknown agentId with 400 without cancelling active run or deleting messages', async () => {
    const conv = createDesktopConversation(db, 't');
    upsertMessage(db, conv.id, mkMsg('user', 'q1'));
    upsertMessage(db, conv.id, { ...mkMsg('assistant', 'a1', 'run-alive'), agentId: 'claude' });
    (runManager as unknown as { contexts: Map<string, unknown> }).contexts.set('run-alive', {
      agentId: 'claude',
      conversationId: conv.id,
    });

    const { status, body } = await postRewind(conv.id, {
      newContent: 'edited question',
      agentId: 'no-such-runtime',
    });

    assert.equal(status, 400);
    assert.equal(body.error?.code, 'BAD_REQUEST');
    assert.deepEqual(runManager.cancelled, [], 'active run must not be cancelled');
    assert.equal(runManager.calls.length, 0, 'createRun must not be called');
    assert.deepEqual(
      listMessages(db, conv.id).map((m) => ({ id: m.id, content: m.content, runId: m.runId })),
      [
        { id: 'user-q1', content: 'q1', runId: undefined },
        { id: 'assistant-a1', content: 'a1', runId: 'run-alive' },
      ],
    );
  });

  it('rejects unknown fallback agentId from last assistant message with 400 before side effects', async () => {
    const conv = createDesktopConversation(db, 't');
    upsertMessage(db, conv.id, mkMsg('user', 'q1'));
    upsertMessage(db, conv.id, { ...mkMsg('assistant', 'a1', 'run-alive'), agentId: 'removed-runtime' });
    (runManager as unknown as { contexts: Map<string, unknown> }).contexts.set('run-alive', {
      agentId: 'removed-runtime',
      conversationId: conv.id,
    });

    const { status, body } = await postRewind(conv.id, { newContent: 'retry q1' });
    assert.equal(status, 400);
    assert.equal(body.error?.code, 'BAD_REQUEST');
    assert.deepEqual(runManager.cancelled, []);
    assert.equal(runManager.calls.length, 0);
    assert.deepEqual(listMessages(db, conv.id).map((m) => m.content), ['q1', 'a1']);
  });

  it('restores original messages and offloaded tools with no orphan user message when createRun fails', async () => {
    const conv = createDesktopConversation(db, 't');
    const largeToolOutput = 'L'.repeat(10_000);
    upsertMessage(db, conv.id, { ...mkMsg('user', 'q1'), agentId: 'claude', timestamp: 1_700_000_001 });
    upsertMessage(db, conv.id, { ...mkMsg('assistant', 'a1', 'run-1'), agentId: 'claude', timestamp: 1_700_000_002 });
    upsertMessage(db, conv.id, { ...mkMsg('user', 'q2-original-token'), agentId: 'claude', timestamp: 1_700_000_003 });
    upsertMessage(db, conv.id, {
      ...mkMsg('assistant', 'a2-original-token', 'run-2'),
      agentId: 'claude',
      timestamp: 1_700_000_004,
      tools: [
        { id: 't-small', name: 'Read', input: { path: 'a.md' }, status: 'done', result: 'small-output' },
        { id: 't-large', name: 'Bash', input: { cmd: 'cat big.txt' }, status: 'done', result: largeToolOutput },
      ],
    });

    const rawBefore = db
      .prepare(
        `SELECT id, conversation_id, role, content, agent_id, run_id, agent_name,
                events_json, started_at, ended_at, position, created_at
         FROM messages WHERE conversation_id = ? ORDER BY position ASC`,
      )
      .all(conv.id);
    const updatedBefore = (db
      .prepare('SELECT updated_at FROM conversations WHERE id = ?')
      .get(conv.id) as { updated_at: number }).updated_at;

    runManager.createRunError = new Error('spawn ENOENT');

    const { status, body } = await postRewind(conv.id, {
      newContent: 'orphan-replacement-token',
      agentId: 'claude',
    });

    assert.equal(status, 500);
    assert.equal(body.error?.code, 'REWIND_FAILED');
    assert.match(body.error?.message ?? '', /ENOENT/);

    // Raw DB rows (id, position, timestamps, events_json, etc.) match pre-rewind state verbatim.
    const rawAfter = db
      .prepare(
        `SELECT id, conversation_id, role, content, agent_id, run_id, agent_name,
                events_json, started_at, ended_at, position, created_at
         FROM messages WHERE conversation_id = ? ORDER BY position ASC`,
      )
      .all(conv.id);
    assert.deepEqual(rawAfter, rawBefore);

    const updatedAfter = (db
      .prepare('SELECT updated_at FROM conversations WHERE id = ?')
      .get(conv.id) as { updated_at: number }).updated_at;
    assert.equal(updatedAfter, updatedBefore);

    // Hydrated messages including both inline and offloaded (>=8KB) tools are intact, no orphan user msg.
    const msgsAfter = listMessages(db, conv.id);
    assert.deepEqual(
      msgsAfter.map((m) => ({ id: m.id, role: m.role, content: m.content, runId: m.runId })),
      [
        { id: 'user-q1', role: 'user', content: 'q1', runId: undefined },
        { id: 'assistant-a1', role: 'assistant', content: 'a1', runId: 'run-1' },
        { id: 'user-q2-original-token', role: 'user', content: 'q2-original-token', runId: undefined },
        { id: 'assistant-a2-original-token', role: 'assistant', content: 'a2-original-token', runId: 'run-2' },
      ],
    );
    assert.equal(msgsAfter[3]?.tools?.length, 2);
    assert.equal(msgsAfter[3]?.tools?.[0]?.result, 'small-output');
    assert.equal(msgsAfter[3]?.tools?.[1]?.result, largeToolOutput);

    // FTS stays in sync: original text searchable, failed orphan text absent.
    assert.deepEqual(searchConversationIds(db, 'q2-original-token'), [conv.id]);
    assert.deepEqual(searchConversationIds(db, 'orphan-replacement-token'), []);
  });

  it('[F1-a] preserves concurrent PUT message (with large tools) when suspended createRun fails', async () => {
    const project = createProject(db, 'P-F1a');
    const conv = createConversation(db, project.id, 'F1-a');
    upsertMessage(db, conv.id, { ...mkMsg('user', 'q1-orig'), agentId: 'claude' });
    upsertMessage(db, conv.id, { ...mkMsg('assistant', 'a1-orig', 'run-old'), agentId: 'claude' });

    let releaseCreateRun!: (err: Error) => void;
    let createRunEntered!: () => void;
    const enteredPromise = new Promise<void>((r) => { createRunEntered = r; });

    runManager.createRunImpl = (opts) => {
      runManager.calls.push({ op: 'createRun', agentId: opts.agentId, message: opts.message });
      createRunEntered();
      return new Promise<string>((_resolve, reject) => {
        releaseCreateRun = reject;
      });
    };

    const rewindPromise = postRewind(conv.id, { newContent: 'failed-rewind-token', agentId: 'claude' });
    await enteredPromise;

    // Concurrent PUT succeeds while request A is suspended inside createRun.
    const bigConcurrentOutput = 'C'.repeat(10_000);
    const putRes = await app.request(
      `/api/projects/${project.id}/conversations/${conv.id}/messages/concurrent-msg`,
      {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          id: 'concurrent-msg',
          role: 'assistant',
          content: 'concurrent-put-token',
          timestamp: Date.now(),
          agentId: 'claude',
          tools: [{ id: 'tc-1', name: 'Bash', input: {}, status: 'done', result: bigConcurrentOutput }],
        }),
      },
    );
    assert.equal(putRes.status, 200);

    // Now request A's createRun fails.
    releaseCreateRun(new Error('spawn failed'));
    const rewindRes = await rewindPromise;
    assert.equal(rewindRes.status, 500);
    assert.equal(rewindRes.body.error?.code, 'REWIND_FAILED');

    // Both original Q&A AND concurrent PUT message (with offloaded tools & FTS) survive intact.
    const msgs = listMessages(db, conv.id);
    assert.deepEqual(
      msgs.map((m) => ({ id: m.id, content: m.content })),
      [
        { id: 'user-q1-orig', content: 'q1-orig' },
        { id: 'assistant-a1-orig', content: 'a1-orig' },
        { id: 'concurrent-msg', content: 'concurrent-put-token' },
      ],
    );
    assert.equal(msgs[2]?.tools?.[0]?.result, bigConcurrentOutput);
    assert.deepEqual(searchConversationIds(db, 'concurrent-put-token'), [conv.id]);
    assert.deepEqual(searchConversationIds(db, 'failed-rewind-token'), []);
  });

  it('[F1-b] preserves concurrent rewind-resend B when suspended A fails OR resolves late', async () => {
    // Subcase 1: A suspended in createRun -> B completes rewind -> A fails with 500.
    {
      const conv = createDesktopConversation(db, 'F1-b-fail');
      upsertMessage(db, conv.id, { ...mkMsg('user', 'q1'), agentId: 'claude' });
      upsertMessage(db, conv.id, { ...mkMsg('assistant', 'a1', 'run-old'), agentId: 'claude' });

      let rejectA!: (err: Error) => void;
      let aEntered!: () => void;
      const aEnteredPromise = new Promise<void>((r) => { aEntered = r; });

      let firstCall = true;
      runManager.createRunImpl = (opts, defaultImpl) => {
        if (firstCall) {
          firstCall = false;
          aEntered();
          return new Promise<string>((_res, rej) => { rejectA = rej; });
        }
        return defaultImpl(opts);
      };

      const reqA = postRewind(conv.id, { newContent: 'from-A-fail', agentId: 'claude' });
      await aEnteredPromise;

      const resB = await postRewind(conv.id, { newContent: 'from-B-winner', agentId: 'claude' });
      assert.equal(resB.status, 200);

      rejectA(new Error('A launch failed'));
      const resA = await reqA;
      assert.equal(resA.status, 500);
      assert.equal(resA.body.error?.code, 'REWIND_FAILED');

      assert.deepEqual(
        listMessages(db, conv.id).map((m) => m.content),
        ['from-B-winner', 'reply-1'],
      );
    }

    // Subcase 2: A suspended in createRun -> B completes rewind -> A resolves late with 409 & cancels its run.
    {
      runManager = new MockRunManager();
      app = new Hono();
      app.route('/api/conversations', conversationRoutes(db, runManager as unknown as Parameters<typeof conversationRoutes>[1], conversations));
      app.route('/api/projects', projectRoutes(db));

      const conv = createDesktopConversation(db, 'F1-b-late');
      upsertMessage(db, conv.id, { ...mkMsg('user', 'q1'), agentId: 'claude' });
      upsertMessage(db, conv.id, { ...mkMsg('assistant', 'a1', 'run-old'), agentId: 'claude' });

      let resolveA!: (runId: string) => void;
      let aOnTurnComplete: CreateRunOpts['onTurnComplete'];
      let aEntered!: () => void;
      const aEnteredPromise = new Promise<void>((r) => { aEntered = r; });

      let firstCall = true;
      runManager.createRunImpl = (opts, defaultImpl) => {
        if (firstCall) {
          firstCall = false;
          aOnTurnComplete = opts.onTurnComplete;
          aEntered();
          return new Promise<string>((res) => { resolveA = res; });
        }
        return defaultImpl(opts);
      };

      const reqA = postRewind(conv.id, { newContent: 'from-A-late', agentId: 'claude' });
      await aEnteredPromise;

      const resB = await postRewind(conv.id, { newContent: 'from-B-winner', agentId: 'claude' });
      assert.equal(resB.status, 200);

      // Even if A emits an early turn completion before resolving, conflict aborts & cancels run-A-late.
      aOnTurnComplete?.('stale-A-reply', [], 'run-A-late');
      resolveA('run-A-late');

      const resA = await reqA;
      assert.equal(resA.status, 409);
      assert.equal(resA.body.error?.code, 'CONFLICT');
      assert.ok(runManager.cancelled.includes('run-A-late'), 'conflicting late run must be cancelled');

      // Late async onTurnComplete after abort must also be ignored.
      aOnTurnComplete?.('very-late-A-reply', [], 'run-A-late');

      assert.deepEqual(
        listMessages(db, conv.id).map((m) => m.content),
        ['from-B-winner', 'reply-1'],
      );
    }
  });

  it('[F2] does not release message IDs while createRun is pending (blocks cross-conversation hijacking with 409)', async () => {
    const project = createProject(db, 'P-F2');
    const convA = createConversation(db, project.id, 'Conv A');
    const convB = createConversation(db, project.id, 'Conv B');

    upsertMessage(db, convA.id, { ...mkMsg('user', 'qA'), agentId: 'claude' });
    upsertMessage(db, convA.id, { id: 'msg-a-reply', role: 'assistant', content: 'original-A-reply', timestamp: Date.now(), agentId: 'claude', runId: 'run-a-old' });

    let rejectA!: (err: Error) => void;
    let aEntered!: () => void;
    const aEnteredPromise = new Promise<void>((r) => { aEntered = r; });

    runManager.createRunImpl = () => {
      aEntered();
      return new Promise<string>((_res, rej) => { rejectA = rej; });
    };

    const reqA = postRewind(convA.id, { newContent: 'qA-retry', agentId: 'claude' });
    await aEnteredPromise;

    // While A is suspended in createRun, Conv B tries to hijack A's assistant message ID.
    const hijackRes = await app.request(
      `/api/projects/${project.id}/conversations/${convB.id}/messages/msg-a-reply`,
      {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          id: 'msg-a-reply',
          role: 'assistant',
          content: 'hijacked-by-B',
          timestamp: Date.now(),
        }),
      },
    );
    assert.equal(hijackRes.status, 409);
    const hijackBody = await hijackRes.json() as { error?: { code: string } };
    assert.equal(hijackBody.error?.code, 'CONFLICT');

    // A fails cleanly with structured 500 REWIND_FAILED (no PK collision).
    rejectA(new Error('backend unavailable'));
    const resA = await reqA;
    assert.equal(resA.status, 500);
    assert.equal(resA.body.error?.code, 'REWIND_FAILED');

    assert.deepEqual(
      listMessages(db, convA.id).map((m) => ({ id: m.id, content: m.content })),
      [
        { id: 'user-qA', content: 'qA' },
        { id: 'msg-a-reply', content: 'original-A-reply' },
      ],
    );
    assert.deepEqual(listMessages(db, convB.id), []);
  });

  it('[F3] leaves zero orphan message when positions are non-contiguous [0, 2, 3] and createRun fails', async () => {
    const conv = createDesktopConversation(db, 'F3');
    upsertMessage(db, conv.id, { id: 'm-q1', role: 'user', content: 'Q1-token', timestamp: 1, agentId: 'claude' });
    upsertMessage(db, conv.id, { id: 'm-a1', role: 'assistant', content: 'A1-token', timestamp: 2, agentId: 'claude', runId: 'run-1' });
    upsertMessage(db, conv.id, { id: 'm-q2', role: 'user', content: 'Q2-token', timestamp: 3, agentId: 'claude' });
    upsertMessage(db, conv.id, { id: 'm-a2', role: 'assistant', content: 'A2-token', timestamp: 4, agentId: 'claude', runId: 'run-2' });

    // Delete A1 via route so positions become non-contiguous: [0, 2, 3].
    const delRes = await app.request(`/api/conversations/${conv.id}/delete-messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ids: ['m-a1'] }),
    });
    assert.equal(delRes.status, 200);

    const posBefore = db
      .prepare('SELECT id, position FROM messages WHERE conversation_id = ? ORDER BY position ASC')
      .all(conv.id);
    assert.deepEqual(posBefore, [
      { id: 'm-q1', position: 0 },
      { id: 'm-q2', position: 2 },
      { id: 'm-a2', position: 3 },
    ]);

    runManager.createRunError = new Error('boom on gap');
    const { status, body } = await postRewind(conv.id, {
      newContent: 'orphan-gap-token',
      agentId: 'claude',
    });
    assert.equal(status, 500);
    assert.equal(body.error?.code, 'REWIND_FAILED');

    const posAfter = db
      .prepare('SELECT id, position, content FROM messages WHERE conversation_id = ? ORDER BY position ASC')
      .all(conv.id);
    assert.deepEqual(posAfter, [
      { id: 'm-q1', position: 0, content: 'Q1-token' },
      { id: 'm-q2', position: 2, content: 'Q2-token' },
      { id: 'm-a2', position: 3, content: 'A2-token' },
    ]);
    assert.deepEqual(searchConversationIds(db, 'Q2-token'), [conv.id]);
    assert.deepEqual(searchConversationIds(db, 'orphan-gap-token'), []);
  });

  it('[F4] returns 409 CONFLICT without truncating when a concurrent PUT lands during waitForStop', async () => {
    const project = createProject(db, 'P-F4');
    const conv = createConversation(db, project.id, 'F4');
    upsertMessage(db, conv.id, { ...mkMsg('user', 'q1'), agentId: 'claude' });
    upsertMessage(db, conv.id, { ...mkMsg('assistant', 'a1', 'run-stopping'), agentId: 'claude' });
    (runManager as unknown as { contexts: Map<string, unknown> }).contexts.set('run-stopping', {
      agentId: 'claude',
      conversationId: conv.id,
    });

    let releaseWait!: (stopped: boolean) => void;
    let waitEntered!: () => void;
    const waitEnteredPromise = new Promise<void>((r) => { waitEntered = r; });

    runManager.waitForStopImpl = () => {
      waitEntered();
      return new Promise<boolean>((res) => { releaseWait = res; });
    };

    const rewindPromise = postRewind(conv.id, { newContent: 'q1-retry', agentId: 'claude' });
    await waitEnteredPromise;

    // Concurrent PUT arrives while rewind is suspended in waitForStop.
    const putRes = await app.request(
      `/api/projects/${project.id}/conversations/${conv.id}/messages/new-during-stop`,
      {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          id: 'new-during-stop',
          role: 'user',
          content: 'fresh-question-during-stop',
          timestamp: Date.now(),
        }),
      },
    );
    assert.equal(putRes.status, 200);

    releaseWait(true);
    const rewindRes = await rewindPromise;
    assert.equal(rewindRes.status, 409);
    assert.equal(rewindRes.body.error?.code, 'CONFLICT');
    assert.equal(runManager.calls.length, 0, 'createRun must not be called after conflict');

    assert.deepEqual(
      listMessages(db, conv.id).map((m) => ({ id: m.id, content: m.content })),
      [
        { id: 'user-q1', content: 'q1' },
        { id: 'assistant-a1', content: 'a1' },
        { id: 'new-during-stop', content: 'fresh-question-during-stop' },
      ],
    );
  });

  it('[F5] does not cancel a run belonging to another conversation', async () => {
    const convA = createDesktopConversation(db, 'Conv A');
    const convB = createDesktopConversation(db, 'Conv B');

    upsertMessage(db, convA.id, { ...mkMsg('user', 'qA'), agentId: 'claude' });
    // Assistant message in Conv A carries a runId owned by Conv B.
    upsertMessage(db, convA.id, { ...mkMsg('assistant', 'aA', 'run-owned-by-B'), agentId: 'claude' });
    (runManager as unknown as { contexts: Map<string, unknown> }).contexts.set('run-owned-by-B', {
      agentId: 'claude',
      conversationId: convB.id,
    });

    const { status } = await postRewind(convA.id, { newContent: 'qA-new', agentId: 'claude' });
    assert.equal(status, 200);
    assert.deepEqual(runManager.cancelled, [], 'must never cancel a run owned by Conv B');
    assert.deepEqual(runManager.waitedForStop, [], 'must never waitForStop on a run owned by Conv B');
    assert.equal(runManager.isTerminal('run-owned-by-B'), false);
  });

  it('[F5] does not cancel or waitForStop on standalone runs with conversationId === null', async () => {
    const conv = createDesktopConversation(db, 'Conv Standalone');
    upsertMessage(db, conv.id, { ...mkMsg('user', 'q1'), agentId: 'claude' });
    upsertMessage(db, conv.id, { ...mkMsg('assistant', 'a1', 'run-standalone-test'), agentId: 'claude' });
    (runManager as unknown as { contexts: Map<string, unknown> }).contexts.set('run-standalone-test', {
      agentId: 'claude',
      conversationId: null,
    });

    const { status } = await postRewind(conv.id, { newContent: 'q1-new', agentId: 'claude' });
    assert.equal(status, 200);
    assert.deepEqual(runManager.cancelled, [], 'must never cancel a standalone run with conversationId: null');
    assert.deepEqual(runManager.waitedForStop, [], 'must never waitForStop on a standalone run with conversationId: null');
    assert.equal(runManager.isTerminal('run-standalone-test'), false);
  });

  it('[F7] catches SQLITE_BUSY during commitRewindReplace, cancels new run, preserves data, and drops late replies', async () => {
    const conv = createDesktopConversation(db, 'F7-SQLITE-BUSY');
    const bigToolOutput = 'B'.repeat(10_000);
    upsertMessage(db, conv.id, { ...mkMsg('user', 'q1-busy'), agentId: 'claude' });
    upsertMessage(db, conv.id, {
      ...mkMsg('assistant', 'a1-busy', 'run-old'),
      agentId: 'claude',
      tools: [{ id: 'tb-1', name: 'Bash', input: {}, status: 'done', result: bigToolOutput }],
    });

    const locker = new Database(db.name);
    let capturedOnTurnComplete: CreateRunOpts['onTurnComplete'];
    try {
      db.pragma('busy_timeout = 1');

      runManager.createRunImpl = (opts) => {
        capturedOnTurnComplete = opts.onTurnComplete;
        // Acquire a real SQLite write lock on a second connection right before commitRewindReplace.
        locker.exec('BEGIN IMMEDIATE');
        // Emit an early synchronous reply before commit fails.
        opts.onTurnComplete?.('early-reply-should-drop', [], 'run-busy');
        return Promise.resolve('run-busy');
      };

      const { status, body } = await postRewind(conv.id, {
        newContent: 'q1-retry-during-lock',
        agentId: 'claude',
      });

      assert.equal(status, 500);
      assert.equal(body.error?.code, 'REWIND_FAILED');
      assert.match(body.error?.message ?? '', /database is locked|SQLITE_BUSY/i);
      assert.deepEqual(runManager.cancelled, ['run-busy']);
      assert.deepEqual(runManager.cancelReasons, [
        { runId: 'run-busy', reason: 'conversation:rewind-commit-failed' },
      ]);
    } finally {
      try { locker.exec('ROLLBACK'); } catch { /* ignore if not in tx */ }
      locker.close();
    }

    // After the write lock is released, a late onTurnComplete from the aborted run must write nothing.
    capturedOnTurnComplete?.('late-reply-should-drop', [], 'run-busy');

    const msgs = listMessages(db, conv.id);
    assert.deepEqual(
      msgs.map((m) => ({ id: m.id, content: m.content, runId: m.runId })),
      [
        { id: 'user-q1-busy', content: 'q1-busy', runId: undefined },
        { id: 'assistant-a1-busy', content: 'a1-busy', runId: 'run-old' },
      ],
    );
    assert.equal(msgs[1]?.tools?.[0]?.result, bigToolOutput);
  });

  it('buffers synchronous/early onTurnComplete inside createRun so committed order is strictly user then assistant', async () => {
    const conv = createDesktopConversation(db, 'Early-onTurnComplete');
    upsertMessage(db, conv.id, { ...mkMsg('user', 'q1'), agentId: 'claude' });
    upsertMessage(db, conv.id, { ...mkMsg('assistant', 'a1', 'run-old'), agentId: 'claude' });
    upsertMessage(db, conv.id, { ...mkMsg('user', 'q2-old'), agentId: 'claude' });
    upsertMessage(db, conv.id, { ...mkMsg('assistant', 'a2-old', 'run-old'), agentId: 'claude' });

    let dbSnapshotInsideCreateRun: string[] = [];
    runManager.createRunImpl = (opts) => {
      // Prove DB has NOT been mutated before createRun resolves.
      dbSnapshotInsideCreateRun = listMessages(db, conv.id).map((m) => m.content);
      // Fire onTurnComplete synchronously BEFORE returning runId.
      opts.onTurnComplete?.('early-sync-reply', [
        { id: 't1', name: 'Read', input: {}, status: 'done', result: 'ok' },
      ], 'run-early');
      return Promise.resolve('run-early');
    };

    const { status, body } = await postRewind(conv.id, { newContent: 'q2-new', agentId: 'claude' });
    assert.equal(status, 200);
    assert.equal(body.runId, 'run-early');
    assert.deepEqual(dbSnapshotInsideCreateRun, ['q1', 'a1', 'q2-old', 'a2-old']);

    const rows = db
      .prepare('SELECT role, content, position, run_id FROM messages WHERE conversation_id = ? ORDER BY position ASC')
      .all(conv.id) as Array<{ role: string; content: string; position: number; run_id: string | null }>;
    assert.deepEqual(
      rows.map((r) => ({ role: r.role, content: r.content, run_id: r.run_id })),
      [
        { role: 'user', content: 'q1', run_id: null },
        { role: 'assistant', content: 'a1', run_id: 'run-old' },
        { role: 'user', content: 'q2-new', run_id: 'run-early' },
        { role: 'assistant', content: 'early-sync-reply', run_id: 'run-early' },
      ],
    );
    assert.ok(rows[2]!.position < rows[3]!.position, 'new user message must strictly precede early assistant reply');
    assert.equal(listMessages(db, conv.id)[3]?.tools?.[0]?.result, 'ok');
  });
});
