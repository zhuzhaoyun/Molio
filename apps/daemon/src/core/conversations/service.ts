import { randomUUID } from 'node:crypto';
import type Database from 'better-sqlite3';
import type { ChatMessage, Conversation } from '@molio/contracts';
import {
  bindUserMessageRun,
  closeConversation,
  createDesktopConversation,
  createExternalConversation,
  getConversation,
  getConversationByExternalSession,
  getLatestUserTurn,
  listMessages,
  upsertMessage,
} from '../db.js';

export interface ExternalConversationKey {
  channelType: string;
  externalSessionId: string;
  title?: string;
  metadata?: Record<string, unknown>;
}

export class ConversationService {
  constructor(private readonly db: Database.Database) {}

  createDesktopConversation(title?: string, vaultId?: string | null, vaultName?: string | null): Conversation {
    return createDesktopConversation(this.db, title, vaultId, vaultName);
  }

  getConversation(conversationId: string): Conversation | null {
    return getConversation(this.db, conversationId);
  }

  getOrCreateExternalConversation(input: ExternalConversationKey): Conversation {
    const existing = getConversationByExternalSession(
      this.db,
      input.channelType,
      input.externalSessionId,
    );
    if (existing) return existing;
    return createExternalConversation(this.db, input);
  }

  listHistory(conversationId: string): ChatMessage[] {
    return listMessages(this.db, conversationId);
  }

  appendUserMessage(conversationId: string, content: string): ChatMessage {
    const message: ChatMessage = {
      id: randomUUID(),
      role: 'user',
      content,
      timestamp: Date.now(),
    };
    upsertMessage(this.db, conversationId, message);
    return message;
  }

  appendMessage(conversationId: string, message: ChatMessage): ChatMessage {
    upsertMessage(this.db, conversationId, message);
    return message;
  }

  bindUserMessageRun(conversationId: string, questionId: string, runId: string): boolean {
    return bindUserMessageRun(this.db, conversationId, questionId, runId);
  }

  /** The first prompt can be saved before createRun assigns an id. Later
   * prompts on a multi-turn process carry that same run id. Test ownership
   * and append atomically so a rewind cannot interleave with a late reply. */
  appendReplyIfCurrent(conversationId: string, questionId: string, reply: ChatMessage): void {
    this.db.transaction(() => {
      const question = getLatestUserTurn(this.db, conversationId);
      if (!question) return;
      const current = question.runId ? question.runId === reply.runId : question.id === questionId;
      if (!current) return;
      this.appendMessage(conversationId, reply);
    })();
  }

  appendAssistantMessage(
    conversationId: string,
    content: string,
    options: { agentId?: string; runId?: string } = {},
  ): ChatMessage {
    const message: ChatMessage = {
      id: randomUUID(),
      role: 'assistant',
      content,
      timestamp: Date.now(),
      agentId: options.agentId,
      runId: options.runId,
    };
    upsertMessage(this.db, conversationId, message);
    return message;
  }

  /**
   * Close the current external session conversation so the next message
   * creates a fresh one. The old conversation is preserved for history viewing.
   * @returns true if a conversation was closed, false if none existed
   */
  closeExternalSession(channelType: string, externalSessionId: string): boolean {
    const existing = getConversationByExternalSession(this.db, channelType, externalSessionId);
    if (!existing) return false;
    closeConversation(this.db, existing.id);
    return true;
  }
}
