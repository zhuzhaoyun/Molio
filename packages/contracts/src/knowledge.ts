/**
 * Knowledge Base shared types — vaults, file tree, file content.
 */

// ─── Import size limits (single source of truth) ───
// Previously duplicated as magic numbers in daemon import route + two web
// pre-flight checks; drift between them showed up as misleading errors.
// 2026-09-25: 50MB → 100MB — docling itself handles 200MB+ PDFs, the upload
// layer was the only bottleneck. Scanned books routinely exceed 50MB.
/** Per-file import cap. Enforced by the daemon import route and mirrored by the web pre-flight checks. */
export const MAX_IMPORT_FILE_SIZE = 100 * 1024 * 1024; // 100MB
/** Whole-request Content-Length backstop for one import batch — loose enough
 *  for several large files in a single upload, tight enough to abort abuse. */
export const MAX_IMPORT_BATCH_SIZE = MAX_IMPORT_FILE_SIZE * 4; // 400MB

export interface Vault {
  id: string;
  name: string;
  path: string; // Local filesystem absolute path
  description?: string;
  fileCount?: number; // Omitted by metadata-only vault listings.
  /**
   * true = 磁盘上该路径已不存在（或不是目录）。daemon 在读取 vault 列表 /
   * active-vault 时计算——文件夹被用户移动、改名、删除后，注册记录仍在，
   * UI 据此给出「重新定位」引导而不是呈现一个静默的空库。
   */
  pathMissing?: boolean;
  createdAt: number;
}

/** PATCH /api/knowledge/vaults/:id — 迁移 vault 到新路径（文件夹被移动后重新定位）。 */
export interface RelocateVaultRequest {
  /** 新的本地绝对路径；必须已存在且是目录。 */
  path: string;
}

export interface TreeNode {
  name: string; // File or directory name
  path: string; // Relative path from vault root
  type: 'file' | 'directory';
  children?: TreeNode[]; // Only for directories
  size?: number; // Only for files (bytes)
  modifiedAt?: number; // Only for files (epoch ms)
  /**
   * Only for directories: true when the whole subtree was pruned by the
   * per-directory entry cap (MAX_DIR_ENTRIES) — children is empty but the
   * folder is NOT genuinely empty. The tree UI shows a "too many files"
   * hint instead of a silent blank, which users read as "click did nothing".
   */
  pruned?: boolean;
  /**
   * Version-tracking status relative to the last ingest commit.
   * Only present once the vault has a `.git` repo (i.e. wiki has been used).
   * - `pending`: file never committed (not yet ingested into wiki)
   * - `tracked-clean`: committed, source unchanged since
   * - `tracked-modified`: committed, but source changed since (re-ingest advised)
   */
  ingestStatus?: IngestStatus;
}

/**
 * Ingest status of a vault file, derived from git HEAD vs workdir.
 * See {@link TreeNode.ingestStatus}.
 */
export type IngestStatus = 'pending' | 'tracked-clean' | 'tracked-modified';

export interface FileContent {
  /** Opaque version of the exact file read. Required for editor saves. */
  revision?: string;
  path: string; // Relative path from vault root
  content: string; // Empty for binary files (use raw file URL instead); empty + tooLarge when over cap
  size: number;
  modifiedAt: number;
  mimeType?: string; // e.g. "image/png", "application/pdf"
  /** Detected text encoding, e.g. 'utf-8' | 'gb18030' | 'big5' | 'shift-jis'. */
  encoding?: string;
  /** True when size > MAX_VIEW_SIZE — content is empty; UI shows a "too large" card. */
  tooLarge?: boolean;
  /** Present when the file is a mind-map source (.xmind): content is a parsed read-only outline. */
  kind?: 'mindmap';
  /** Mind-map parse failure code (XMIND_ENCRYPTED / XMIND_INVALID / XMIND_TOO_LARGE); content then holds a human-readable warning. */
  parseError?: string;
}

export interface KbHistoryEntry {
  id: string;
  vaultId: string;
  action: 'ingest' | 'lint' | 'edit' | 'import';
  detail: string;
  createdAt: number;
}

// ─── Request types ───

export interface CreateVaultRequest {
  name: string;
  path: string;
  description?: string;
}

// ─── Response types ───

export interface VaultListResponse {
  vaults: Vault[];
}

export interface FileTreeResponse {
  tree: TreeNode[];
}

export interface KbHistoryListResponse {
  history: KbHistoryEntry[];
}

/**
 * POST /api/knowledge/sample-vault response.
 * Idempotent: when the sample vault already exists, `created` is false and the
 * existing vault is returned without rewriting any files.
 */
export interface SampleVaultResponse {
  vault: Vault;
  /** Vault-relative path of the entry document, e.g. '开始使用.md'. */
  entryFile: string;
  created: boolean;
}

// ─── Wiki types ───

export type WikiOperationType = 'build' | 'ingest' | 'lint' | 'query' | 'save';

export interface WikiStatusResponse {
  initialized: boolean;
  indexExists: boolean;
  wikiDirExists: boolean;
}

export interface WikiBuildRequest {
  agentId: string;
  model?: string;
}

export interface WikiIngestRequest {
  agentId: string;
  filePath: string;
  model?: string;
}

export interface WikiLintRequest {
  agentId: string;
  model?: string;
}

export interface WikiQueryRequest {
  agentId: string;
  message: string;
  model?: string;
}

export interface WikiSaveRequest {
  agentId: string;
  message?: string;
  model?: string;
}

export interface WikiRunResponse {
  runId: string;
}

// ─── Graph types ───

export interface GraphNode {
  key: string;
  label: string;
  path: string;
  linkCount: number;
  nodeType?: string;
  /** frontmatter 的 tags 列表（块列表/行内列表/单值三种写法都收；无标签、缺 frontmatter 或文件不可读时缺省）。死链节点不带。 */
  tags?: string[];
  deadLink?: boolean;
}

export interface GraphEdge {
  source: string;
  target: string;
}

export interface DeadLinkInfo {
  sourceFile: string;
  targetName: string;
}

/**
 * 局部图 scope：
 * - file：单文档 1 跳邻域（depth 预留，当前仅支持 1）
 * - dir：文件夹（递归）子图
 */
export type GraphScope =
  | { type: 'file'; path: string; depth?: number }
  | { type: 'dir'; path: string };

export interface GraphData {
  nodes: GraphNode[];
  edges: GraphEdge[];
  deadLinks: DeadLinkInfo[];
  /** 仅局部图接口回填：file=圆心单点；dir=子图全部节点；空图=[]。全量图不设。 */
  focusNodes?: string[];
  /**
   * trunk 视图（T1）社区发现结果，随全量图一起算进缓存、一起失效
   * （设计 docs/2026-11-15-graph-trunk-view-design.md §4.1）。
   * 局部图接口不携带；旧缓存条目没有该字段 = web fail-open 不启用 trunk。
   */
  communities?: GraphCommunities;
  /**
   * 布局种子（H3）：daemon worker 预跑同款力配方的近终态坐标，全量图端点 best-effort 携带
   * （覆盖率不足/预跑未完成时缺省）；缺失 = 浏览器回退现状（d3 黝始化 + 全量 reheat）。
   * 局部图端点不携带。坐标取整 1 位小数。
   */
  positions?: import('./graph-layout.js').GraphPositions;
}

/** trunk 对象 id 空间：簇（含「其他」容器）= "c1".."cn"（按成员最小 key 排序编号）；hub = 节点 key（相对路径，恒以 .md 结尾，无碰撞）。 */
export interface GraphCluster {
  /** 一级 "c1".."cn"；子域 "c3.c1"（父簇 id + "." + 序号，父簇内唯一） */
  id: string;
  /** 簇名「类别 · 代表篇」：目录众数（同级唯一时）→ frontmatter tags 众数（剔除通用）→
   *  「类别 · 代表篇」/ 仅代表篇 → 「簇 #n」；残余重名代表篇带目录，仍重名追加 ·size。
   *  子域同规则但目录前缀取 2 级、全集为父簇成员。设计 docs/2026-12-11-graph-cluster-naming-design.md §4.1 */
  label: string;
  /** 节点 key；hub 不在内，死链幻影/孤立/碎屑不在内。有 children 时 ∪ children.memberIds ≡ 本簇 memberIds（覆盖不变量，「其他·N」兜底） */
  memberIds: string[];
  /** = memberIds.length */
  size: number;
  /** 子域（递归分级，深度 ≤2）：仅 size > CLUSTER_RECURSE_CAP 的大簇携带；不可再分则缺省。另一来源：「其他」容器（2026-12-02）——超过一级簇上限的真簇按块折进容器，children=超额簇原样（成员不落碎屑、可下钻） */
  children?: GraphCluster[];
}

/** trunk 聚合边：簇⇄簇 / 簇⇄hub / hub⇄hub；簇内边不计 */
export interface GraphCommunityLink {
  /** 簇 id 或 hub key */
  source: string;
  /** 簇 id 或 hub key */
  target: string;
  /** 两端对象成员间的真实边数 */
  weight: number;
}

export interface GraphCommunities {
  clusters: GraphCluster[];
  hubIds: string[];
  links: GraphCommunityLink[];
  /** 碎屑（<最小簇成员数）+ 孤立 + 死链幻影合计，trunk 不渲染但显示数字 */
  crumbCount: number;
  /** 最大簇吞掉 >50% 非 hub 节点 → "degenerate"（web 端提示「簇结构不明显」） */
  quality: 'ok' | 'degenerate';
  /** 「其他」容器（含溢出落碎屑的）持有成员占非 hub 输入的比例（0-1，degenerate 判据②的
   *  数值）。web 端按库规模分治横幅文案用（巨库不劝「看原图」，改纯告知百分比）。
   *  旧 payload 缺省 = web 兜底不带百分比的文案 */
  otherHeldShare?: number;
}

// ─── Search ───

export interface SearchResult {
  filePath: string;   // vault 相对路径
  fileName: string;   // basename
  snippet: string;    // 关键词前后各 30 字符
  /**
   * 命中来源（检索三期切片②）：fts=字面榜、vec=纯语义、hybrid=双榜同 hit。
   * 仅在 daemon 注入向量侧（opts.vec）时出现——未注入/模型不可用的响应保持
   * legacy 形状（无此字段）。UI 暂不消费，供续篇归因与后续来源标签用。
   */
  source?: 'fts' | 'vec' | 'hybrid';
}

export interface SearchResponse {
  results: SearchResult[];
  truncated: boolean; // 是否因 limit 截断
}

// ─── External source roots ───

/**
 * A read-only external folder mounted into a vault under `external/<label>`.
 *
 * Mirrors the registry row; `valid` is not persisted but computed per response
 * (target still on disk and its mount link intact) — false means the UI should
 * offer an unmount rather than pretend the folder is still readable.
 */
export interface ExternalRoot {
  id: string;
  vaultId: string;
  label: string;
  target: string; // Absolute path of the source folder
  valid: boolean; // false when the target no longer exists on disk
  createdAt: number;
}

export interface ExternalRootsResponse {
  roots: ExternalRoot[];
}

export interface AddExternalRootRequest {
  target: string;
  label?: string;
}

/** 一次提交里单题的作答记录。 */
export interface QuizAttemptInput {
  questionId: string;
  chosen: string[];
  correct: boolean;
}

/** POST /api/quiz/attempts 的请求体。 */
export interface SaveQuizAttemptsRequest {
  vaultId?: string | null;
  /** 题目内容指纹（SHA-256 hex，不含 title/引导语）。 */
  quizFingerprint: string;
  conversationId?: string | null;
  attempts: QuizAttemptInput[];
}
