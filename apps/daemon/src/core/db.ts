/**
 * SQLite persistence layer for projects, conversations, and messages.
 * Adapted from open-design's db.ts, simplified for Molio's scope.
 *
 * Database file: ~/.molio/app.sqlite (WAL mode, foreign keys)
 */

import { createPayloadTables, loadTools, storeTools } from './tool-payloads.js';
import Database from 'better-sqlite3';
import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';
import { molioDataDir } from './data-dir.js';
import { randomUUID } from 'node:crypto';
import type { ChatMessage, Project, Conversation, ConversationHistoryItem, ConversationHistoryPage, ListHistoryQuery, Vault, KbHistoryEntry, ExternalRoot } from '@molio/contracts';
import { quizTracesByConversation } from './quiz-trace.js';

export type SqliteDb = Database.Database;

export const CHANNELS_PROJECT_ID = '__molio_channels__';
export const DESKTOP_PROJECT_ID = '__molio_desktop__';

const dataRoots = new WeakMap<SqliteDb, string>();
export function databaseDataRoot(db: SqliteDb): string {
  return dataRoots.get(db) ?? path.dirname(db.name);
}

let dbInstance: SqliteDb | null = null;
let dbFile: string | null = null;

/**
 * Migrate legacy data directory from ~/.kge to ~/.molio.
 * Only runs once: if ~/.molio doesn't exist but ~/.kge does, rename it.
 */
function migrateLegacyDir(): void {
  const legacyDir = path.join(os.homedir(), '.kge');
  const newDir = path.join(os.homedir(), '.molio');

  if (!fs.existsSync(legacyDir) || fs.existsSync(newDir)) return;

  try {
    fs.renameSync(legacyDir, newDir);
    console.log(`Migrated data directory: ${legacyDir} → ${newDir}`);
  } catch (err) {
    console.error(`Failed to migrate ${legacyDir} → ${newDir}:`, err);
  }
}

/**
 * Open (or return existing) SQLite database.
 * Creates the data directory and runs migrations on first open.
 */
export function openDatabase(dataDir?: string): SqliteDb {
  // MOLIO_DATA_DIR：数据目录环境钩子（E2E 用洁净目录，避免与真实 ~/.molio
  // 共库——测试建删 vault 不再读写用户数据，也免去重型真实 vault 的同步扫描）。
  // 显式参数优先级最高。
  if (!dataDir && !process.env['MOLIO_DATA_DIR']?.trim()) migrateLegacyDir();

  const dir = dataDir ?? molioDataDir();
  const pointer = path.join(dir, 'database-location.json');
  let file = path.join(dir, 'app.sqlite');
  const config = fs.lstatSync(pointer, { throwIfNoEntry: false });
  if (config) {
    if (!config.isFile()) throw Error('数据库位置配置无效');
    const location = JSON.parse(fs.readFileSync(pointer, 'utf8')).dir;
    if (!path.isAbsolute(location) || path.basename(location) !== 'Molio-Database') throw Error('数据库位置配置无效');
    file = path.join(location, 'app.sqlite');
    if (!fs.lstatSync(location, {throwIfNoEntry:false})?.isDirectory() ||
        !fs.lstatSync(file, {throwIfNoEntry:false})?.isFile()) throw Error('找不到迁移后的数据库，请连接存储磁盘。');
  }

  if (dbInstance && dbFile === file) return dbInstance;
  if (dbInstance) closeDatabase();

  fs.mkdirSync(dir, { recursive: true });
  const db = new Database(file);
  if (db.pragma('page_count', { simple: true }) === 0) db.pragma('auto_vacuum = INCREMENTAL');
  db.pragma('journal_mode = WAL');
  db.pragma('foreign_keys = ON');

  assertSqliteVersion(db);
  migrate(db);
  dataRoots.set(db, dir);
  dbInstance = db;
  dbFile = file;
  syncVaultsSnapshot(db);
  return db;
}

export function closeDatabase(_db?: SqliteDb): void {
  if (!dbInstance) return;
  dbInstance.close();
  dbInstance = null;
  dbFile = null;
}

function migrate(db: SqliteDb): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS projects (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      metadata_json TEXT,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS conversations (
      id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL,
      title TEXT,
      channel_type TEXT NOT NULL DEFAULT 'desktop',
      external_session_id TEXT,
      metadata_json TEXT,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      FOREIGN KEY(project_id) REFERENCES projects(id) ON DELETE CASCADE
    );

    CREATE INDEX IF NOT EXISTS idx_conv_project
      ON conversations(project_id, updated_at DESC);

    CREATE TABLE IF NOT EXISTS messages (
      id TEXT PRIMARY KEY,
      conversation_id TEXT NOT NULL,
      role TEXT NOT NULL,
      content TEXT NOT NULL,
      agent_id TEXT,
      run_id TEXT,
      agent_name TEXT,
      events_json TEXT,
      started_at INTEGER,
      ended_at INTEGER,
      position INTEGER NOT NULL,
      created_at INTEGER NOT NULL,
      FOREIGN KEY(conversation_id) REFERENCES conversations(id) ON DELETE CASCADE
    );

    CREATE INDEX IF NOT EXISTS idx_messages_conv
      ON messages(conversation_id, position);

    CREATE TABLE IF NOT EXISTS vaults (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      path TEXT NOT NULL UNIQUE,
      description TEXT,
      created_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS kb_history (
      id TEXT PRIMARY KEY,
      vault_id TEXT NOT NULL,
      action TEXT NOT NULL,
      detail TEXT,
      created_at INTEGER NOT NULL,
      FOREIGN KEY(vault_id) REFERENCES vaults(id) ON DELETE CASCADE
    );

    CREATE INDEX IF NOT EXISTS idx_kb_history_vault
      ON kb_history(vault_id, created_at DESC);

    -- Registry of external folders mounted into a vault as read-only "source
    -- roots" (task 1: storage only — the scanner/boundary checks/routes/UI
    -- consume these rows later). label is the user-facing mount name and is
    -- unique per vault; target is the absolute path outside the vault.
    CREATE TABLE IF NOT EXISTS vault_external_roots (
      id TEXT PRIMARY KEY,
      vault_id TEXT NOT NULL,
      label TEXT NOT NULL,
      target TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      UNIQUE (vault_id, label),
      FOREIGN KEY(vault_id) REFERENCES vaults(id) ON DELETE CASCADE
    );

    -- Global skill library: metadata + the master switch (replaces the old
    -- ~/.molio/skills/manifest.json). kind: 'bundled' (multi-file, shipped) |
    -- 'library' (single-file, user-managed). A skill body stays a file; this
    -- table only holds config. The core column is LEGACY: older versions
    -- marked the built-in writing trio with core=1; those skills were removed
    -- and the column stays only as the guard for the startup retirement
    -- delete (builtin.ts). New rows always carry the DEFAULT 0.
    CREATE TABLE IF NOT EXISTS skills (
      id          TEXT PRIMARY KEY,
      name        TEXT NOT NULL,
      description TEXT NOT NULL DEFAULT '',
      kind        TEXT NOT NULL DEFAULT 'library',
      core        INTEGER NOT NULL DEFAULT 0,
      built_in    INTEGER NOT NULL DEFAULT 0,
      enabled     INTEGER NOT NULL DEFAULT 1,
      -- User custom-instruction overlay (自定义指令): NULL = none. Applied at
      -- sync time as a sentinel-wrapped tail block, never edited in place.
      custom_instructions TEXT,
      created_at  INTEGER NOT NULL,
      updated_at  INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS kv (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL,
      updated_at INTEGER NOT NULL
    );

    -- Skill-hub (skillhub.cn) install registry: which hub skills are installed
    -- and which local skill row they became. Identity is (namespace, slug) —
    -- hub slugs are NOT globally unique, same-slug skills from different
    -- namespaces coexist. Lets the store UI show an "installed/update" state
    -- and lets reinstall refresh the same skill id in place (keeping the
    -- master-switch state). Deleting the skill row removes the mapping
    -- (routes/skills.ts DELETE handler).
    CREATE TABLE IF NOT EXISTS hub_skill_installs (
      slug         TEXT NOT NULL,
      skill_id     TEXT NOT NULL,
      version      TEXT NOT NULL DEFAULT '',
      namespace    TEXT NOT NULL DEFAULT '',
      installed_at INTEGER NOT NULL,
      updated_at   INTEGER NOT NULL,
      -- Content hash of the library dir as installed/refreshed (safety-net
      -- baseline: a refresh over drifted content quarantines first). NULL on
      -- rows installed before this feature existed.
      installed_content_hash TEXT,
      PRIMARY KEY (namespace, slug)
    );
    -- Per-vault mirror baselines: the content hash of what Molio LAST synced
    -- into a vault's mirror dir. On reconcile, dest-hash != recorded baseline
    -- means someone other than Molio changed the mirror (user patch) →
    -- quarantine before rebuild; dest == baseline + source changed → silent
    -- normal update. Keyed (vault_path, mirror_dir); stale rows after a vault
    -- is deleted are harmless.
    CREATE TABLE IF NOT EXISTS skill_mirror_state (
      vault_path   TEXT NOT NULL,
      mirror_dir   TEXT NOT NULL,
      content_hash TEXT NOT NULL,
      updated_at   INTEGER NOT NULL,
      PRIMARY KEY (vault_path, mirror_dir)
    );

    -- Quarantine ledger: every time Molio would otherwise overwrite/destroy
    -- user-touched skill content (mirror drift, cold-start diff, hub refresh,
    -- retirement, orphan sweep) the content is first copied to
    -- ~/.molio/skill-quarantine/ and a row lands here. The web settings page
    -- surfaces unacked rows; ack hides them.
    CREATE TABLE IF NOT EXISTS skill_quarantine_events (
      id               INTEGER PRIMARY KEY AUTOINCREMENT,
      source           TEXT NOT NULL,
      skill_id         TEXT,
      mirror_name      TEXT NOT NULL DEFAULT '',
      description      TEXT NOT NULL DEFAULT '',
      quarantined_path TEXT NOT NULL,
      created_at       INTEGER NOT NULL,
      acked            INTEGER NOT NULL DEFAULT 0,
      -- Loop breaker for persistently failing mirrors (NAS EPERM): an unacked
      -- event with the same dedupe key means this exact drift was already
      -- preserved+reported — skip re-copying and re-reporting it.
      dedupe_key       TEXT
    );

    CREATE INDEX IF NOT EXISTS idx_skill_quarantine_dedupe
      ON skill_quarantine_events(dedupe_key)
      WHERE dedupe_key IS NOT NULL AND acked = 0;

    -- Community market (Task 8): local publish mapping + offline listings cache.
    CREATE TABLE IF NOT EXISTS market_local (
      listing_id TEXT PRIMARY KEY,
      vault_id   TEXT NOT NULL,
      created_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS market_cache (
      key        TEXT PRIMARY KEY,   -- 'listings'
      json       TEXT NOT NULL,
      fetched_at INTEGER NOT NULL
    );
  `);

  // hub_skill_installs was first shipped (pre-release) with slug alone as the
  // PRIMARY KEY; rebuild it with the composite (namespace, slug) PK while
  // preserving rows. Detection: in the old schema namespace carries pk=0.
  const hubCols = db.prepare('PRAGMA table_info(hub_skill_installs)').all() as Array<{ name: string; pk: number }>;
  const hubNsCol = hubCols.find((c) => c.name === 'namespace');
  if (hubNsCol && hubNsCol.pk === 0) {
    // All-or-nothing: better-sqlite3 autocommits each exec statement, so a
    // crash mid-rebuild used to strand the registry — rows orphaned in
    // hub_skill_installs_new after a DROP-without-RENAME, or a leftover _new
    // table making the next startup throw "table ... already exists" out of
    // migrate(). Transaction rolls back cleanly; the DROP IF EXISTS makes a
    // rerun after such a crash self-heal.
    db.transaction(() => {
      db.exec(`
        DROP TABLE IF EXISTS hub_skill_installs_new;
        CREATE TABLE hub_skill_installs_new (
          slug         TEXT NOT NULL,
          skill_id     TEXT NOT NULL,
          version      TEXT NOT NULL DEFAULT '',
          namespace    TEXT NOT NULL DEFAULT '',
          installed_at INTEGER NOT NULL,
          updated_at   INTEGER NOT NULL,
          PRIMARY KEY (namespace, slug)
        );
        INSERT OR REPLACE INTO hub_skill_installs_new
          (slug, skill_id, version, namespace, installed_at, updated_at)
          SELECT slug, skill_id, version, namespace, installed_at, updated_at FROM hub_skill_installs;
        DROP TABLE hub_skill_installs;
        ALTER TABLE hub_skill_installs_new RENAME TO hub_skill_installs;
      `);
    })();
  }

  addColumnIfMissing(db, 'conversations', 'channel_type', "TEXT NOT NULL DEFAULT 'desktop'");
  addColumnIfMissing(db, 'conversations', 'external_session_id', 'TEXT');
  addColumnIfMissing(db, 'conversations', 'metadata_json', 'TEXT');
  addColumnIfMissing(db, 'conversations', 'closed_at', 'INTEGER');
  addColumnIfMissing(db, 'messages', 'run_id', 'TEXT');

  // Rebuild the external session unique index to only enforce uniqueness
  // on open (non-closed) conversations. This allows /new to create a fresh
  // conversation while preserving the old one for history.
  db.exec(`DROP INDEX IF EXISTS idx_conv_external_session`);
  db.exec(`
    CREATE UNIQUE INDEX IF NOT EXISTS idx_conv_external_session_open
      ON conversations(channel_type, external_session_id)
      WHERE external_session_id IS NOT NULL AND closed_at IS NULL;
  `);

  // vault_id on conversations (nullable; no FK — deleting a vault must not
  // cascade-delete conversations). Surfaced as a history filter dimension.
  addColumnIfMissing(db, 'conversations', 'vault_id', 'TEXT');
  addColumnIfMissing(db, 'conversations', 'vault_name', 'TEXT');
  db.exec(`CREATE INDEX IF NOT EXISTS idx_conversations_vault
           ON conversations(vault_id, updated_at DESC)`);

  addColumnIfMissing(db, 'conversations', 'pinned_at', 'INTEGER');
  db.exec(`CREATE INDEX IF NOT EXISTS idx_conversations_pinned_at
           ON conversations(pinned_at) WHERE pinned_at IS NOT NULL`);

  // skills.custom_instructions — user custom-instruction overlay (skill
  // custom-instructions feature). Legacy rows keep NULL = no overlay.
  addColumnIfMissing(db, 'skills', 'custom_instructions', 'TEXT');
  // hub refresh safety-net baseline (rows installed pre-feature keep NULL —
  // the first refresh after upgrade treats NULL as "back it up").
  addColumnIfMissing(db, 'hub_skill_installs', 'installed_content_hash', 'TEXT');
  // quarantine event loop breaker (see table comment).
  addColumnIfMissing(db, 'skill_quarantine_events', 'dedupe_key', 'TEXT');

  // Full-text search over message content. trigram tokenizer: CJK substring
  // friendly, case-insensitive, no external jieba dependency (SQLite >= 3.34).
  db.exec(`
    CREATE VIRTUAL TABLE IF NOT EXISTS messages_fts USING fts5(
      content, conversation_id UNINDEXED, message_id UNINDEXED,
      tokenize = 'trigram'
    );

    CREATE TRIGGER IF NOT EXISTS messages_fts_ai AFTER INSERT ON messages BEGIN
      INSERT INTO messages_fts(content, conversation_id, message_id)
        VALUES (new.content, new.conversation_id, new.id);
    END;
    CREATE TRIGGER IF NOT EXISTS messages_fts_ad AFTER DELETE ON messages BEGIN
      DELETE FROM messages_fts WHERE message_id = old.id;
    END;
    CREATE TRIGGER IF NOT EXISTS messages_fts_au AFTER UPDATE ON messages BEGIN
      DELETE FROM messages_fts WHERE message_id = old.id;
      INSERT INTO messages_fts(content, conversation_id, message_id)
        VALUES (new.content, new.conversation_id, new.id);
    END;
  `);

  // Vault 文件全文索引（检索 P0 层 1）。与 messages_fts 同款 trigram 分词：
  // CJK 子串友好、免 jieba。mtime/size 记在影子表 vault_files_state（不在 fts
  // 行里）——判「变没变」是索引器的事，查询只管 MATCH + bm25。无触发器：文件
  // 在磁盘不在行内，更新入口在 core/vault-search.ts（写咽喉挂钩 + tree-changed
  // 巡检 + 搜索时惰性校验）。灾难恢复：POST /api/maintenance/rebuild-vault-fts。
  db.exec(`
    CREATE VIRTUAL TABLE IF NOT EXISTS vault_files_fts USING fts5(
      content, vault_id UNINDEXED, file_path UNINDEXED,
      tokenize = 'trigram'
    );
    CREATE TABLE IF NOT EXISTS vault_files_state (
      vault_id TEXT NOT NULL,
      file_path TEXT NOT NULL,
      mtime INTEGER NOT NULL,
      size INTEGER NOT NULL,
      PRIMARY KEY (vault_id, file_path)
    );
  `);

  // rowid 配对约定迁移（约定见 core/vault-search.ts 头注释）：旧索引的 fts 行
  // rowid 与 state 行没有配对关系，直接按 rowid 删会漏删/错删。旧数据不值得
  // 逐行修复——丢弃旧 fts 表 + 清空 state，下次启动 sweep / 首搜触发全量重建
  // （构建本身分片让位，期间 daemon 照常服务）。DROP 而非 DELETE：大 FTS 表
  // 逐行删又是秒级全表扫描风暴，DROP 整表回收页面是管理操作，一次性成本可接受。
  // 注意放在建表之后：全新库里 DELETE FROM vault_files_state 得表先存在。
  if (!getKv(db, 'vault_fts_rowid_paired')) {
    db.exec('DROP TABLE IF EXISTS vault_files_fts');
    db.exec('DELETE FROM vault_files_state');
    db.exec(`CREATE VIRTUAL TABLE IF NOT EXISTS vault_files_fts USING fts5(
      content, vault_id UNINDEXED, file_path UNINDEXED,
      tokenize = 'trigram'
    )`);
    setKv(db, 'vault_fts_rowid_paired', '1');
  }

  // Vault 文件语义向量（检索 P0 层 2）。一文件一向量（各块嵌入的均值池化，
  // L2 归一）——§4.2 判定万文件暴力余弦毫秒级，不引入向量索引库。mtime/size
  // 回显层 1 影子表的判变语义：变了才重算指纹。无触发器，更新入口在
  // core/vault-vec.ts；向量不可增量修补，灾难恢复=删行重算。
  db.exec(`
    CREATE TABLE IF NOT EXISTS vault_files_vec (
      vault_id TEXT NOT NULL,
      file_path TEXT NOT NULL,
      model TEXT NOT NULL,
      mtime INTEGER NOT NULL,
      size INTEGER NOT NULL,
      chunks INTEGER NOT NULL,
      vector BLOB NOT NULL,
      PRIMARY KEY (vault_id, file_path)
    );
  `);

  // 思维导图解析器版本（core/mindmap 的 MINDMAP_PARSER_REVISION）：同 mtime/size
  // 但解析器变了的 .xmind 也要重索引。旧行 DEFAULT 0 ≠ 当前版本 → 升级后首个
  // 索引周期自动重读全部 .xmind；文本文件恒为 0，不触发无谓重索引。
  addColumnIfMissing(db, 'vault_files_state', 'parser_rev', 'INTEGER NOT NULL DEFAULT 0');
  addColumnIfMissing(db, 'vault_files_vec', 'parser_rev', 'INTEGER NOT NULL DEFAULT 0');

  // 答题记录：一期只写不读（错题本/统计留到二期）。按 vault + 内容指纹索引，
  // 即使题目还没存成题库文件也能把同一份题关联起来。
  db.exec(`
    CREATE TABLE IF NOT EXISTS quiz_attempts (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      vault_id TEXT,
      quiz_fingerprint TEXT NOT NULL,
      question_id TEXT NOT NULL,
      chosen TEXT NOT NULL,
      correct INTEGER NOT NULL,
      conversation_id TEXT,
      answered_at INTEGER NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_quiz_attempts_fp
      ON quiz_attempts(vault_id, quiz_fingerprint);
  `);

  createPayloadTables(db);

  // One-time backfill of pre-existing messages. Guarded by kv flag so repeated
  // openDatabase calls stay O(1). Disaster recovery uses POST /api/maintenance/rebuild-fts.
  if (!getKv(db, 'fts_seeded')) {
    db.exec(`INSERT INTO messages_fts(content, conversation_id, message_id)
             SELECT content, conversation_id, id FROM messages;`);
    setKv(db, 'fts_seeded', '1');
  }
}

function addColumnIfMissing(db: SqliteDb, table: string, column: string, definition: string): void {
  const rows = db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
  if (rows.some((row) => row.name === column)) return;
  db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
}

function assertSqliteVersion(db: SqliteDb): void {
  const row = db.prepare('SELECT sqlite_version() AS v').get() as { v: string };
  const [maj, min] = row.v.split('.').map(Number) as [number, number];
  if (maj < 3 || (maj === 3 && min < 34)) {
    throw new Error(
      `SQLite >= 3.34 required for trigram FTS5 tokenizer (got ${row.v}). ` +
      `Upgrade better-sqlite3 to a build bundling SQLite >= 3.34.`,
    );
  }
}

// ─── Project CRUD ───

export function listProjects(db: SqliteDb): Project[] {
  const rows = db.prepare(
    'SELECT * FROM projects WHERE id NOT IN (?, ?) ORDER BY updated_at DESC'
  ).all(CHANNELS_PROJECT_ID, DESKTOP_PROJECT_ID) as Array<Record<string, unknown>>;
  return rows.map(rowToProject);
}

export function getProject(db: SqliteDb, id: string): Project | null {
  const row = db.prepare('SELECT * FROM projects WHERE id = ?').get(id) as Record<string, unknown> | undefined;
  return row ? rowToProject(row) : null;
}

export function createProject(db: SqliteDb, name: string, metadata?: Record<string, unknown>): Project {
  const id = randomUUID();
  const now = Date.now();
  db.prepare(
    'INSERT INTO projects (id, name, metadata_json, created_at, updated_at) VALUES (?, ?, ?, ?, ?)'
  ).run(id, name, metadata ? JSON.stringify(metadata) : null, now, now);
  return { id, name, metadata, createdAt: now, updatedAt: now };
}

export function ensureChannelsProject(db: SqliteDb): Project {
  const existing = getProject(db, CHANNELS_PROJECT_ID);
  if (existing) return existing;

  const now = Date.now();
  const metadata = { system: true, purpose: 'channels' };
  db.prepare(
    'INSERT INTO projects (id, name, metadata_json, created_at, updated_at) VALUES (?, ?, ?, ?, ?)'
  ).run(CHANNELS_PROJECT_ID, 'Molio Channels', JSON.stringify(metadata), now, now);
  return {
    id: CHANNELS_PROJECT_ID,
    name: 'Molio Channels',
    metadata,
    createdAt: now,
    updatedAt: now,
  };
}

export function ensureDesktopProject(db: SqliteDb): Project {
  const existing = getProject(db, DESKTOP_PROJECT_ID);
  if (existing) return existing;

  const now = Date.now();
  const metadata = { system: true, purpose: 'desktop' };
  db.prepare(
    'INSERT INTO projects (id, name, metadata_json, created_at, updated_at) VALUES (?, ?, ?, ?, ?)'
  ).run(DESKTOP_PROJECT_ID, 'Molio Desktop', JSON.stringify(metadata), now, now);
  return {
    id: DESKTOP_PROJECT_ID,
    name: 'Molio Desktop',
    metadata,
    createdAt: now,
    updatedAt: now,
  };
}

export function deleteProject(db: SqliteDb, id: string): void {
  db.prepare('DELETE FROM projects WHERE id = ?').run(id);
}

// ─── Conversation CRUD ───

export function listConversations(db: SqliteDb, projectId: string): Conversation[] {
  const rows = db.prepare(
    'SELECT * FROM conversations WHERE project_id = ? ORDER BY updated_at DESC'
  ).all(projectId) as Array<Record<string, unknown>>;
  return rows.map(rowToConversation);
}

/**
 * Search message content via the messages_fts trigram index. Returns the set
 * of conversation_ids whose messages match `query` (substring / phrase match).
 * Empty/whitespace query returns [] — the caller MUST short-circuit (skip the
 * FTS subquery entirely) on empty so the plain filter path stays fast.
 *
 * The raw query is sanitized into an FTS5 string literal: internal double
 * quotes are doubled, newlines become spaces, and the result is wrapped in
 * double quotes so FTS5 operator characters (`*` `:` `"`) are treated as
 * literal phrase content. With the trigram tokenizer a phrase match is a
 * substring match.
 *
 * The trigram tokenizer requires ≥3 characters to form any trigram, so a
 * 1- or 2-character query (e.g. the Chinese word "修仙") would match nothing
 * even when the content contains "凡人修仙传". For sanitized queries shorter
 * than 3 characters we fall back to a `LIKE '%q%'` scan over `messages.content`
 * (acceptable: short queries are rare and yield small result sets). LIKE
 * wildcards (`%` `_`) in the query are escaped with `ESCAPE '\'`. SQLite LIKE
 * is case-insensitive for ASCII by default, which suffices for latin content;
 * CJK has no case distinction.
 */
export function searchConversationIds(db: SqliteDb, query: string): string[] {
  const trimmed = query.replace(/[\r\n]+/g, ' ').trim();
  if (!trimmed) return [];
  const truncated = trimmed.slice(0, 200);

  // Short-query fallback: trigram FTS5 cannot match < 3 chars. Use a LIKE
  // scan over the source messages table instead.
  if (truncated.length < 3) {
    const escaped = truncated.replace(/[%_\\]/g, '\\$&');
    const rows = db
      .prepare(
        "SELECT DISTINCT conversation_id FROM messages WHERE content LIKE ? ESCAPE '\\'",
      )
      .all(`%${escaped}%`) as Array<{ conversation_id: string }>;
    return rows.map((r) => r.conversation_id);
  }

  const escaped = truncated.replace(/"/g, '""');
  const rows = db
    .prepare('SELECT DISTINCT conversation_id FROM messages_fts WHERE messages_fts MATCH ?')
    .all(`"${escaped}"`) as Array<{ conversation_id: string }>;
  return rows.map((r) => r.conversation_id);
}

/**
 * Rebuild the messages_fts index from scratch by repopulating from `messages`
 * (the source of truth). Used by POST /api/maintenance/rebuild-fts as a
 * disaster-recovery lever if the FTS index becomes corrupted/emptied.
 *
 * The DELETE + INSERT are wrapped in a transaction so a failure during
 * repopulation rolls back the delete (the FTS index is never left emptied).
 */
export function rebuildMessagesFts(db: SqliteDb): void {
  const rebuild = db.transaction(() => {
    db.exec('DELETE FROM messages_fts');
    db.exec(`INSERT INTO messages_fts(content, conversation_id, message_id)
             SELECT content, conversation_id, id FROM messages`);
  });
  rebuild();
}

export function listConversationHistory(
  db: SqliteDb,
  opts: ListHistoryQuery = {},
): ConversationHistoryPage {
  const limit = clampHistoryLimit(opts.limit);

  // If a search query is provided, resolve matching conversation_ids first.
  let hitIds: string[] | null = null;
  if (opts.query && opts.query.trim()) {
    hitIds = searchConversationIds(db, opts.query);
    if (hitIds.length === 0) return { pinnedItems: [], items: [], nextCursor: null };
  }

  // Shared filter builder: vault + search hit set (+ optional before cursor).
  const buildFilters = (withBefore: boolean): { where: string[]; params: unknown[] } => {
    const where: string[] = [];
    const params: unknown[] = [];
    if (opts.vaultId === '__none__') {
      where.push('c.vault_id IS NULL');
    } else if (opts.vaultId) {
      if (opts.includeUnassociated) {
        // "This vault + channel chats": own-vault conversations plus unassociated ones.
        where.push('(c.vault_id = ? OR c.vault_id IS NULL)');
        params.push(opts.vaultId);
      } else {
        where.push('c.vault_id = ?');
        params.push(opts.vaultId);
      }
    }
    if (hitIds) {
      where.push(`c.id IN (${hitIds.map(() => '?').join(', ')})`);
      params.push(...hitIds);
    }
    if (withBefore && opts.before != null && !Number.isNaN(opts.before)) {
      where.push('c.updated_at < ?');
      params.push(opts.before);
    }
    return { where, params };
  };

  const baseSelect = `
    SELECT
      c.*,
      COALESCE(v.name, c.vault_name) AS vault_name,
      (v.name IS NOT NULL) AS vault_exists,
      COALESCE(stats.message_count, 0) AS message_count,
      lm.id AS last_id,
      lm.role AS last_role,
      lm.content AS last_content,
      lm.agent_id AS last_agent_id,
      lm.run_id AS last_run_id,
      lm.events_json AS last_events_json,
      lm.created_at AS last_created_at
    FROM conversations c
    LEFT JOIN vaults v ON v.id = c.vault_id
    LEFT JOIN (
      SELECT conversation_id, COUNT(*) AS message_count, MAX(position) AS max_position
      FROM messages
      GROUP BY conversation_id
    ) stats ON stats.conversation_id = c.id
    LEFT JOIN messages lm
      ON lm.conversation_id = c.id AND lm.position = stats.max_position
  `;

  // Pinned: full set, filtered, ordered by recency. Not paginated (small).
  const pinnedF = buildFilters(false);
  pinnedF.where.push('c.pinned_at IS NOT NULL');
  const pinnedRows = db.prepare(
    `${baseSelect} WHERE ${pinnedF.where.join(' AND ')} ORDER BY c.updated_at DESC`
  ).all(...pinnedF.params) as Array<Record<string, unknown>>;
  const pinnedItems = pinnedRows.map(row => rowToHistoryItem(db, row));

  // Regular (unpinned): cursor-paginated as before.
  const regF = buildFilters(true);
  regF.where.push('c.pinned_at IS NULL');
  const rows = db.prepare(
    `${baseSelect} WHERE ${regF.where.join(' AND ')} ORDER BY c.updated_at DESC LIMIT ?`
  ).all(...regF.params, limit) as Array<Record<string, unknown>>;

  const items = rows.map(row => rowToHistoryItem(db, row));
  const lastItem = items.at(-1);
  const nextCursor = items.length === limit && lastItem ? lastItem.conversation.updatedAt : null;

  // 「做过题」痕迹（历史列表徽标）：卡数 + 对数，按本页会话批量统计。
  const traces = quizTracesByConversation(
    db,
    [...pinnedItems, ...items].map((item) => item.conversation.id),
  );
  for (const item of [...pinnedItems, ...items]) {
    const trace = traces.get(item.conversation.id);
    item.quizCardCount = trace?.cardCount ?? 0;
    item.quizCorrectCount = trace?.correctCount ?? 0;
  }

  return { pinnedItems, items, nextCursor };
}

function clampHistoryLimit(n: number | undefined): number {
  if (n == null || Number.isNaN(n) || n < 1) return 50;
  return Math.min(Math.floor(n), 100);
}

function rowToHistoryItem(db: SqliteDb, row: Record<string, unknown>): ConversationHistoryItem {
  return {
    conversation: rowToConversation(row),
    lastMessage: row.last_id ? rowToMessage(db, {
      id: row.last_id,
      role: row.last_role,
      content: row.last_content,
      agent_id: row.last_agent_id,
      run_id: row.last_run_id,
      events_json: row.last_events_json,
      created_at: row.last_created_at,
    }) : null,
    messageCount: Number(row.message_count ?? 0),
    vaultId: (row.vault_id as string | null) ?? null,
    vaultName: (row.vault_name as string | null) ?? null,
    vaultExists: Boolean(row.vault_exists),
  };
}

export function getConversation(db: SqliteDb, id: string): Conversation | null {
  const row = db.prepare('SELECT * FROM conversations WHERE id = ?').get(id) as Record<string, unknown> | undefined;
  return row ? rowToConversation(row) : null;
}

export function updateConversation(
  db: SqliteDb,
  id: string,
  patch: { title?: string; pinned?: boolean },
): Conversation | null {
  const sets: string[] = [];
  const params: unknown[] = [];
  if (patch.title !== undefined) {
    const title = patch.title.trim();
    if (!title) throw new Error('Title must be a non-empty string');
    sets.push('title = ?');
    params.push(title);
  }
  if (patch.pinned !== undefined) {
    sets.push('pinned_at = ?');
    params.push(patch.pinned ? Date.now() : null);
  }
  if (sets.length === 0) return getConversation(db, id);
  params.push(id);
  db.prepare(`UPDATE conversations SET ${sets.join(', ')} WHERE id = ?`).run(...params);
  return getConversation(db, id);
}

export function createConversation(db: SqliteDb, projectId: string, title?: string): Conversation {
  const id = randomUUID();
  const now = Date.now();
  db.prepare(
    'INSERT INTO conversations (id, project_id, title, channel_type, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)'
  ).run(id, projectId, title ?? null, 'desktop', now, now);
  return { id, projectId, title: title ?? null, channelType: 'desktop', externalSessionId: null, createdAt: now, updatedAt: now };
}

export function createDesktopConversation(
  db: SqliteDb,
  title?: string,
  vaultId?: string | null,
  vaultName?: string | null,
): Conversation {
  ensureDesktopProject(db);
  const id = randomUUID();
  const now = Date.now();
  db.prepare(
    'INSERT INTO conversations (id, project_id, title, channel_type, vault_id, vault_name, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)'
  ).run(id, DESKTOP_PROJECT_ID, title ?? null, 'desktop', vaultId ?? null, vaultName ?? null, now, now);
  return {
    id,
    projectId: DESKTOP_PROJECT_ID,
    title: title ?? null,
    channelType: 'desktop',
    externalSessionId: null,
    createdAt: now,
    updatedAt: now,
  };
}

export interface ExternalConversationInput {
  channelType: string;
  externalSessionId: string;
  title?: string;
  metadata?: Record<string, unknown>;
}

export function getConversationByExternalSession(
  db: SqliteDb,
  channelType: string,
  externalSessionId: string,
): Conversation | null {
  // Only return the latest open (not closed) conversation for this external session
  const row = db.prepare(
    'SELECT * FROM conversations WHERE channel_type = ? AND external_session_id = ? AND closed_at IS NULL ORDER BY created_at DESC LIMIT 1'
  ).get(channelType, externalSessionId) as Record<string, unknown> | undefined;
  return row ? rowToConversation(row) : null;
}

/**
 * Mark a conversation as closed so it won't be returned by getConversationByExternalSession.
 * The conversation and its messages are preserved for history viewing.
 */
export function closeConversation(db: SqliteDb, id: string): void {
  db.prepare('UPDATE conversations SET closed_at = ?, updated_at = ? WHERE id = ?').run(Date.now(), Date.now(), id);
}

export function createExternalConversation(db: SqliteDb, input: ExternalConversationInput): Conversation {
  ensureChannelsProject(db);
  const id = randomUUID();
  const now = Date.now();
  db.prepare(`
    INSERT INTO conversations (
      id, project_id, title, channel_type, external_session_id, metadata_json, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    id,
    CHANNELS_PROJECT_ID,
    input.title ?? null,
    input.channelType,
    input.externalSessionId,
    input.metadata ? JSON.stringify(input.metadata) : null,
    now,
    now,
  );
  return {
    id,
    projectId: CHANNELS_PROJECT_ID,
    title: input.title ?? null,
    channelType: input.channelType,
    externalSessionId: input.externalSessionId,
    metadata: input.metadata,
    createdAt: now,
    updatedAt: now,
  };
}

export function deleteConversation(db: SqliteDb, id: string): void {
  db.prepare('DELETE FROM conversations WHERE id = ?').run(id);
}

/** Batch delete: atomically remove multiple conversations (messages cascade via FK). */
export function deleteConversations(db: SqliteDb, ids: string[]): number {
  const del = db.prepare('DELETE FROM conversations WHERE id = ?');
  const run = db.transaction((list: string[]) => {
    let deleted = 0;
    for (const id of list) deleted += del.run(id).changes;
    return deleted;
  });
  return run(ids);
}

// ─── Message CRUD ───

export function listMessages(db: SqliteDb, conversationId: string): ChatMessage[] {
  const rows = db.prepare(
    'SELECT * FROM messages WHERE conversation_id = ? ORDER BY position ASC'
  ).all(conversationId) as Array<Record<string, unknown>>;
  return rows.map(row => rowToMessage(db, row));
}

/**
 * Find the rewind point for regenerate/edit: the position of the last user
 * message, plus the run_id of the most recent assistant message after it
 * (the conversation's currently-active run, if any).
 */
export function getRewindPoint(
  db: SqliteDb,
  conversationId: string,
): { position: number; activeRunId: string | null } | null {
  const userRow = db.prepare(
    "SELECT position FROM messages WHERE conversation_id = ? AND role = 'user' ORDER BY position DESC LIMIT 1",
  ).get(conversationId) as { position: number } | undefined;
  if (!userRow) return null;
  const assistantRow = db.prepare(
    "SELECT run_id FROM messages WHERE conversation_id = ? AND position > ? AND role = 'assistant' ORDER BY position DESC LIMIT 1",
  ).get(conversationId, userRow.position) as { run_id: string | null } | undefined;
  return { position: userRow.position, activeRunId: assistantRow?.run_id ?? null };
}

export class MessageOwnershipError extends Error {
  readonly code = 'MESSAGE_OWNERSHIP_CONFLICT' as const;
  readonly messageId: string;
  readonly conversationId: string;
  readonly ownerConversationId: string;

  constructor(messageId: string, conversationId: string, ownerConversationId: string) {
    super(`Message ${messageId} belongs to another conversation`);
    this.name = 'MessageOwnershipError';
    this.messageId = messageId;
    this.conversationId = conversationId;
    this.ownerConversationId = ownerConversationId;
  }
}

interface MessageRawRow {
  id: string;
  conversation_id: string;
  role: string;
  content: string;
  agent_id: string | null;
  run_id: string | null;
  agent_name: string | null;
  events_json: string | null;
  started_at: number | null;
  ended_at: number | null;
  position: number;
  created_at: number;
}

interface ToolPayloadRefSnapshot {
  message_id: string;
  position: number;
  hash: string;
  data: Buffer;
}

export interface RewindSnapshot {
  conversationId: string;
  position: number;
  conversationUpdatedAt: number | null;
  messages: MessageRawRow[];
  toolPayloads: ToolPayloadRefSnapshot[];
}

/** Delete all messages with position >= `position` in the conversation. */
export function deleteMessagesFromPosition(
  db: SqliteDb,
  conversationId: string,
  position: number,
): number {
  const r = db
    .prepare('DELETE FROM messages WHERE conversation_id = ? AND position >= ?')
    .run(conversationId, position);
  return r.changes;
}

/**
 * Atomically snapshot all messages (and their offloaded tool payloads) at
 * `position >= N`, then truncate them. If the subsequent run launch fails,
 * pass the returned snapshot to {@link restoreMessagesSnapshot} to roll back
 * losslessly.
 */
export function truncateMessagesForRewind(
  db: SqliteDb,
  conversationId: string,
  position: number,
): RewindSnapshot {
  const run = db.transaction((): RewindSnapshot => {
    const convRow = db
      .prepare('SELECT updated_at FROM conversations WHERE id = ?')
      .get(conversationId) as { updated_at: number } | undefined;

    const messages = db
      .prepare(
        `SELECT id, conversation_id, role, content, agent_id, run_id, agent_name,
                events_json, started_at, ended_at, position, created_at
         FROM messages
         WHERE conversation_id = ? AND position >= ?
         ORDER BY position ASC`,
      )
      .all(conversationId, position) as MessageRawRow[];

    const toolPayloads = db
      .prepare(
        `SELECT r.message_id, r.position, r.hash, p.data
         FROM tool_payload_refs r
         JOIN messages m ON m.id = r.message_id
         JOIN tool_payloads p ON p.hash = r.hash
         WHERE m.conversation_id = ? AND m.position >= ?
         ORDER BY r.message_id ASC, r.position ASC`,
      )
      .all(conversationId, position) as ToolPayloadRefSnapshot[];

    db.prepare('DELETE FROM messages WHERE conversation_id = ? AND position >= ?')
      .run(conversationId, position);

    return {
      conversationId,
      position,
      conversationUpdatedAt: convRow?.updated_at ?? null,
      messages,
      toolPayloads,
    };
  });
  return run();
}

/**
 * Roll back a failed rewind attempt: delete any orphan messages inserted at
 * `position >= snapshot.position` and restore the snapshotted messages,
 * offloaded tool payloads, and conversation `updated_at` in one transaction.
 */
export function restoreMessagesSnapshot(db: SqliteDb, snapshot: RewindSnapshot): void {
  const run = db.transaction(() => {
    const convExists = db
      .prepare('SELECT 1 FROM conversations WHERE id = ?')
      .get(snapshot.conversationId);
    if (!convExists) return;

    db.prepare('DELETE FROM messages WHERE conversation_id = ? AND position >= ?')
      .run(snapshot.conversationId, snapshot.position);

    const insertMsg = db.prepare(`
      INSERT INTO messages (
        id, conversation_id, role, content, agent_id, run_id, agent_name,
        events_json, started_at, ended_at, position, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    for (const row of snapshot.messages) {
      insertMsg.run(
        row.id,
        row.conversation_id,
        row.role,
        row.content,
        row.agent_id,
        row.run_id,
        row.agent_name,
        row.events_json,
        row.started_at,
        row.ended_at,
        row.position,
        row.created_at,
      );
    }

    const insertPayload = db.prepare(
      'INSERT OR IGNORE INTO tool_payloads (hash, data) VALUES (?, ?)',
    );
    const insertRef = db.prepare(
      'INSERT INTO tool_payload_refs (message_id, position, hash) VALUES (?, ?, ?)',
    );
    for (const ref of snapshot.toolPayloads) {
      insertPayload.run(ref.hash, ref.data);
      insertRef.run(ref.message_id, ref.position, ref.hash);
    }

    if (snapshot.conversationUpdatedAt !== null) {
      db.prepare('UPDATE conversations SET updated_at = ? WHERE id = ?')
        .run(snapshot.conversationUpdatedAt, snapshot.conversationId);
    }
  });
  run();
}

/** List messages with position < `position` (i.e. the surviving history after a rewind). */
export function listMessagesBefore(
  db: SqliteDb,
  conversationId: string,
  position: number,
): ChatMessage[] {
  const rows = db
    .prepare('SELECT * FROM messages WHERE conversation_id = ? AND position < ? ORDER BY position ASC')
    .all(conversationId, position) as Array<Record<string, unknown>>;
  return rows.map(row => rowToMessage(db, row));
}

/** Delete a set of messages by id within a conversation. Returns rows deleted. */
export function deleteMessagesById(
  db: SqliteDb,
  conversationId: string,
  ids: string[],
): number {
  if (ids.length === 0) return 0;
  // Bind each id as a separate parameter; conversationId scopes the delete so
  // an id from another conversation cannot be hit.
  const placeholders = ids.map(() => '?').join(', ');
  const r = db
    .prepare(
      `DELETE FROM messages WHERE conversation_id = ? AND id IN (${placeholders})`,
    )
    .run(conversationId, ...ids);
  return r.changes;
}

/**
 * Upsert a message. If the message id already exists in the same conversation,
 * update it. If it belongs to a different conversation, throw
 * {@link MessageOwnershipError} before touching message or tool storage.
 * Otherwise, insert with auto-incremented position.
 */
export function upsertMessage(db: SqliteDb, conversationId: string, msg: ChatMessage): void {
  const run = db.transaction(() => {
    const existing = db
      .prepare('SELECT conversation_id FROM messages WHERE id = ?')
      .get(msg.id) as { conversation_id: string } | undefined;

    if (existing && existing.conversation_id !== conversationId) {
      throw new MessageOwnershipError(msg.id, conversationId, existing.conversation_id);
    }

    storeTools(db, msg, (json) => writeMessage(db, conversationId, msg, json, Boolean(existing)));
  });
  run();
}

function writeMessage(
  db: SqliteDb,
  conversationId: string,
  msg: ChatMessage,
  json: string | null,
  isExisting: boolean,
): void {
  if (isExisting) {
    // Update existing message (scoped by conversation_id as defense-in-depth)
    db.prepare(`
      UPDATE messages SET
        content = ?,
        agent_id = ?,
        run_id = ?,
        agent_name = ?,
        events_json = ?,
        ended_at = ?,
        started_at = COALESCE(started_at, ?)
      WHERE id = ? AND conversation_id = ?
    `).run(
      msg.content,
      msg.agentId ?? null,
      msg.runId ?? null,
      null, // agent_name
      json,
      msg.usage ? Date.now() : null,
      Date.now(),
      msg.id,
      conversationId,
    );
  } else {
    // Insert new message with auto-incremented position
    const maxPos = db.prepare(
      'SELECT COALESCE(MAX(position), -1) as max_pos FROM messages WHERE conversation_id = ?'
    ).get(conversationId) as { max_pos: number };

    db.prepare(`
      INSERT INTO messages (id, conversation_id, role, content, agent_id, run_id, agent_name, events_json, started_at, ended_at, position, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      msg.id,
      conversationId,
      msg.role,
      msg.content,
      msg.agentId ?? null,
      msg.runId ?? null,
      null, // agent_name
      json,
      Date.now(),
      null,
      maxPos.max_pos + 1,
      msg.timestamp || Date.now(),
    );
  }

  // Update conversation's updated_at
  db.prepare('UPDATE conversations SET updated_at = ? WHERE id = ?').run(Date.now(), conversationId);
}

/**
 * Append an agent event to a message's events_json and update content for text deltas.
 */
export function appendMessageEvent(db: SqliteDb, messageId: string, event: unknown, textDelta?: string): void {
  const row = db.prepare('SELECT events_json, content FROM messages WHERE id = ?').get(messageId) as {
    events_json: string | null;
    content: string;
  } | undefined;

  if (!row) return;

  const events: unknown[] = row.events_json ? JSON.parse(row.events_json) : [];
  events.push(event);

  const newContent = textDelta ? row.content + textDelta : row.content;

  db.prepare('UPDATE messages SET events_json = ?, content = ? WHERE id = ?').run(
    JSON.stringify(events),
    newContent,
    messageId,
  );
}

// ─── Vault CRUD ───

export function listVaults(db: SqliteDb): Vault[] {
  const rows = db.prepare('SELECT * FROM vaults ORDER BY created_at DESC').all() as Array<Record<string, unknown>>;
  return rows.map(rowToVault);
}

export function getVault(db: SqliteDb, id: string): Vault | null {
  const row = db.prepare('SELECT * FROM vaults WHERE id = ?').get(id) as Record<string, unknown> | undefined;
  return row ? rowToVault(row) : null;
}

export function getVaultByPath(db: SqliteDb, vaultPath: string): Vault | null {
  const row = db.prepare('SELECT * FROM vaults WHERE path = ?').get(vaultPath) as Record<string, unknown> | undefined;
  return row ? rowToVault(row) : null;
}

export function createVault(db: SqliteDb, name: string, vaultPath: string, description?: string): Vault {
  const id = randomUUID();
  const now = Date.now();
  db.prepare(
    'INSERT INTO vaults (id, name, path, description, created_at) VALUES (?, ?, ?, ?, ?)'
  ).run(id, name, vaultPath, description ?? null, now);
  syncVaultsSnapshot(db);
  return { id, name, path: vaultPath, description, fileCount: 0, createdAt: now };
}

/**
 * 迁移 vault 到新路径（PATCH /vaults/:id 重定位）。只改注册表里的 path——
 * vault id 不变，会话关联、入库状态（相对路径）、外部素材根注册全部保留。
 * 调用方负责先校验目标路径（存在、是目录、不与其他库重复/嵌套）。
 */
export function updateVaultPath(db: SqliteDb, id: string, nextPath: string): void {
  db.prepare('UPDATE vaults SET path = ? WHERE id = ?').run(nextPath, id);
  syncVaultsSnapshot(db);
}

export function deleteVault(db: SqliteDb, id: string): void {
  // 检索 P0 层1：删库必须一并清索引，否则该库全部文件的原文会永久滞留在
  // vault_files_fts 里（rebuildVaultFtsAll 只遍历现存 vault，回收不了）。
  // fts 清理走 rowid 配对约定（vault-search.ts 头注释）：按 UNINDEXED 的
  // vault_id DELETE 是 fts 全表扫描，大库单条秒级；按 state 圈出的 rowid 删是 O(log n)。
  const rids = db.prepare('SELECT rowid AS rid FROM vault_files_state WHERE vault_id = ?')
    .all(id) as Array<{ rid: number }>;
  db.transaction(() => {
    const delFts = db.prepare('DELETE FROM vault_files_fts WHERE rowid = ?');
    for (const { rid } of rids) delFts.run(rid);
    db.prepare('DELETE FROM vault_files_state WHERE vault_id = ?').run(id);
    db.prepare('DELETE FROM vault_files_vec WHERE vault_id = ?').run(id);
    db.prepare('DELETE FROM vaults WHERE id = ?').run(id);
  })();
  // Clear active-vault if it pointed at the deleted vault.
  if (getActiveVaultId(db) === id) {
    setActiveVaultId(db, null);
  } else {
    syncVaultsSnapshot(db);
  }
}

// ─── Key/value store (active-vault etc.) ───

export function getKv(db: SqliteDb, key: string): string | null {
  const row = db.prepare('SELECT value FROM kv WHERE key = ?').get(key) as
    | { value: string }
    | undefined;
  return row?.value ?? null;
}

export function setKv(db: SqliteDb, key: string, value: string): void {
  db.prepare(
    `INSERT INTO kv (key, value, updated_at) VALUES (?, ?, ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`
  ).run(key, value, Date.now());
}

export function deleteKv(db: SqliteDb, key: string): void {
  db.prepare('DELETE FROM kv WHERE key = ?').run(key);
}

// ─── Active vault ───

const ACTIVE_VAULT_KEY = 'active_vault';

/** Returns the id of the user's currently-selected vault, or null. */
export function getActiveVaultId(db: SqliteDb): string | null {
  return getKv(db, ACTIVE_VAULT_KEY);
}

/** Set/clear the active vault. Pass null to clear. */
export function setActiveVaultId(db: SqliteDb, id: string | null): void {
  if (id) {
    setKv(db, ACTIVE_VAULT_KEY, id);
  } else {
    deleteKv(db, ACTIVE_VAULT_KEY);
  }
  syncVaultsSnapshot(db);
}

/**
 * 同步一份纯文本 JSON 快照 `<dataDir>/vaults.json`，供 Molio 桌面端未启动时
 * `@molio/cli` 零原生依赖离线读取知识库注册表（兼容 Node 20+）。
 */
export function syncVaultsSnapshot(db: SqliteDb): void {
  try {
    const dbPath = db.name;
    if (!dbPath || dbPath === ':memory:') return;
    const snapshotPath = path.join(databaseDataRoot(db), 'vaults.json');
    const vaults = listVaults(db).map(({ fileCount: _drop, ...meta }) => meta);
    const activeVaultId = getActiveVaultId(db);
    fs.writeFileSync(
      snapshotPath,
      JSON.stringify({ version: 1, updatedAt: Date.now(), activeVaultId, vaults }, null, 2),
      'utf8',
    );
  } catch {
    // Best-effort snapshot; never block primary DB operations.
  }
}

// ─── KB History ───

export function listKbHistory(db: SqliteDb, vaultId: string, limit = 50): KbHistoryEntry[] {
  const rows = db.prepare(
    'SELECT * FROM kb_history WHERE vault_id = ? ORDER BY created_at DESC LIMIT ?'
  ).all(vaultId, limit) as Array<Record<string, unknown>>;
  return rows.map(rowToKbHistory);
}

export function addKbHistory(db: SqliteDb, vaultId: string, action: string, detail: string): void {
  db.prepare(
    'INSERT INTO kb_history (id, vault_id, action, detail, created_at) VALUES (?, ?, ?, ?, ?)'
  ).run(randomUUID(), vaultId, action, detail, Date.now());
}

// ─── vault external roots ───

export interface ExternalRootRow {
  id: string;
  vault_id: string;
  label: string;
  target: string;
  created_at: number;
}

export function listExternalRoots(db: SqliteDb, vaultId: string): ExternalRootRow[] {
  return db
    .prepare('SELECT * FROM vault_external_roots WHERE vault_id = ? ORDER BY created_at ASC')
    .all(vaultId) as ExternalRootRow[];
}

export function getExternalRootByLabel(db: SqliteDb, vaultId: string, label: string): ExternalRootRow | null {
  return (db
    .prepare('SELECT * FROM vault_external_roots WHERE vault_id = ? AND label = ?')
    .get(vaultId, label) as ExternalRootRow | undefined) ?? null;
}

export function addExternalRoot(db: SqliteDb, vaultId: string, label: string, target: string): ExternalRootRow {
  const row: ExternalRootRow = {
    id: randomUUID(),
    vault_id: vaultId,
    label,
    target,
    created_at: Date.now(),
  };
  try {
    db.prepare(
      'INSERT INTO vault_external_roots (id, vault_id, label, target, created_at) VALUES (?, ?, ?, ?, ?)',
    ).run(row.id, row.vault_id, row.label, row.target, row.created_at);
  } catch (err) {
    if (String((err as Error).message).includes('UNIQUE')) {
      throw new Error(`External root label already in use: ${label}`);
    }
    throw err;
  }
  return row;
}

export function removeExternalRoot(db: SqliteDb, vaultId: string, id: string): void {
  db.prepare('DELETE FROM vault_external_roots WHERE vault_id = ? AND id = ?').run(vaultId, id);
}

// ─── Row mappers ───

function rowToProject(row: Record<string, unknown>): Project {
  return {
    id: row.id as string,
    name: row.name as string,
    metadata: row.metadata_json ? JSON.parse(row.metadata_json as string) : undefined,
    createdAt: row.created_at as number,
    updatedAt: row.updated_at as number,
  };
}

function rowToConversation(row: Record<string, unknown>): Conversation {
  return {
    id: row.id as string,
    projectId: row.project_id as string,
    title: (row.title as string) ?? null,
    vaultId: (row.vault_id as string) ?? null,
    channelType: (row.channel_type as string) ?? 'desktop',
    externalSessionId: (row.external_session_id as string) ?? null,
    metadata: row.metadata_json ? JSON.parse(row.metadata_json as string) : undefined,
    createdAt: row.created_at as number,
    updatedAt: row.updated_at as number,
    pinnedAt: (row.pinned_at as number | null) ?? null,
  };
}

function rowToMessage(db: SqliteDb, row: Record<string, unknown>): ChatMessage {
  return {
    id: row.id as string,
    role: row.role as 'user' | 'assistant' | 'system',
    content: row.content as string,
    timestamp: row.created_at as number,
    agentId: (row.agent_id as string) ?? undefined,
    runId: (row.run_id as string) ?? undefined,
    tools: row.events_json ? loadTools(db, row.id as string, row.events_json as string) : undefined,
  };
}

function rowToVault(row: Record<string, unknown>): Vault {
  return {
    id: row.id as string,
    name: row.name as string,
    path: row.path as string,
    description: (row.description as string) ?? undefined,
    fileCount: 0, // Computed at tree-scan time
    createdAt: row.created_at as number,
  };
}

/**
 * camelCase view of a mount row for the API. `valid` is per-request liveness
 * (target on disk + link intact), so it is added by the route, not here.
 */
export function rowToExternalRoot(row: ExternalRootRow): Omit<ExternalRoot, 'valid'> {
  return {
    id: row.id,
    vaultId: row.vault_id,
    label: row.label,
    target: row.target,
    createdAt: row.created_at,
  };
}

function rowToKbHistory(row: Record<string, unknown>): KbHistoryEntry {
  return {
    id: row.id as string,
    vaultId: row.vault_id as string,
    action: row.action as KbHistoryEntry['action'],
    detail: (row.detail as string) ?? '',
    createdAt: row.created_at as number,
  };
}
