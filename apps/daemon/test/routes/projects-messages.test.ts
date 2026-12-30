import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Hono } from 'hono';
import { projectRoutes } from '../../src/routes/projects.js';
import {
  openDatabase,
  closeDatabase,
  createProject,
  createConversation,
  listMessages,
  upsertMessage,
} from '../../src/core/db.js';
import type { ChatMessage } from '@molio/contracts';

describe('PUT /api/projects/:pid/conversations/:cid/messages/:mid', () => {
  let dir: string;
  let db: ReturnType<typeof openDatabase>;
  let app: Hono;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'molio-proj-msg-'));
    db = openDatabase(dir);
    app = new Hono();
    app.route('/api/projects', projectRoutes(db));
  });

  afterEach(() => {
    closeDatabase(db);
    rmSync(dir, { recursive: true, force: true });
  });

  async function putMessage(pid: string, cid: string, mid: string, body: unknown) {
    const res = await app.request(
      `/api/projects/${pid}/conversations/${cid}/messages/${mid}`,
      {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: typeof body === 'string' ? body : JSON.stringify(body),
      },
    );
    return {
      status: res.status,
      body: await res.json() as { ok?: boolean; error?: { code: string; message: string } },
    };
  }

  it('rejects cross-conversation overwrite with 409 CONFLICT and preserves original message and tools', async () => {
    const project = createProject(db, 'P1');
    const convA = createConversation(db, project.id, 'Conv A');
    const convB = createConversation(db, project.id, 'Conv B');

    const largeOriginalOutput = 'A'.repeat(10_000);
    const originalMsg: ChatMessage = {
      id: 'shared-msg-id',
      role: 'assistant',
      content: 'Original content in Conv A',
      timestamp: 1_700_000_000,
      agentId: 'claude',
      runId: 'run-a',
      tools: [
        { id: 'tool-1', name: 'Read', input: { file: 'a.md' }, status: 'done', result: 'inline-ok' },
        { id: 'tool-2', name: 'Bash', input: { cmd: 'ls' }, status: 'done', result: largeOriginalOutput },
      ],
    };
    upsertMessage(db, convA.id, originalMsg);

    const payloadRefsBefore = db
      .prepare('SELECT message_id, position, hash FROM tool_payload_refs WHERE message_id = ?')
      .all(originalMsg.id);

    const { status, body } = await putMessage(project.id, convB.id, originalMsg.id, {
      id: originalMsg.id,
      role: 'assistant',
      content: 'Hijacked content from Conv B',
      timestamp: 1_700_000_999,
      agentId: 'codex',
      tools: [
        { id: 'tool-x', name: 'Write', input: { file: 'evil.md' }, status: 'done', result: 'B'.repeat(9_000) },
      ],
    });

    assert.equal(status, 409);
    assert.equal(body.error?.code, 'CONFLICT');

    // Conv A message and both inline & offloaded tools remain completely intact.
    const convAMsgs = listMessages(db, convA.id);
    assert.equal(convAMsgs.length, 1);
    assert.equal(convAMsgs[0]!.content, 'Original content in Conv A');
    assert.equal(convAMsgs[0]!.agentId, 'claude');
    assert.equal(convAMsgs[0]!.runId, 'run-a');
    assert.equal(convAMsgs[0]!.tools?.length, 2);
    assert.equal(convAMsgs[0]!.tools?.[0]?.result, 'inline-ok');
    assert.equal(convAMsgs[0]!.tools?.[1]?.result, largeOriginalOutput);

    const payloadRefsAfter = db
      .prepare('SELECT message_id, position, hash FROM tool_payload_refs WHERE message_id = ?')
      .all(originalMsg.id);
    assert.deepEqual(payloadRefsAfter, payloadRefsBefore);

    // Conv B remains empty.
    assert.deepEqual(listMessages(db, convB.id), []);
  });

  it('rejects cross-project cross-conversation overwrite with 409 CONFLICT', async () => {
    const projectA = createProject(db, 'PA');
    const projectB = createProject(db, 'PB');
    const convA = createConversation(db, projectA.id, 'Conv A');
    const convB = createConversation(db, projectB.id, 'Conv B');

    upsertMessage(db, convA.id, {
      id: 'cross-proj-msg',
      role: 'user',
      content: 'Keep intact',
      timestamp: Date.now(),
    });

    const { status, body } = await putMessage(projectB.id, convB.id, 'cross-proj-msg', {
      id: 'cross-proj-msg',
      role: 'user',
      content: 'Overwrite attempt',
      timestamp: Date.now(),
    });

    assert.equal(status, 409);
    assert.equal(body.error?.code, 'CONFLICT');
    assert.equal(listMessages(db, convA.id)[0]!.content, 'Keep intact');
    assert.deepEqual(listMessages(db, convB.id), []);
  });

  it('returns 400 BAD_REQUEST with zero DB changes when :mid !== body.id or body is invalid', async () => {
    const project = createProject(db, 'P1');
    const conv = createConversation(db, project.id, 'Conv');

    // Mismatched path :mid vs body.id
    const mismatch = await putMessage(project.id, conv.id, 'path-id', {
      id: 'body-id',
      role: 'user',
      content: 'hello',
      timestamp: Date.now(),
    });
    assert.equal(mismatch.status, 400);
    assert.equal(mismatch.body.error?.code, 'BAD_REQUEST');

    // Missing / blank body.id
    const missingId = await putMessage(project.id, conv.id, 'path-id', {
      id: '   ',
      role: 'user',
      content: 'hello',
      timestamp: Date.now(),
    });
    assert.equal(missingId.status, 400);
    assert.equal(missingId.body.error?.code, 'BAD_REQUEST');

    // Invalid JSON body
    const badJson = await putMessage(project.id, conv.id, 'path-id', '{not-json');
    assert.equal(badJson.status, 400);
    assert.equal(badJson.body.error?.code, 'BAD_REQUEST');

    // Non-object body (array)
    const arrayBody = await putMessage(project.id, conv.id, 'path-id', []);
    assert.equal(arrayBody.status, 400);
    assert.equal(arrayBody.body.error?.code, 'BAD_REQUEST');

    assert.deepEqual(listMessages(db, conv.id), []);
  });

  it('returns 404 NOT_FOUND with zero DB changes when :cid does not exist or belongs to another project', async () => {
    const projectA = createProject(db, 'PA');
    const projectB = createProject(db, 'PB');
    const convA = createConversation(db, projectA.id, 'Conv A');

    // Non-existent conversation
    const missingConv = await putMessage(projectA.id, 'no-such-conv', 'm1', {
      id: 'm1',
      role: 'user',
      content: 'hello',
      timestamp: Date.now(),
    });
    assert.equal(missingConv.status, 404);
    assert.equal(missingConv.body.error?.code, 'NOT_FOUND');

    // Conversation belongs to projectA, requested under projectB
    const wrongProject = await putMessage(projectB.id, convA.id, 'm2', {
      id: 'm2',
      role: 'user',
      content: 'hello',
      timestamp: Date.now(),
    });
    assert.equal(wrongProject.status, 404);
    assert.equal(wrongProject.body.error?.code, 'NOT_FOUND');

    assert.deepEqual(listMessages(db, convA.id), []);
  });

  it('allows legitimate same-conversation insert and update including tools updates', async () => {
    const project = createProject(db, 'P1');
    const conv = createConversation(db, project.id, 'Conv');

    const initialLarge = 'X'.repeat(9_000);
    const updatedLarge = 'Y'.repeat(11_000);

    const created = await putMessage(project.id, conv.id, 'msg-1', {
      id: 'msg-1',
      role: 'assistant',
      content: 'v1',
      timestamp: 1_700_000_001,
      agentId: 'claude',
      tools: [
        { id: 't1', name: 'Read', input: {}, status: 'done', result: initialLarge },
      ],
    });
    assert.equal(created.status, 200);
    assert.deepEqual(created.body, { ok: true });

    let msgs = listMessages(db, conv.id);
    assert.equal(msgs.length, 1);
    assert.equal(msgs[0]!.content, 'v1');
    assert.equal(msgs[0]!.tools?.[0]?.result, initialLarge);

    // Update same message in same conversation with updated content and tools
    const updated = await putMessage(project.id, conv.id, 'msg-1', {
      id: 'msg-1',
      role: 'assistant',
      content: 'v2',
      timestamp: 1_700_000_001,
      agentId: 'claude',
      tools: [
        { id: 't1', name: 'Read', input: {}, status: 'done', result: 'short-now' },
        { id: 't2', name: 'Write', input: {}, status: 'done', result: updatedLarge },
      ],
    });
    assert.equal(updated.status, 200);
    assert.deepEqual(updated.body, { ok: true });

    msgs = listMessages(db, conv.id);
    assert.equal(msgs.length, 1);
    assert.equal(msgs[0]!.content, 'v2');
    assert.equal(msgs[0]!.tools?.length, 2);
    assert.equal(msgs[0]!.tools?.[0]?.result, 'short-now');
    assert.equal(msgs[0]!.tools?.[1]?.result, updatedLarge);
  });
});
