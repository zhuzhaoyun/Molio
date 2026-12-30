import { getAgentDef } from '../core/runtimes/registry.js';
import { assertPermissionSupported } from '../core/runtimes/permission.js';
import type { PermissionUnsupported } from '../core/runtimes/permission.js';
import { randomUUID } from 'node:crypto';
import { Hono } from 'hono';
import type Database from 'better-sqlite3';
import type { ChatMessage, RewindResendRequest, DeleteMessagesRequest, UpdateConversationRequest, BatchDeleteConversationsRequest } from '@molio/contracts';
import type { RunManager } from '../core/RunManager.js';
import type { ConversationService } from '../core/conversations/service.js';
import {
  deleteConversation,
  deleteConversations,
  getConversation,
  getRewindPoint,
  getConversationStateToken,
  commitRewindReplace,
  deleteMessagesById,
  listMessagesBefore,
  listConversationHistory,
  listMessages,
  updateConversation,
} from '../core/db.js';
import { badRequest, isNonBlankString, isNonEmptyStringArray, isNullableString, isOptionalFiniteNumber, isOptionalString, parseJsonRecord } from './validate.js';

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
    const parsed = await parseJsonRecord(c);
    if (!parsed.ok) return parsed.response;
    const raw = parsed.data;
    const title = raw['title'];
    const pinned = raw['pinned'];
    if (title === undefined && pinned === undefined) {
      return badRequest(c, 'title or pinned required');
    }
    if (title !== undefined && !isNonBlankString(title)) {
      return badRequest(c, 'title must be a non-empty string');
    }
    if (pinned !== undefined && typeof pinned !== 'boolean') {
      return badRequest(c, 'pinned must be a boolean');
    }
    const updated = updateConversation(db, convId, { title, pinned });
    return c.json(updated);
  });

  // POST /api/conversations/:id/rewind-resend — regenerate or edit-and-resend
  // the last user message. Server-side locates the rewind point (last user msg
  // position), stops its run, then starts a new one with the surviving history.
  // Only replace the tail once the replacement process or ACP session is ready.
  app.post('/:id/rewind-resend', async (c) => {
    const convId = c.req.param('id');
    const parsed = await parseJsonRecord(c);
    if (!parsed.ok) return parsed.response;
    const raw = parsed.data;

    if (!isNonBlankString(raw['newContent'])) {
      return badRequest(c, 'newContent is required');
    }
    if (raw['agentId'] !== undefined && !isNonBlankString(raw['agentId'])) {
      return badRequest(c, 'agentId must be a non-blank string when provided');
    }
    if (!isOptionalString(raw['cwd']) || !isNullableString(raw['model'])) {
      return badRequest(c, 'cwd and model must be strings when provided');
    }
    if (!isOptionalFiniteNumber(raw['openUIVersion'])) {
      return badRequest(c, 'openUIVersion must be a finite number when provided');
    }
    const body = raw as unknown as RewindResendRequest;
    const model = typeof raw['model'] === 'string' ? raw['model'] : undefined;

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
    if (!getAgentDef(agentId)) {
      return c.json({ error: { code: 'BAD_REQUEST', message: `Unknown agent: ${agentId}` } }, 400);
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

    // Snapshot conversation state before waiting for any active run to stop
    // so concurrent writes during waitForStop are rejected instead of truncated.
    const stateTokenBeforeStop = getConversationStateToken(db, convId);
    if (!stateTokenBeforeStop) {
      return c.json({ error: { code: 'NOT_FOUND', message: 'Conversation not found' } }, 404);
    }

    // Cancel the active run ONLY if it strictly belongs to this conversation
    // (never cancel standalone runs with conversationId === null or another
    // conversation's run) and is still alive.
    const activeRunId = point.activeRunId;
    const activeRunCtx = activeRunId ? runManager.getRunContext(activeRunId) : null;
    const ownsActiveRun = Boolean(
      activeRunId &&
      activeRunCtx &&
      activeRunCtx.conversationId === convId,
    );
    if (ownsActiveRun && activeRunId && !runManager.isTerminal(activeRunId)) {
      runManager.cancelRun(activeRunId, 'conversation:rewind-resend');
    }
    if (ownsActiveRun && activeRunId && !(await runManager.waitForStop(activeRunId))) {
      return c.json({ error: { code: 'STOPPING', message: '旧任务仍在停止，未重发。' } }, 409);
    }

    // Re-verify conversation state after waitForStop before launching a new run.
    const stateToken = getConversationStateToken(db, convId);
    if (!stateToken) {
      return c.json({ error: { code: 'NOT_FOUND', message: 'Conversation not found' } }, 404);
    }
    if (stateToken !== stateTokenBeforeStop) {
      return c.json(
        { error: { code: 'CONFLICT', message: 'Conversation changed while stopping previous run' } },
        409,
      );
    }

    // Surviving history (everything before the last user message).
    // Do NOT mutate the database until createRun succeeds and the single-tx
    // optimistic-concurrency replace commits.
    const history = listMessagesBefore(db, convId, point.position);
    const trimmedContent = body.newContent.trim();
    const questionId = randomUUID();

    type DeferredReply = {
      text: string;
      tools: NonNullable<ChatMessage['tools']>;
      rid: string;
    };
    let swapState: 'pending' | 'committed' | 'aborted' = 'pending';
    const deferredReplies: DeferredReply[] = [];

    const persistAssistantReply = (
      text: string,
      tools: NonNullable<ChatMessage['tools']>,
      rid: string,
    ): void => {
      if (runManager.isTerminal(rid)) return;
      if (!text && tools.length === 0) return;
      conversations.appendReplyIfCurrent(convId, questionId, {
        id: randomUUID(),
        role: 'assistant',
        content: text,
        timestamp: Date.now(),
        agentId,
        runId: rid,
        tools,
      });
    };

    let runId: string;
    try {
      runId = await runManager.createRun({
        agentId,
        waitForStart: true,
        message: trimmedContent,
        conversationId: convId,
        history,
        cwd: body.cwd,
        model,
        openUIVersion: body.openUIVersion,
        onTurnComplete: (text, tools, rid) => {
          if (swapState === 'aborted') return;
          const typedTools = tools as NonNullable<ChatMessage['tools']>;
          if (swapState === 'pending') {
            deferredReplies.push({ text, tools: typedTools, rid });
            return;
          }
          persistAssistantReply(text, typedTools, rid);
        },
      });
    } catch (err) {
      swapState = 'aborted';
      deferredReplies.length = 0;
      return c.json({
        error: { code: 'REWIND_FAILED', message: (err as Error).message },
      }, 500);
    }

    const newUserMessage: ChatMessage = {
      id: questionId,
      role: 'user',
      content: trimmedContent,
      timestamp: Date.now(),
      agentId,
      runId,
    };

    let committed: boolean;
    try {
      committed = commitRewindReplace(db, {
        conversationId: convId,
        expectedStateToken: stateToken,
        rewindPosition: point.position,
        newUserMessage,
      });
    } catch (err) {
      swapState = 'aborted';
      deferredReplies.length = 0;
      runManager.cancelRun(runId, 'conversation:rewind-commit-failed');
      return c.json({
        error: { code: 'REWIND_FAILED', message: (err as Error).message },
      }, 500);
    }

    if (!committed) {
      swapState = 'aborted';
      deferredReplies.length = 0;
      runManager.cancelRun(runId, 'conversation:rewind-conflict');
      return c.json(
        { error: { code: 'CONFLICT', message: 'Conversation changed during rewind' } },
        409,
      );
    }

    swapState = 'committed';
    for (const reply of deferredReplies) {
      persistAssistantReply(reply.text, reply.tools, reply.rid);
    }
    deferredReplies.length = 0;

    return c.json({ runId, conversationId: convId }, 200);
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
