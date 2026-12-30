// @molio/contracts — shared types for daemon, web, and desktop

// AI 权限模式（值导出，daemon 校验共用）
export { AI_PERMISSION_MODES } from './agent.js';

export type { AccessSession, AdminLoginRequest } from './access.js';

export type {
  RuntimeAgentDef,
  RuntimeModelOption,
  RuntimeBuildOptions,
  RuntimeContext,
  AiPermissionMode,
  AgentDetectSource,
  AgentInfo,
  InstallEvent,
  InstallSource,
  NpmNativeInstallSource,
  ScriptInstallSource,
  NpmJsInstallSource,
  PlatformRequirement,
  InstallConfig,
  InstallPhase,
  ErrorCategory,
} from './agent.js';

export type {
  AgentEvent,
  UsageInfo,
  StreamHandler,
  ActivityInfo,
  SubagentActivity,
  ApiRetryInfo,
} from './event.js';

export type {
  RunStatus,
  RunInfo,
} from './run.js';

export type {
  CreateRunRequest,
  CreateRunResponse,
  RewindResendRequest,
  RewindResendResponse,
  BatchDeleteConversationsRequest,
  BatchDeleteConversationsResponse,
  DeleteMessagesRequest,
  DeleteMessagesResponse,
  ToolResultRequest,
  AgentListResponse,
  RunListResponse,
  HealthResponse,
  ApiError,
  // Phase 2: Multi-turn
  ChatMessage,
  ToolEvent,
  // Phase 3: Persistence
  Project,
  Conversation,
  ConversationHistoryItem,
  ListHistoryQuery,
  ConversationHistoryPage,
  ProjectListResponse,
  ConversationListResponse,
  ConversationHistoryListResponse,
  MessageListResponse,
  CreateProjectRequest,
  CreateConversationRequest,
  UpdateConversationRequest,
} from './api.js';

export type { SSEEnvelope } from './sse.js';

export type {
  User,
  Entitlement,
  AuthStatus,
  SendCodeRequest,
  SendCodeResponse,
  VerifyRequest,
  TokenPair,
  VerifyResponse,
  RefreshRequest,
  RefreshResponse,
  MeResponse,
  UpdateMeRequest,
  SessionDeleteResponse,
  AccountDeleteResponse,
} from './auth.js';

export type {
  Vault,
  TreeNode,
  IngestStatus,
  FileContent,
  KbHistoryEntry,
  CreateVaultRequest,
  RelocateVaultRequest,
  VaultListResponse,
  FileTreeResponse,
  KbHistoryListResponse,
  SampleVaultResponse,
  // Wiki
  WikiOperationType,
  WikiStatusResponse,
  WikiBuildRequest,
  WikiIngestRequest,
  WikiLintRequest,
  WikiQueryRequest,
  WikiSaveRequest,
  WikiRunResponse,
  // Graph
  GraphNode,
  GraphEdge,
  GraphData,
  GraphScope,
  DeadLinkInfo,
  GraphCluster,
  GraphCommunityLink,
  GraphCommunities,
  // Search
  SearchResult,
  SearchResponse,
  // External source roots
  ExternalRoot,
  ExternalRootsResponse,
  AddExternalRootRequest,
  // Quiz attempts
  QuizAttemptInput,
  SaveQuizAttemptsRequest,
} from './knowledge.js';

// Quiz 交互块协议（```quiz 围栏）+ 消息分段——daemon 与 web 共用同一套判定口径。
export {
  QUIZ_PROTOCOL_VERSION,
  MAX_QUIZ_RAW_CHARS,
  MAX_QUIZ_QUESTIONS,
  MAX_QUIZ_OPTIONS,
  MAX_FILL_ANSWERS,
  MAX_SUBJECT_POINTS,
  MAX_SUBJECT_POINT_CHARS,
  MAX_QUIZ_KEY_CHARS,
  MAX_QUIZ_ID_CHARS,
  isSubjectQuestion,
  quizStemOf,
  parseQuizBlock,
  normalizeFillText,
  isFillAnswerCorrect,
  gradeQuiz,
  countQuizAnswered,
  canonicalQuizJson,
  computeQuizFingerprint,
  quizStorageKey,
  parseStoredQuizState,
  stripQuizForStreaming,
  countQuizCards,
} from './quiz.js';

export type {
  QuizQuestionType,
  QuizOption,
  QuizSource,
  QuizQuestion,
  Quiz,
  InvalidQuestion,
  QuizParseResult,
  QuizSelections,
  QuizGrade,
} from './quiz.js';

export { WIKI_QUERY_DIRECTIVE } from './kbQuery.js';
export { scanFences, splitContent, stripQuizFences } from './messageSegments.js';
export type { Segment } from './messageSegments.js';

export type {
  SkillKind,
  SkillManifestEntry,
  CreateSkillRequest,
  UpdateSkillRequest,
  UpdateSkillCustomInstructionsRequest,
  QuarantineSource,
  SkillQuarantineEvent,
  SkillQuarantineListResponse,
  ImportSkillRequest,
  PrefillRequest,
  PrefillResult,
  SkillImportIssueCode,
  SkillImportIssue,
  SkillImportPreview,
  SkillImportConflict,
  SkillImportPreviewResponse,
  SkillListResponse,
  SkillResponse,
  SkillDetailResponse,
  PrefillResponse,
  HubSkillSummary,
  HubSkillsQuery,
  HubSkillsListResponse,
  HubCategory,
  HubCategoriesResponse,
  InstallHubSkillRequest,
  InstallHubSkillResponse,
  HubSkillDetailQuery,
  HubSkillDetail,
  HubSkillDetailResponse,
} from './skill.js';

// SKILL.md generate/parse primitives (runtime values, shared daemon ↔ web).
export { generateSkillMd, stripFrontmatter, parseSkillMd, deriveSkillName } from './skillmd.js';
export type { ParsedSkillMd } from './skillmd.js';

export {
  MARKET_TAGS,
  MARKET_ICONS,
  MARKET_TINTS,
} from './market.js';

export { CODEX_EFFORTS, CODEX_PROVIDER_PRESETS, getCodexPreset } from './codex-provider.js';
export type {
  CodexModel, CodexSettings, CodexWireApi,
  CodexPresetId,
  CodexProviderPreset,
} from './codex-provider.js';

export { HERMES_PROVIDER_PRESETS, getHermesPreset } from './hermes-provider.js';
export type {
  HermesPresetId,
  HermesProviderPreset,
} from './hermes-provider.js';
export type {
  MarketTag,
  MarketIcon,
  MarketTint,
  MarketListingSource,
  MarketListingStatus,
  MarketContent,
  MarketContentFact,
  MarketContentTheme,
  MarketContentQuestion,
  MarketContentSample,
  MarketContentPositioning,
  MarketContentDelivery,
  MarketContentReview,
  MarketContentSeo,
  MarketListing,
  MarketMyListing,
  MarketUploadTarget,
  MarketCreateRequest,
  MarketCreateResponse,
  MarketMyResponse,
  MarketRoleResponse,
  MarketDownloadResponse,
  MarketPurchase,
  MarketPurchasesResponse,
  MarketPublishSuggestion,
} from './market.js';

// Value exports — shared limits (single source of truth)
export { MAX_IMPORT_FILE_SIZE, MAX_IMPORT_BATCH_SIZE } from './knowledge.js';

export { INITIAL_MARKET_TAXA } from './market.js';
export type { MarketTaxon, MarketTaxonomy } from './market.js';

export { marketCatalogView } from './catalog.js';
export type { CatalogQuery } from './catalog.js';

// 图谱布局配方（H3 种子）——常量/纯函数/类型，零运行时依赖
export {
  GRAPH_LAYOUT_RECIPE,
  LARGE_GRAPH_NODES,
  collideRadiusValue,
  autoLinkStrength,
  REFINE_ALPHA_FULL,
  REFINE_ALPHA_PARTIAL,
  REFINE_ALPHA_DECAY,
  REFINE_COVERAGE,
} from './graph-layout.js';
export type { GraphPositions } from './graph-layout.js';
// Molio Doctor 自助诊断
export type {
  DiagnosticLevel,
  DiagnosticActionCode,
  DiagnosticAction,
  DiagnosticItem,
  DiagnosticsReport,
  SupportBundleResult,
} from './diagnostics.js';

export type StorageScope = 'all' | 'logs' | 'downloads' | 'wiki' | 'database';
export interface StoragePressure {
  path: string;
  free: number;
}
export interface LegacyScan {
  items: { token: string; vault: string; file: string; copy: string; bytes: number }[];
  retained: number;
  blocked: number;
  failed: number;
}
export type VaultStorageReason = 'unavailable' | 'busy' | 'locked' | 'changed';
export interface VaultStorage {
  id: string;
  name: string;
  path: string;
  bytes: number | null;
  free: number | null;
  eligible: number;
  reason?: VaultStorageReason;
}
export interface StorageReceipt {
  id: string;
  at: number;
  bytes: number;
  total: number;
  failed: number;
  manual: boolean;
  vault?: string;
  deferred?: { name: string; reason: VaultStorageReason }[];
  details: Partial<Record<Exclude<StorageScope, 'all'> | 'legacy' | 'cache', number>>;
}
export interface StorageReport {
  auditDir: string;
  auditWarning: boolean;
  preview: string;
  history: StorageReceipt[];
  searchModel: number;
  voiceModel: number;
  breakdown: Record<'logs' | 'downloads' | 'wiki', number>;
  pressure: StoragePressure | null;
  enabled: boolean;
  dataDir: string;
  free: number | null;
  database: number;
  reusable: number;
  logs: number;
  models: number;
  runtimes: number;
  recovery: number;
  cache: number;
  vaults: VaultStorage[];
  /** Shared with other programs. Excluded from totals and cleanup. */
  doclingShared: number | null;
  pending: number;
  eligible: number;
  skipped: number;
  busy: boolean;
  last: StorageReceipt | null;
}
