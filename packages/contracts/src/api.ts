// ─── REST API types ───

/**
 * Chat message for conversation history.
 * Used in CreateRunRequest to pass prior messages for transcript building.
 */
export interface ChatMessage {
  id: string;
  role: 'user' | 'assistant' | 'system';
  content: string;
  timestamp: number;
  agentId?: string;
  runId?: string;
  // Assistant-only fields
  /** Elapsed time of this reply, excluding idle time between turns. Absent for legacy messages. */
  durationMs?: number;
  thinking?: string;
  tools?: ToolEvent[];
  usage?: {
    input?: number;
    output?: number;
    cost?: number;
  };
}

export interface ToolEvent {
  id: string;
  name: string;
  input: unknown;
  result?: string;
  isError?: boolean;
  status: 'running' | 'done' | 'error';
  /** UTF-16 offset in the saved message when the result arrived. */
  textOffset?: number;
}

/** A renderer is advertised by the requesting client, never saved in history.
 * 0 is an explicit opt-out. Missing versions on legacy follow-ups carry no change. */
interface ChatRenderer {
  openUIVersion?: number;
}

export interface CreateRunRequest extends ChatRenderer {
  agentId: string;
  message: string;
  model?: string;
  cwd?: string;
  // Phase 2: Multi-turn conversation
  conversationId?: string;
  history?: ChatMessage[];
}

export interface RewindResendRequest extends ChatRenderer {
  /** New user message content (edited text, or the original for regenerate). */
  newContent: string;
  agentId?: string;
  cwd?: string;
  /** Model override for the replayed run (follows CLI default when absent). */
  model?: string;
}

export interface RewindResendResponse {
  runId: string;
  conversationId: string;
}

export interface DeleteMessagesRequest {
  ids: string[];
}

export interface DeleteMessagesResponse {
  deleted: number;
}

export interface BatchDeleteConversationsRequest {
  ids: string[];
}

export interface BatchDeleteConversationsResponse {
  deleted: number;
}

export interface CreateRunResponse {
  runId: string;
  conversationId?: string;
}

export interface ToolResultRequest {
  toolUseId: string;
  content: string;
}

export interface AgentListResponse {
  agents: import('./agent.js').AgentInfo[];
}

export interface RunListResponse {
  runs: import('./run.js').RunInfo[];
}

export interface HealthResponse {
  status: 'ok';
  version: string;
}

export interface ApiError {
  error: {
    code: string;
    message: string;
  };
}

// ─── Project & Conversation types (Phase 3) ───

export interface Project {
  id: string;
  name: string;
  metadata?: Record<string, unknown>;
  createdAt: number;
  updatedAt: number;
}

export interface Conversation {
  id: string;
  projectId: string;
  title: string | null;
  /** Vault this conversation belongs to; null for channel conversations without one. */
  vaultId?: string | null;
  channelType?: string;
  externalSessionId?: string | null;
  metadata?: Record<string, unknown>;
  createdAt: number;
  updatedAt: number;
  pinnedAt?: number | null;
}

export interface ConversationHistoryItem {
  conversation: Conversation;
  lastMessage: ChatMessage | null;
  messageCount: number;
  vaultId?: string | null;
  vaultName?: string | null;
  /** False when the vault row is gone (vault deleted) but the denormalized name is still available. */
  vaultExists?: boolean;
  /** 该会话里渲染出来的题卡数（0 = 没做过题）。 */
  quizCardCount?: number;
  /** 该会话里答对的题数（按 (fingerprint, question_id) 取最近一次作答去重）。 */
  quizCorrectCount?: number;
}

export interface ProjectListResponse {
  projects: Project[];
}

export interface ConversationListResponse {
  conversations: Conversation[];
}

export interface ConversationHistoryListResponse {
  conversations: ConversationHistoryItem[];
}

export interface ListHistoryQuery {
  /** undefined/null = all conversations; '__none__' = only unassociated (vault_id IS NULL) */
  vaultId?: string | null;
  /** With a concrete vaultId: also include unassociated (vault_id IS NULL) conversations — "this vault + channel chats". */
  includeUnassociated?: boolean;
  /** Full-text search over message content. Empty = skip FTS. */
  query?: string;
  /** updated_at cursor (exclusive). Omit for first page. */
  before?: number;
  limit?: number;
}

export interface ConversationHistoryPage {
  pinnedItems: ConversationHistoryItem[];
  items: ConversationHistoryItem[];
  nextCursor: number | null;
}

export interface UpdateConversationRequest {
  title?: string;
  pinned?: boolean;
}

export interface MessageListResponse {
  messages: ChatMessage[];
}

export interface CreateProjectRequest {
  name: string;
  metadata?: Record<string, unknown>;
}

export interface CreateConversationRequest {
  title?: string;
}
