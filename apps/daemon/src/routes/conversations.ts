import { assertPermissionSupported } from '../core/runtimes/permission.js';
import type { PermissionUnsupported } from '../core/runtimes/permission.js';
import { Hono } from 'hono';
import type Database from 'better-sqlite3';
import { badRequest, isNonEmptyString, isNonEmptyStringArray, isNullableString, isOptionalString, parseJsonRecord } from './validate.js';
import type { RewindResendRequest, DeleteMessagesRequest, UpdateConversationRequest, BatchDeleteConversationsRequest } from '@molio/contracts';
import type { RunManager } from '../core/RunManager.js';
import type { ConversationService } from '../core/conversations/service.js';
import { startConversationRun } from '../core/conversations/run-starter.js';
import {
  deleteConversation,
  deleteConversations,
  getConversation,
  getRewindPoint,
  deleteMessagesFromPosition,
  deleteMessagesById,
  listMessagesBefore,
  listConversationHistory,
  listMessages,
  updateConversation,
} from '../core/db.js';

export function conversationRoutes(
  db: Database.Database,
  runManager: RunManager,
  conversations: ConversationService,
): Hono {
  const app = new Hono();

  // GET /api/conversations — list global conversation history with filters,
  // full-text search, and cursor pagination. Response: { items, nextCursor }.
  app.get('/', (c) => {
    const q = c.req.query();
    const limitRaw = q.limit;
    const limit = limitRaw == null ? undefined : Number(limitRaw);
    if (limitRaw != null && Number.isNaN(limit)) {
      return c.json({ error: { code: 'BAD_REQUEST', message: 'limit must be a number' } }, 400);
    }
    const beforeRaw = q.before;
    const before = beforeRaw == null ? undefined : Number(beforeRaw);
    if (beforeRaw != null && Number.isNaN(before)) {
      return c.json({ error: { code: 'BAD_REQUEST', message: 'before must be a number' } }, 400);
    }
    const page = listConversationHistory(db, {
      vaultId: q.vaultId,
      includeUnassociated: q.includeUnassociated === '1',
      query: q.query,
      before,
      limit,
    });
    return c.json(page);
  });

  // GET /api/conversations/:id — get a single conversation
  app.get('/:id', (c) => {
    const conversation = getConversation(db, c.req.param('id'));
    if (!conversation) {
      return c.json({ error: { code: 'NOT_FOUND', message: 'Conversation not found' } }, 404);
    }
    return c.json(conversation);
  });

  // GET /api/conversations/:id/messages — list all messages
  app.get('/:id/messages', (c) => {
    const messages = listMessages(db, c.req.param('id'));
    return c.json({ messages });
  });

  // DELETE /api/conversations/:id — delete a conversation
  app.delete('/:id', (c) => {
    deleteConversation(db, c.req.param('id'));
    return c.body(null, 204);
  });

  // PATCH /api/conversations/:id — update metadata (title / pin). Does NOT
  // touch updated_at: rename & pin are metadata ops, not activity.
  app.patch('/:id', async (c) => {
    const convId = c.req.param('id');
    if (!getConversation(db, convId)) {
      return c.json({ error: { code: 'NOT_FOUND', message: 'Conversation not found' } }, 404);
    }
    let body: UpdateConversationRequest | null;
    try {
      body = await c.req.json<UpdateConversationRequest>();
    } catch {
      return c.json({ error: { code: 'BAD_REQUEST', message: 'Invalid JSON body' } }, 400);
    }
    if (body == null || typeof body !== 'object') {
      return c.json({ error: { code: 'BAD_REQUEST', message: 'Invalid JSON body' } }, 400);
    }
    if (body.title === undefined && body.pinned === undefined) {
      return c.json({ error: { code: 'BAD_REQUEST', message: 'title or pinned required' } }, 400);
    }
    if (body.title !== undefined && (typeof body.title !== 'string' || !body.title.trim())) {
      return c.json({ error: { code: 'BAD_REQUEST', message: 'title must be a non-empty string' } }, 400);
    }
    if (body.pinned !== undefined && typeof body.pinned !== 'boolean') {
      return c.json({ error: { code: 'BAD_REQUEST', message: 'pinned must be a boolean' } }, 400);
    }
    const updated = updateConversation(db, convId, { title: body.title, pinned: body.pinned });
    return c.json(updated);
  });

  // POST /api/conversations/:id/rewind-resend — regenerate or edit-and-resend
  // the last user message. Server-side locates the rewind point (last user msg
  // position), cancels any live run, truncates, and starts a fresh run with the
  // surviving history.
  app.post('/:id/rewind-resend', async (c) => {
    const convId = c.req.param('id');
    const parsed = await parseJsonRecord(c);
    if (!parsed.ok) return parsed.response;
    const raw = parsed.data;

    if (!isNonEmptyString(raw['newContent']) || !raw['newContent'].trim()) {
      return badRequest(c, 'newContent is required');
    }
    if (!isOptionalString(raw['agentId']) || !isOptionalString(raw['cwd']) || !isNullableString(raw['model'])) {
      return badRequest(c, 'agentId, cwd, and model must be strings when provided');
    }
    const body = raw as unknown as RewindResendRequest;

    const conv = getConversation(db, convId);
    if (!conv) {
      return c.json({ error: { code: 'NOT_FOUND', message: 'Conversation not found' } }, 404);
    }

    const point = getRewindPoint(db, convId);
    if (!point) {
      return c.json({ error: { code: 'BAD_REQUEST', message: 'No user message to rewind to' } }, 400);
    }

    // Resolve agentId: body > last assistant message's agentId.
    let agentId = body.agentId;
    if (!agentId) {
      const recent = listMessages(db, convId)
        .filter((m) => m.role === 'assistant' && m.agentId)
        .at(-1);
      agentId = recent?.agentId;
    }
    if (!agentId) {
      return c.json({ error: { code: 'BAD_REQUEST', message: 'agentId could not be determined' } }, 400);
    }

    try {
      assertPermissionSupported(agentId);
    } catch (err) {
      const e = err as Error & PermissionUnsupported;
      return c.json({
        error: {
          code: 'PERMISSION_MODE_UNSUPPORTED',
          message: e.message,
          agentId: e.agentId,
          requestedMode: e.requestedMode,
          supportedModes: e.supportedModes,
        },
      }, 409);
    }

    // Cancel the active run if it is still alive (streaming). The active run is
    // the one that produced the most recent assistant message.
    if (
      point.activeRunId &&
      runManager.getRunContext(point.activeRunId) &&
      !runManager.isTerminal(point.activeRunId)
    ) {
      runManager.cancelRun(point.activeRunId, 'conversation:rewind-resend');
    }
    if (point.activeRunId && !(await runManager.waitForStop(point.activeRunId))) {
      return c.json({ error: { code: 'STOPPING', message: '旧任务仍在停止，未重发。' } }, 409);
    }

    // Surviving history (everything before the last user message).
    const history = listMessagesBefore(db, convId, point.position);

    // Truncate DB AFTER history is read (history query is position-bounded so
    // order doesn't matter, but read-then-delete avoids any window ambiguity).
    deleteMessagesFromPosition(db, convId, point.position);

    try {
      const runId = await startConversationRun(conversations, runManager, {
        agentId,
        message: body.newContent.trim(),
        conversationId: convId,
        history,
        cwd: body.cwd,
        model: body.model,
        openUIVersion: body.openUIVersion,
      });
      return c.json({ runId, conversationId: convId }, 200);
    } catch (err) {
      return c.json({
        error: { code: 'REWIND_FAILED', message: (err as Error).message },
      }, 500);
    }
  });

  // POST /api/conversations/:id/delete-messages — delete a set of messages by id.
  app.post('/:id/delete-messages', async (c) => {
    const convId = c.req.param('id');
    const parsed = await parseJsonRecord(c);
    if (!parsed.ok) return parsed.response;
    const ids = parsed.data['ids'];
    if (!isNonEmptyStringArray(ids)) {
      return badRequest(c, 'ids must be a non-empty array of strings');
    }
    const conv = getConversation(db, convId);
    if (!conv) {
      return c.json({ error: { code: 'NOT_FOUND', message: 'Conversation not found' } }, 404);
    }
    const deleted = deleteMessagesById(db, convId, ids);
    return c.json({ deleted });
  });

  // POST /api/conversations/batch-delete — delete multiple conversations atomically.
  app.post('/batch-delete', async (c) => {
    const parsed = await parseJsonRecord(c);
    if (!parsed.ok) return parsed.response;
    const ids = parsed.data['ids'];
    if (!isNonEmptyStringArray(ids)) {
      return badRequest(c, 'ids must be a non-empty array of strings');
    }
    const deleted = deleteConversations(db, ids);
    return c.json({ deleted });
  });

  return app;
}
