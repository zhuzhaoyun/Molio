/**
 * Daemon 路由层 JSON 入参边界校验测试（/correct Boundary Discipline）。
 *
 * 验证当客户端传入非法 JSON、null、数组或错误字段类型（如数字代替字符串、history 缺必填 id/timestamp、
 * PUT messages 传入字符串 timestamp 或非法 tools、缺失 tool-result content 等）时，
 * 路由边界稳定返回 400 BAD_REQUEST，且无脏会话、脏消息或孤儿子进程泄漏。
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDatabase, closeDatabase, createProject, createConversation, createDesktopConversation, listConversations, listMessages, upsertMessage } from '../../src/core/db.js';
import { RunManager } from '../../src/core/RunManager.js';
import { ConversationService } from '../../src/core/conversations/service.js';
import { runsRoutes } from '../../src/routes/runs.js';
import { projectRoutes } from '../../src/routes/projects.js';
import { toolResultRoutes } from '../../src/routes/tool-result.js';
import { conversationRoutes } from '../../src/routes/conversations.js';
import { isValidChatMessage } from '../../src/routes/validate.js';

function withTestEnv(fn: (ctx: {
  db: ReturnType<typeof openDatabase>;
  runManager: RunManager;
  conversations: ConversationService;
}) => Promise<void>) {
  return async () => {
    const dir = mkdtempSync(join(tmpdir(), 'molio-route-val-'));
    const db = openDatabase(dir);
    const runManager = new RunManager();
    const conversations = new ConversationService(db);
    try {
      await fn({ db, runManager, conversations });
    } finally {
      runManager.cancelAll('test-cleanup');
      closeDatabase();
      rmSync(dir, { recursive: true, force: true });
    }
  };
}

describe('Daemon HTTP 路由 JSON 边界窄化', () => {
  it('拒绝未知运行时、空白输入与错误的渲染版本，不建会话、不重写历史', withTestEnv(async ({ db, runManager, conversations }) => {
    const runs = runsRoutes(db, runManager, conversations);
    const rewinds = conversationRoutes(db, runManager, conversations);
    const conv = createDesktopConversation(db, 'existing');
    upsertMessage(db, conv.id, { id: 'u', role: 'user', content: 'original', timestamp: 1 });
    upsertMessage(db, conv.id, { id: 'a', role: 'assistant', content: 'answer', timestamp: 2, agentId: 'claude', runId: 'active' });
    const before = listMessages(db, conv.id);
    let started = 0;
    runManager.createRun = async () => { started++; return 'unexpected'; };
    let canceled = 0;
    runManager.cancelRun = () => { canceled++; };
    const reject = async (app: typeof runs, path: string, payload: unknown) => {
      const res = await app.request(path, {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(payload),
      });
      assert.equal(res.status, 400, path + ' ' + JSON.stringify(payload));
      assert.equal((await res.json() as { error: { code: string } }).error.code, 'BAD_REQUEST');
      assert.deepEqual(listMessages(db, conv.id), before);
      assert.equal(db.prepare('SELECT count(*) FROM conversations').pluck().get(), 1);
      assert.equal(db.prepare('SELECT count(*) FROM messages').pluck().get(), 2);
      assert.equal(started, 0);
      assert.equal(canceled, 0);
    };
    for (const invalid of [
      { agentId: 'no-such-agent' }, { agentId: '   ' }, { agentId: '' },
      { openUIVersion: {} }, { openUIVersion: '1' }, { openUIVersion: null },
    ]) {
      await reject(runs, '/', { agentId: 'codex', message: 'question', ...invalid });
      await reject(runs, '/', { agentId: 'codex', message: 'question', conversationId: conv.id, ...invalid });
      await reject(rewinds, '/' + conv.id + '/rewind-resend', { newContent: 'edit', ...invalid });
    }
    await reject(runs, '/', { agentId: 'codex', message: '  \t' });
    await reject(runs, '/', { agentId: 'codex', message: 'question', conversationId: '  ' });
    await reject(runs, '/active/messages', { message: ' \n' });
  }));

  it(
    'POST /api/runs 拒绝损坏 JSON、null、非字符串 message 及非法 history 元素，且不泄漏会话或子进程',
    withTestEnv(async ({ db, runManager, conversations }) => {
      const app = runsRoutes(db, runManager, conversations);

      const badJson = await app.request('/', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{broken-json',
      });
      assert.equal(badJson.status, 400);

      const nullBody = await app.request('/', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: 'null',
      });
      assert.equal(nullBody.status, 400);

      const numericMsg = await app.request('/', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ agentId: 'claude', message: 12345 }),
      });
      assert.equal(numericMsg.status, 400);

      for (const badHistory of [
        [null],
        [{ role: 'user', content: 'missing-id-and-timestamp' }],
        [{ id: '', role: 'user', content: 'empty-id', timestamp: 1700000000000 }],
        [{ id: 'm1', role: 'user', content: 'missing-timestamp' }],
        [{ id: 'm1', role: 'user', content: 'bad-timestamp', timestamp: 'now' }],
        [{ id: 'm1', role: 'user', content: 123, timestamp: 1700000000000 }],
        [{ id: 'm1', role: 'hacker', content: 'hi', timestamp: 1700000000000 }],
        [{ id: 'm1', role: 'assistant', content: 'hi', timestamp: 1700000000000, tools: [null] }],
        [{ id: 'm1', role: 'assistant', content: 'hi', timestamp: 1700000000000, tools: [{ id: 't1', name: 123, status: 'done' }] }],
        [{ id: 'm1', role: 'assistant', content: 'hi', timestamp: 1700000000000, tools: [{ id: 't1', name: '', status: 'invalid' }] }],
        [{ id: 'm1', role: 'assistant', content: 'hi', timestamp: 1700000000000, usage: { input: 10, output: 5, cost: 'bad' } }],
        [{ id: 'm1', role: 'assistant', content: 'hi', timestamp: 1700000000000, usage: { input: 'bad' } }],
      ]) {
        const res = await app.request('/', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ agentId: 'claude', message: 'hello', history: badHistory }),
        });
        assert.equal(res.status, 400, `expected 400 for history=${JSON.stringify(badHistory)}`);
      }

      // 内存中直接验证 NaN / Infinity 也会被 usage 校验拒绝（JSON.stringify 会把 NaN 序列化为 null）
      assert.equal(
        isValidChatMessage({ id: 'm1', role: 'assistant', content: 'hi', timestamp: 1700000000000, usage: { cost: Number.NaN } }),
        false,
      );
      assert.equal(
        isValidChatMessage({ id: 'm1', role: 'assistant', content: 'hi', timestamp: 1700000000000, usage: { input: Number.POSITIVE_INFINITY } }),
        false,
      );

      // 确认校验失败发生在会话写入与 spawn 之前：0 会话、0 消息、0 活跃 run
      const convCount = (db.prepare('SELECT COUNT(*) AS cnt FROM conversations').get() as { cnt: number }).cnt;
      const msgCount = (db.prepare('SELECT COUNT(*) AS cnt FROM messages').get() as { cnt: number }).cnt;
      assert.equal(convCount, 0, '边界校验拒绝后不得向 SQLite 写入孤儿会话');
      assert.equal(msgCount, 0, '边界校验拒绝后不得向 SQLite 写入孤儿消息');
      assert.deepEqual(runManager.listRuns(), []);
    }),
  );

  it(
    'POST /api/runs 接受合法空工具名/省略 input 的 tools、cost: null 的 usage 及 model: null（并归一化为 undefined）',
    withTestEnv(async ({ db, runManager, conversations }) => {
      const app = runsRoutes(db, runManager, conversations);
      const captured: Array<{ model?: string; history?: unknown[]; openUIVersion?: number }> = [];
      runManager.createRun = (async (opts) => {
        captured.push({ model: opts.model, history: opts.history, openUIVersion: opts.openUIVersion });
        return 'run-stub-1';
      }) as typeof runManager.createRun;

      const history = [
        {
          id: 'm1',
          role: 'assistant',
          content: 'done',
          timestamp: 1700000000000,
          tools: [{ id: 't1', name: '', status: 'done' }],
          usage: { input: 10, output: 5, cost: null },
        },
        {
          id: 'm2',
          role: 'assistant',
          content: 'third-party-usage',
          timestamp: 1700000001000,
          usage: { inputTokens: 10, outputTokens: 5, cost: null },
        },
      ];

      const res = await app.request('/', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          agentId: 'claude',
          message: 'follow up',
          model: null,
          openUIVersion: 1,
          history,
        }),
      });
      assert.equal(res.status, 201);
      assert.equal(captured.length, 1);
      assert.equal(captured[0]!.model, undefined, 'model: null 传给下游时应归一化为 undefined');
      assert.equal(captured[0]!.history?.length, 2);
      assert.equal(captured[0]!.openUIVersion, 1);
    }),
  );

  it(
    'POST /api/projects、POST /:id/conversations 与 PUT .../messages/:mid 严格执行 JSON 与 ChatMessage 契约',
    withTestEnv(async ({ db }) => {
      const app = projectRoutes(db);

      const nullProj = await app.request('/', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: 'null',
      });
      assert.equal(nullProj.status, 400);

      const numName = await app.request('/', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ name: 999 }),
      });
      assert.equal(numName.status, 400);

      for (const blankName of ['', '   ', '\t\n']) {
        const blankRes = await app.request('/', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ name: blankName }),
        });
        assert.equal(blankRes.status, 400, `expected 400 for blank project name=${JSON.stringify(blankName)}`);
      }

      const proj = createProject(db, 'TestProj');
      // 损坏 JSON 与顶层 null/数组必须返回 400 且不新建会话
      for (const badBody of ['{broken', 'null', '["arr"]', JSON.stringify({ title: 123 })]) {
        const res = await app.request(`/${proj.id}/conversations`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: badBody,
        });
        assert.equal(res.status, 400, `body=${badBody}`);
      }
      assert.equal(listConversations(db, proj.id).length, 0, '损坏 JSON 拒绝后不得在项目下创建孤儿会话');

      // 真正空 body 仍保持向后兼容，正常创建无标题会话（201）
      const emptyOk = await app.request(`/${proj.id}/conversations`, { method: 'POST' });
      assert.equal(emptyOk.status, 201);
      assert.equal(listConversations(db, proj.id).length, 1);

      const conv = createConversation(db, proj.id, 'MsgValidation');
      for (const invalidMsg of [
        { id: 'm1', role: 'invalid-role', content: 123 },
        { id: 'm1', role: 'user', content: 'missing-ts' },
        { id: 'm1', role: 'user', content: 'string-ts', timestamp: 'now' },
        { id: 'm1', role: 'assistant', content: 'bad-tools', timestamp: 1700000000000, tools: [null] },
      ]) {
        const badMsg = await app.request(`/${proj.id}/conversations/${conv.id}/messages/m1`, {
          method: 'PUT',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(invalidMsg),
        });
        assert.equal(badMsg.status, 400, `expected 400 for PUT message=${JSON.stringify(invalidMsg)}`);
      }
      assert.equal(listMessages(db, conv.id).length, 0, '非法 ChatMessage 被拒后不得落库');

      const validMsg = await app.request(`/${proj.id}/conversations/${conv.id}/messages/m1`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ id: 'm1', role: 'user', content: 'hello', timestamp: 1700000000000 }),
      });
      assert.equal(validMsg.status, 200);
      assert.equal(listMessages(db, conv.id).length, 1);
    }),
  );

  it(
    'POST /api/conversations/:id/rewind-resend 与 delete-messages 拒绝非法 JSON 及非字符串数组元素',
    withTestEnv(async ({ db, runManager, conversations }) => {
      const app = conversationRoutes(db, runManager, conversations);

      const badRewind = await app.request('/conv-1/rewind-resend', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ newContent: 12345 }),
      });
      assert.equal(badRewind.status, 400);

      const badDeleteIds = await app.request('/conv-1/delete-messages', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ ids: [123, null] }),
      });
      assert.equal(badDeleteIds.status, 400);

      // PATCH /:id 统一走 parseJsonRecord，拒绝顶层数组/null/损坏 JSON 返回统一 400
      const conv = createDesktopConversation(db, 'InitialTitle');
      for (const badPatch of ['{broken', 'null', '[]']) {
        const patchRes = await app.request(`/${conv.id}`, {
          method: 'PATCH',
          headers: { 'content-type': 'application/json' },
          body: badPatch,
        });
        assert.equal(patchRes.status, 400, `expected 400 for PATCH body=${badPatch}`);
        const errBody = await patchRes.json() as { error: { code: string; message: string } };
        assert.equal(errBody.error.code, 'BAD_REQUEST');
        if (badPatch !== '{broken') {
          assert.equal(errBody.error.message, 'JSON body must be an object');
        }
      }

      const okPatch = await app.request(`/${conv.id}`, {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ title: 'RenamedTitle', pinned: true }),
      });
      assert.equal(okPatch.status, 200);

      // rewind-resend 对 model: null 归一化为 undefined
      upsertMessage(db, conv.id, { id: 'u1', role: 'user', content: 'hi', timestamp: 1700000000000 });
      upsertMessage(db, conv.id, { id: 'a1', role: 'assistant', content: 'hello', timestamp: 1700000001000, agentId: 'claude' });
      const rewindModels: Array<string | undefined> = [];
      runManager.createRun = (async (opts) => {
        rewindModels.push(opts.model);
        assert.equal(opts.openUIVersion, 1);
        return 'run-rewind-1';
      }) as typeof runManager.createRun;

      const rewindOk = await app.request(`/${conv.id}/rewind-resend`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ newContent: 'edited', agentId: 'claude', model: null, openUIVersion: 1 }),
      });
      assert.equal(rewindOk.status, 200);
      assert.deepEqual(rewindModels, [undefined]);
    }),
  );

  it(
    'POST /api/runs/:id/tool-result 拒绝缺失 content 或非字符串 content，同时允许空字符串 ""',
    withTestEnv(async ({ runManager }) => {
      const app = toolResultRoutes(runManager);
      const submitted: Array<{ runId: string; toolUseId: string; content: string }> = [];
      const origHasRun = runManager.hasRun.bind(runManager);
      runManager.hasRun = (id: string) => id === 'run-test' || origHasRun(id);
      runManager.submitToolResult = (runId: string, toolUseId: string, content: string) => {
        submitted.push({ runId, toolUseId, content });
      };

      const nullBody = await app.request('/run-test/tool-result', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: 'null',
      });
      assert.equal(nullBody.status, 400);

      const numericId = await app.request('/run-test/tool-result', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ toolUseId: 42, content: 'ok' }),
      });
      assert.equal(numericId.status, 400);

      const missingContent = await app.request('/run-test/tool-result', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ toolUseId: 'tool-1' }),
      });
      assert.equal(missingContent.status, 400);
      assert.equal(submitted.length, 0);

      const emptyStringContent = await app.request('/run-test/tool-result', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ toolUseId: 'tool-1', content: '' }),
      });
      assert.equal(emptyStringContent.status, 200);
      assert.deepEqual(submitted, [{ runId: 'run-test', toolUseId: 'tool-1', content: '' }]);
    }),
  );
});
