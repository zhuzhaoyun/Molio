import { getAgentDef } from '../core/runtimes/registry.js';
import { assertPermissionSupported } from '../core/runtimes/permission.js';
import type { PermissionUnsupported } from '../core/runtimes/permission.js';
import { Hono } from 'hono';
import type { CreateRunRequest } from '@molio/contracts';
import type Database from 'better-sqlite3';
import { randomUUID } from 'node:crypto';
import type { RunManager } from '../core/RunManager.js';
import type { ConversationService } from '../core/conversations/service.js';
import { startConversationRun } from '../core/conversations/run-starter.js';
import { deriveConversationTitle } from '../core/conversations/title.js';
import { getVaultByPath } from '../core/db.js';
import { badRequest, isNonBlankString, isNullableString, isOptionalFiniteNumber, isOptionalString, isValidChatHistory, parseJsonRecord } from './validate.js';

export function runsRoutes(
  db: Database.Database,
  runManager: RunManager,
  conversations: ConversationService,
): Hono {
  const app = new Hono();

  // POST /api/runs — create a new run
  app.post('/', async (c) => {
    const parsed = await parseJsonRecord(c);
    if (!parsed.ok) return parsed.response;
    const raw = parsed.data;

    if (!isNonBlankString(raw['agentId']) || !isNonBlankString(raw['message'])) {
      return badRequest(c, 'agentId and message are required strings');
    }
    if (!getAgentDef(raw['agentId'])) {
      return badRequest(c, `Unknown agent: ${raw['agentId']}`);
    }
    if (raw['conversationId'] !== undefined && !isNonBlankString(raw['conversationId'])) {
      return badRequest(c, 'conversationId must be a non-blank string when provided');
    }
    if (!isOptionalString(raw['cwd']) || !isNullableString(raw['model'])) {
      return badRequest(c, 'cwd and model must be strings when provided');
    }
    if (!isOptionalFiniteNumber(raw['openUIVersion'])) {
      return badRequest(c, 'openUIVersion must be a finite number when provided');
    }
    if (raw['history'] !== undefined && !isValidChatHistory(raw['history'])) {
      return badRequest(c, 'history must be an array of valid ChatMessage objects when provided');
    }
    const body = raw as unknown as CreateRunRequest;
    const model = typeof raw['model'] === 'string' ? raw['model'] : undefined;

    try {
      assertPermissionSupported(body.agentId);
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

    try {
      const convTitle = deriveConversationTitle(body.message);
      const vault = body.cwd ? getVaultByPath(db, body.cwd) : null;
      const conversation = body.conversationId
        ? conversations.getConversation(body.conversationId)
        : conversations.createDesktopConversation(convTitle || undefined, vault?.id ?? null, vault?.name ?? null);
      if (!conversation) {
        return c.json({
          error: { code: 'NOT_FOUND', message: 'Conversation not found' },
        }, 404);
      }

      const runId = await startConversationRun(conversations, runManager, {
        agentId: body.agentId,
        message: body.message,
        conversationId: conversation.id,
        history: body.history,
        cwd: body.cwd,
        model,
        openUIVersion: body.openUIVersion,
      });

      return c.json({
        runId,
        conversationId: conversation.id,
      }, 201);
    } catch (err) {
      return c.json({
        error: { code: 'CREATE_FAILED', message: (err as Error).message },
      }, 500);
    }
  });

  // GET /api/runs — list all runs
  app.get('/', (c) => {
    const runs = runManager.listRuns();
    return c.json({ runs });
  });

  // GET /api/runs/:id — get run info
  app.get('/:id', (c) => {
    const runInfo = runManager.getRunInfo(c.req.param('id'));
    if (!runInfo) {
      return c.json({
        error: { code: 'NOT_FOUND', message: `Run not found: ${c.req.param('id')}` },
      }, 404);
    }
    return c.json(runInfo);
  });

  // POST /api/runs/:id/messages — send follow-up message (multi-turn)
  app.post('/:id/messages', async (c) => {
    const parsed = await parseJsonRecord(c);
    if (!parsed.ok) return parsed.response;
    const message = parsed.data['message'];
    if (!isNonBlankString(message)) {
      return badRequest(c, 'message is required');
    }
    const openUIVersion = parsed.data['openUIVersion'];
    if (!isOptionalFiniteNumber(openUIVersion)) {
      return badRequest(c, 'openUIVersion must be a finite number when provided');
    }
    try {
      const runId = c.req.param('id');
      // Only this explicit refusal (before persistence and stdin) permits
      // the client to resubmit the message as a fresh run.
      const info = runManager.getRunInfo(runId);
      if (!info || ['succeeded', 'failed', 'canceled'].includes(info.status)) {
        return c.json({ error: { code: 'RUN_INACTIVE', message: '原任务已结束。' } }, 409);
      }
      if (!runManager.canAcceptMessage(runId)) {
        // Codex may spend seconds exiting after turn_end. Its answer has
        // already flushed and a single-turn child cannot take another prompt.
        const def = getAgentDef(info.agentId);
        if (info.lastStopReason === 'end_turn' && def && !def.multiTurn) {
          return c.json({ error: { code: 'RUN_INACTIVE', message: '原任务已结束。' } }, 409);
        }
        return c.json({ error: { code: 'RUN_BUSY', message: '原任务暂时无法接收消息。' } }, 409);
      }
      const runContext = runManager.getRunContext(runId);

      // Flush pending assistant reply BEFORE inserting user message
      // to ensure correct position ordering in the database.
      runManager.flushPendingReply(runId);

      if (runContext?.conversationId) {
        conversations.appendMessage(runContext.conversationId, {
          id: randomUUID(),
          role: 'user',
          content: message,
          timestamp: Date.now(),
          agentId: runContext.agentId,
        });
      }
      // onTurnComplete callback was registered during createRun() and
      // persists across turns.
      runManager.sendMessage(runId, message, openUIVersion);
      return c.json({ ok: true });
    } catch (err) {
      return c.json({
        error: { code: 'SEND_FAILED', message: (err as Error).message },
      }, 400);
    }
  });

  // DELETE /api/runs/:id — cancel a run
  app.delete('/:id', async (c) => {
    const id = c.req.param('id');
    runManager.cancelRun(id, 'api:delete-run');
    if (!await runManager.waitForStop(id)) {
      return c.json({ error: { code: 'STOPPING', message: '任务仍在停止，请稍后核实。' } }, 409);
    }
    return c.body(null, 204);
  });

  return app;
}
