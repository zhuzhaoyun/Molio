import { Hono } from 'hono';
import type Database from 'better-sqlite3';
import type { CreateProjectRequest } from '@molio/contracts';
import {
  listProjects,
  getProject,
  createProject,
  deleteProject,
  listConversations,
  getConversation,
  createConversation,
  deleteConversation,
  listMessages,
  upsertMessage,
  MessageOwnershipError,
} from '../core/db.js';
import { badRequest, isNonBlankString, isOptionalString, isValidChatMessage, parseJsonRecord, parseOptionalJsonRecord } from './validate.js';

export function projectRoutes(db: Database.Database): Hono {
  const app = new Hono();

  // GET /api/projects — list all projects
  app.get('/', (c) => {
    const projects = listProjects(db);
    return c.json({ projects });
  });

  // POST /api/projects — create a project
  app.post('/', async (c) => {
    const parsed = await parseJsonRecord(c);
    if (!parsed.ok) return parsed.response;
    const name = parsed.data['name'];
    const metadata = parsed.data['metadata'];
    if (!isNonBlankString(name)) {
      return badRequest(c, 'name is required');
    }
    if (metadata !== undefined && (metadata === null || typeof metadata !== 'object' || Array.isArray(metadata))) {
      return badRequest(c, 'metadata must be an object when provided');
    }
    const project = createProject(db, name, metadata as CreateProjectRequest['metadata']);
    return c.json(project, 201);
  });

  // GET /api/projects/:id — get a project
  app.get('/:id', (c) => {
    const project = getProject(db, c.req.param('id'));
    if (!project) {
      return c.json({ error: { code: 'NOT_FOUND', message: 'Project not found' } }, 404);
    }
    return c.json(project);
  });

  // DELETE /api/projects/:id — delete a project (cascades to conversations + messages)
  app.delete('/:id', (c) => {
    deleteProject(db, c.req.param('id'));
    return c.body(null, 204);
  });

  // ─── Conversations ───

  // GET /api/projects/:id/conversations — list conversations
  app.get('/:id/conversations', (c) => {
    const conversations = listConversations(db, c.req.param('id'));
    return c.json({ conversations });
  });

  // POST /api/projects/:id/conversations — create a conversation
  app.post('/:id/conversations', async (c) => {
    const parsed = await parseOptionalJsonRecord(c);
    if (!parsed.ok) return parsed.response;
    const raw = parsed.data;
    if (!isOptionalString(raw['title'])) {
      return badRequest(c, 'title must be a string when provided');
    }
    const conversation = createConversation(db, c.req.param('id'), raw['title']);
    return c.json(conversation, 201);
  });

  // GET /api/projects/:pid/conversations/:cid — get a conversation
  app.get('/:pid/conversations/:cid', (c) => {
    const conversation = getConversation(db, c.req.param('cid'));
    if (!conversation) {
      return c.json({ error: { code: 'NOT_FOUND', message: 'Conversation not found' } }, 404);
    }
    return c.json(conversation);
  });

  // DELETE /api/projects/:pid/conversations/:cid — delete a conversation
  app.delete('/:pid/conversations/:cid', (c) => {
    deleteConversation(db, c.req.param('cid'));
    return c.body(null, 204);
  });

  // ─── Messages ───

  // GET /api/projects/:pid/conversations/:cid/messages — list messages
  app.get('/:pid/conversations/:cid/messages', (c) => {
    const messages = listMessages(db, c.req.param('cid'));
    return c.json({ messages });
  });

  // PUT /api/projects/:pid/conversations/:cid/messages/:mid — upsert a message
  app.put('/:pid/conversations/:cid/messages/:mid', async (c) => {
    const parsed = await parseJsonRecord(c);
    if (!parsed.ok) return parsed.response;
    const msg = parsed.data;
    if (!isValidChatMessage(msg) || !isNonBlankString(msg.id)) {
      return badRequest(c, 'Message must be a valid ChatMessage with a non-blank id');
    }
    const { pid, cid, mid } = c.req.param();
    if (msg.id !== mid) {
      return badRequest(c, 'Message id does not match path parameter');
    }

    const conv = getConversation(db, cid);
    if (!conv || conv.projectId !== pid) {
      return c.json({ error: { code: 'NOT_FOUND', message: 'Conversation not found' } }, 404);
    }

    try {
      upsertMessage(db, cid, msg);
    } catch (err) {
      if (err instanceof MessageOwnershipError) {
        return c.json({ error: { code: 'CONFLICT', message: err.message } }, 409);
      }
      throw err;
    }
    return c.json({ ok: true });
  });

  return app;
}
