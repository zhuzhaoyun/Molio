import { randomUUID } from 'node:crypto';
import type { ChatMessage } from '@molio/contracts';
import type { RunManager } from '../RunManager.js';
import type { ConversationService } from './service.js';

export interface StartRunOptions {
  agentId: string;
  message: string;
  conversationId: string;
  history?: ChatMessage[];
  openUIVersion?: number;
  cwd?: string;
  model?: string;
}

/**
 * Start a fresh turn for POST /api/runs. Rewinds defer their replacement
 * until startup succeeds. Both paths guard against stale replies.
 *
 * Wiki retrieval is NOT injected here: it lives in the on-demand `wiki-query`
 * skill (triggered by the vault's .claude/CLAUDE.md rule + the KB qa panel),
 * replacing the old `--append-system-prompt-file` QUERY-frame injection that
 * the CLI silently dropped (the frame never reached the model).
 */
export async function startConversationRun(
  conversations: ConversationService,
  runManager: RunManager,
  opts: StartRunOptions,
): Promise<string> {
  const questionId = randomUUID();
  conversations.appendMessage(opts.conversationId, {
    id: questionId,
    role: 'user',
    content: opts.message,
    timestamp: Date.now(),
    agentId: opts.agentId,
  });

  const conversationId = opts.conversationId;
  const agentId = opts.agentId;

  const runId = await runManager.createRun({
    agentId,
    message: opts.message,
    model: opts.model,
    cwd: opts.cwd,
    conversationId,
    history: opts.history,
    openUIVersion: opts.openUIVersion,
    onTurnComplete: (text, tools, rid) => {
      // Defense-in-depth: if the run has already been cancelled (e.g. by the
      // rewind-resend endpoint), drop the late reply so it cannot land after
      // the new user message and produce an orphan assistant turn. cancelRun
      // sets run.status = 'canceled' synchronously, so isTerminal returns true
      // immediately.
      if (runManager.isTerminal(rid)) return;
      // Tool-only turns persist too — a turn that wrote files but produced no
      // prose still deserves its process record in history reload.
      if (!text && tools.length === 0) return;
      conversations.appendReplyIfCurrent(conversationId, questionId, {
        id: randomUUID(),
        role: 'assistant',
        content: text,
        timestamp: Date.now(),
        agentId,
        runId: rid,
        tools: tools as ChatMessage['tools'],
      });
    },
  });

  // Rewind can win the race while createRun is resolving the CLI. Never
  // resurrect its deleted question or leave an unowned process running.
  try {
    if (!conversations.bindUserMessageRun(conversationId, questionId, runId)) {
      throw new Error('Question was replaced during startup');
    }
  } catch (err) {
    runManager.cancelRun(runId, 'conversation:question-unavailable');
    throw err;
  }
  return runId;
}
