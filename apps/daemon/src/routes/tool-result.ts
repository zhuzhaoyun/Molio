import { Hono } from 'hono';
import type { ToolResultRequest } from '@molio/contracts';
import type { RunManager } from '../core/RunManager.js';
import { badRequest, isNonEmptyString, parseJsonRecord } from './validate.js';

export function toolResultRoutes(runManager: RunManager): Hono {
  const app = new Hono();

  // POST /api/runs/:id/tool-result
  app.post('/:id/tool-result', async (c) => {
    const runId = c.req.param('id');

    if (!runManager.hasRun(runId)) {
      return c.json({
        error: { code: 'NOT_FOUND', message: `Run not found: ${runId}` },
      }, 404);
    }

    const parsed = await parseJsonRecord(c);
    if (!parsed.ok) return parsed.response;
    const raw = parsed.data;
    if (!isNonEmptyString(raw['toolUseId'])) {
      return badRequest(c, 'toolUseId is required');
    }
    if (typeof raw['content'] !== 'string') {
      return badRequest(c, 'content must be a string');
    }
    const body = raw as unknown as ToolResultRequest;

    try {
      runManager.submitToolResult(runId, body.toolUseId, body.content);
      return c.json({ ok: true });
    } catch (err) {
      return c.json({
        error: { code: 'CONFLICT', message: (err as Error).message },
      }, 409);
    }
  });

  return app;
}
