import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { mkdtempSync, rmSync } from 'node:fs';
import {
  openDatabase,
  closeDatabase,
  listProjects,
  createProject,
  getProject,
  deleteProject,
  listConversations,
  createConversation,
  deleteConversation,
  CHANNELS_PROJECT_ID,
  createExternalConversation,
  ensureChannelsProject,
  getConversationByExternalSession,
  listMessages,
  upsertMessage,
  MessageOwnershipError,
  appendMessageEvent,
  createVault,
  deleteVault,
  getActiveVaultId,
  setActiveVaultId,
  getKv,
  setKv,
  deleteKv,
} from '../../src/core/db.js';
import type { ChatMessage } from '@molio/contracts';
import type Database from 'better-sqlite3';

describe('SQLite persistence', () => {
  let db: Database.Database;
  let tempDir: string;

  before(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'molio-test-'));
    db = openDatabase(tempDir);
  });

  after(() => {
    closeDatabase();
    rmSync(tempDir, { recursive: true, force: true });
  });

  describe('projects', () => {
    it('should create and list projects', () => {
      const project = createProject(db, 'Test Project');
      assert.ok(project.id);
      assert.equal(project.name, 'Test Project');
      assert.ok(project.createdAt > 0);

      const projects = listProjects(db);
      assert.ok(projects.length >= 1);
      assert.ok(projects.some((p) => p.id === project.id));
    });

    it('should get a project by id', () => {
      const project = createProject(db, 'Get Test');
      const fetched = getProject(db, project.id);
      assert.ok(fetched);
      assert.equal(fetched!.name, 'Get Test');
    });

    it('should return null for non-existent project', () => {
      const fetched = getProject(db, 'non-existent-id');
      assert.equal(fetched, null);
    });

    it('should delete a project', () => {
      const project = createProject(db, 'Delete Me');
      deleteProject(db, project.id);
      const fetched = getProject(db, project.id);
      assert.equal(fetched, null);
    });

    it('should store metadata as JSON', () => {
      const project = createProject(db, 'With Meta', { key: 'value', count: 42 });
      const fetched = getProject(db, project.id);
      assert.ok(fetched);
      assert.deepEqual(fetched!.metadata, { key: 'value', count: 42 });
    });

    it('should hide the system channels project from project lists', () => {
      const systemProject = ensureChannelsProject(db);
      assert.equal(systemProject.id, CHANNELS_PROJECT_ID);

      const projects = listProjects(db);
      assert.equal(projects.some((p) => p.id === CHANNELS_PROJECT_ID), false);
    });
  });

  describe('conversations', () => {
    let projectId: string;

    before(() => {
      const project = createProject(db, 'Conv Test Project');
      projectId = project.id;
    });

    it('should create and list conversations', () => {
      const conv = createConversation(db, projectId, 'Test Conv');
      assert.ok(conv.id);
      assert.equal(conv.projectId, projectId);
      assert.equal(conv.title, 'Test Conv');

      const convs = listConversations(db, projectId);
      assert.ok(convs.length >= 1);
      assert.ok(convs.some((c) => c.id === conv.id));
    });

    it('should create conversation without title', () => {
      const conv = createConversation(db, projectId);
      assert.ok(conv.id);
      assert.equal(conv.title, null);
    });

    it('should create and fetch external channel conversations', () => {
      const conv = createExternalConversation(db, {
        channelType: 'weixin',
        externalSessionId: 'wx-user-1',
        title: '微信 wx-user-1',
        metadata: { source: 'test' },
      });

      assert.equal(conv.projectId, CHANNELS_PROJECT_ID);
      assert.equal(conv.channelType, 'weixin');
      assert.equal(conv.externalSessionId, 'wx-user-1');
      assert.deepEqual(conv.metadata, { source: 'test' });

      const fetched = getConversationByExternalSession(db, 'weixin', 'wx-user-1');
      assert.ok(fetched);
      assert.equal(fetched!.id, conv.id);
      assert.deepEqual(fetched!.metadata, { source: 'test' });
    });

    it('should delete conversation (cascades to messages)', () => {
      const conv = createConversation(db, projectId, 'Delete Conv');
      const msg: ChatMessage = {
        id: 'test-msg-1',
        role: 'user',
        content: 'Hello',
        timestamp: Date.now(),
      };
      upsertMessage(db, conv.id, msg);

      deleteConversation(db, conv.id);

      // Messages should be cascade-deleted
      const messages = listMessages(db, conv.id);
      assert.equal(messages.length, 0);
    });
  });

  describe('messages', () => {
    let projectId: string;
    let conversationId: string;

    before(() => {
      const project = createProject(db, 'Msg Test Project');
      projectId = project.id;
      const conv = createConversation(db, projectId, 'Msg Test Conv');
      conversationId = conv.id;
    });

    it('should insert and list messages in order', () => {
      const userMsg: ChatMessage = {
        id: 'msg-user-1',
        role: 'user',
        content: 'Hello',
        timestamp: Date.now(),
      };
      const assistantMsg: ChatMessage = {
        id: 'msg-asst-1',
        role: 'assistant',
        content: 'Hi there!',
        timestamp: Date.now(),
      };

      upsertMessage(db, conversationId, userMsg);
      upsertMessage(db, conversationId, assistantMsg);

      const messages = listMessages(db, conversationId);
      assert.ok(messages.length >= 2);
      assert.equal(messages[0]!.content, 'Hello');
      assert.equal(messages[1]!.content, 'Hi there!');
    });

    it('should update existing message (upsert)', () => {
      const msg: ChatMessage = {
        id: 'msg-update-1',
        role: 'assistant',
        content: 'Initial',
        timestamp: Date.now(),
      };
      upsertMessage(db, conversationId, msg);

      // Update content
      const updated: ChatMessage = {
        ...msg,
        content: 'Updated content',
      };
      upsertMessage(db, conversationId, updated);

      const messages = listMessages(db, conversationId);
      const found = messages.find((m) => m.id === 'msg-update-1');
      assert.ok(found);
      assert.equal(found!.content, 'Updated content');
    });

    it('should append events to events_json', () => {
      const msg: ChatMessage = {
        id: 'msg-events-1',
        role: 'assistant',
        content: '',
        timestamp: Date.now(),
      };
      upsertMessage(db, conversationId, msg);

      appendMessageEvent(db, 'msg-events-1', { type: 'text_delta', delta: 'Hello' }, 'Hello');
      appendMessageEvent(db, 'msg-events-1', { type: 'text_delta', delta: ' World' }, ' World');

      const messages = listMessages(db, conversationId);
      const found = messages.find((m) => m.id === 'msg-events-1');
      assert.ok(found);
      assert.equal(found!.content, 'Hello World');
    });

    it('should auto-increment position for new messages', () => {
      const conv = createConversation(db, projectId, 'Position Test');

      for (let i = 0; i < 3; i++) {
        upsertMessage(db, conv.id, {
          id: `pos-msg-${i}`,
          role: 'user',
          content: `Message ${i}`,
          timestamp: Date.now(),
        });
      }

      const messages = listMessages(db, conv.id);
      assert.equal(messages.length, 3);
      assert.equal(messages[0]!.content, 'Message 0');
      assert.equal(messages[1]!.content, 'Message 1');
      assert.equal(messages[2]!.content, 'Message 2');
    });

    it('should throw MessageOwnershipError on cross-conversation upsert without touching original message or tools', () => {
      const convA = createConversation(db, projectId, 'Owner Conv');
      const convB = createConversation(db, projectId, 'Other Conv');
      const bigPayload = 'Z'.repeat(9_500);

      upsertMessage(db, convA.id, {
        id: 'owned-msg-1',
        role: 'assistant',
        content: 'Owner text',
        timestamp: Date.now(),
        tools: [{ id: 't1', name: 'Bash', input: {}, status: 'done', result: bigPayload }],
      });

      assert.throws(
        () =>
          upsertMessage(db, convB.id, {
            id: 'owned-msg-1',
            role: 'assistant',
            content: 'Tampered text',
            timestamp: Date.now(),
            tools: [{ id: 't2', name: 'Write', input: {}, status: 'done', result: 'tampered' }],
          }),
        (err: unknown) =>
          err instanceof MessageOwnershipError &&
          err.code === 'MESSAGE_OWNERSHIP_CONFLICT' &&
          err.messageId === 'owned-msg-1' &&
          err.conversationId === convB.id &&
          err.ownerConversationId === convA.id,
      );

      const ownerMsgs = listMessages(db, convA.id);
      assert.equal(ownerMsgs.length, 1);
      assert.equal(ownerMsgs[0]!.content, 'Owner text');
      assert.equal(ownerMsgs[0]!.tools?.[0]?.result, bigPayload);
      assert.deepEqual(listMessages(db, convB.id), []);
    });
  });

  describe('migration idempotency', () => {
    it('should not fail when openDatabase is called twice on the same directory', () => {
      // First open already happened in before(); close and reopen to simulate restart
      closeDatabase();
      // Reopen — this runs all migrations again; must not throw
      db = openDatabase(tempDir);
      assert.ok(db);
      // Verify the database is still functional
      const project = createProject(db, 'Post-reopen Test');
      assert.ok(project.id);
      const fetched = getProject(db, project.id);
      assert.ok(fetched);
      assert.equal(fetched!.name, 'Post-reopen Test');
    });
  });

  describe('foreign key cascades', () => {
    it('should cascade delete project → conversations → messages', () => {
      const project = createProject(db, 'Cascade Test');
      const conv = createConversation(db, project.id, 'Cascade Conv');
      upsertMessage(db, conv.id, {
        id: 'cascade-msg',
        role: 'user',
        content: 'Will be deleted',
        timestamp: Date.now(),
      });

      deleteProject(db, project.id);

      // Conversation should be gone
      const convs = listConversations(db, project.id);
      assert.equal(convs.length, 0);

      // Messages should be gone
      const messages = listMessages(db, conv.id);
      assert.equal(messages.length, 0);
    });
  });

  describe('kv store', () => {
    it('should set, get, and delete a key', () => {
      assert.equal(getKv(db, 'missing'), null);
      setKv(db, 'foo', 'bar');
      assert.equal(getKv(db, 'foo'), 'bar');
      // Upsert — second set overwrites
      setKv(db, 'foo', 'baz');
      assert.equal(getKv(db, 'foo'), 'baz');
      deleteKv(db, 'foo');
      assert.equal(getKv(db, 'foo'), null);
    });
  });

  describe('active vault', () => {
    it('should default to null and round-trip an id', () => {
      assert.equal(getActiveVaultId(db), null);
      const vault = createVault(db, 'Active Test', join(tempDir, 'active-test-vault'));
      setActiveVaultId(db, vault.id);
      assert.equal(getActiveVaultId(db), vault.id);
      // Clear via null
      setActiveVaultId(db, null);
      assert.equal(getActiveVaultId(db), null);
    });

    it('should clear active-vault when its vault is deleted', () => {
      const vault = createVault(db, 'Doomed', join(tempDir, 'doomed-vault'));
      setActiveVaultId(db, vault.id);
      assert.equal(getActiveVaultId(db), vault.id);

      deleteVault(db, vault.id);
      // deleteVault self-clears the active-vault pointer
      assert.equal(getActiveVaultId(db), null);
    });
  });
});
