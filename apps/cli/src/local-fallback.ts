/**
 * 本地离线降级层 — 当 Molio 桌面端 / daemon 未启动时，直接只读访问本机 `~/.molio`
 * 注册表与本地知识库目录，使外部 Agent（Codex / Claude Code）无需打开 Molio
 * 客户端即可完成跨库定位、分层 Wiki 检索与构建。
 *
 * 零第三方原生依赖：
 *   1. 优先读取 daemon 维护的 `<dataDir>/vaults.json` 快照（Node 20+ 通用）；
 *   2. 若快照尚未生成，动态调用 Node 22.5+ 内置 `node:sqlite` 只读读取 `app.sqlite`。
 *
 * 仅在未显式指定 `MOLIO_DAEMON_URL`（即连接本机默认实例）时启用，避免远程 NAS
 * 场景断连时静默串读宿主机本地文件。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { FileContent, SearchResponse, TreeNode, Vault } from '@molio/contracts';
import type { ActiveVaultResponse, ImportFileInput, ImportFilesResponse } from './daemon-client.js';
import { DaemonError } from './errors.js';

interface LocalRegistry {
  vaults: Vault[];
  activeVaultId: string | null;
}

interface SqliteStatementLike {
  all(...params: unknown[]): Array<Record<string, unknown>>;
  get(...params: unknown[]): Record<string, unknown> | undefined;
}

interface SqliteDatabaseLike {
  prepare(sql: string): SqliteStatementLike;
  close(): void;
}

const PRUNE_DIRS = new Set([
  'node_modules',
  'bower_components',
  'jspm_packages',
  '.git',
  '.svn',
  '.hg',
  'dist',
  'build',
  'out',
  '.next',
  '.nuxt',
  '.turbo',
  '.parcel-cache',
  'coverage',
  '.cache',
  '__pycache__',
  '.pytest_cache',
  '.mypy_cache',
  '.ruff_cache',
  'venv',
  '.venv',
  'env',
  'target',
  '.gradle',
]);

const PROTECTED_ROOTS = new Set(['.claude', '.agents', '.git', '.molio']);
const MAX_DIR_ENTRIES = 5000;
const MAX_SCAN_FILES = 50_000;
const SOFT_READ_LIMIT = 1024 * 1024; // 1MB
const HARD_READ_LIMIT = 10 * 1024 * 1024; // 10MB

const BINARY_MIME_BY_EXT: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.bmp': 'image/bmp',
  '.ico': 'image/x-icon',
  '.pdf': 'application/pdf',
  '.zip': 'application/zip',
  '.gz': 'application/gzip',
  '.mp3': 'audio/mpeg',
  '.mp4': 'video/mp4',
  '.mov': 'video/quicktime',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
};

const TEXT_MIME_BY_EXT: Record<string, string> = {
  '.md': 'text/markdown',
  '.markdown': 'text/markdown',
  '.txt': 'text/plain',
  '.json': 'application/json',
  '.yaml': 'text/yaml',
  '.yml': 'text/yaml',
  '.csv': 'text/csv',
  '.tsv': 'text/tab-separated-values',
  '.html': 'text/html',
  '.htm': 'text/html',
  '.xml': 'text/xml',
  '.js': 'text/javascript',
  '.mjs': 'text/javascript',
  '.ts': 'text/typescript',
  '.py': 'text/x-python',
};

export function resolveMolioDataDir(): string {
  const override = process.env['MOLIO_DATA_DIR']?.trim();
  return override ? path.resolve(override) : path.join(os.homedir(), '.molio');
}

export function hasLocalMolioData(): boolean {
  const dir = resolveMolioDataDir();
  return (
    fs.existsSync(path.join(dir, 'vaults.json')) || fs.existsSync(path.join(dir, 'app.sqlite'))
  );
}

function isPrunedDir(name: string): boolean {
  return (name.startsWith('.') && name !== '.') || PRUNE_DIRS.has(name);
}

function readSnapshotJson(snapshotPath: string): LocalRegistry | null {
  try {
    const raw = JSON.parse(fs.readFileSync(snapshotPath, 'utf8')) as {
      activeVaultId?: unknown;
      vaults?: Array<Record<string, unknown>>;
    };
    if (!Array.isArray(raw.vaults)) return null;
    const vaults: Vault[] = raw.vaults
      .filter((r) => typeof r.id === 'string' && typeof r.name === 'string' && typeof r.path === 'string')
      .map((r) => ({
        id: String(r.id),
        name: String(r.name),
        path: String(r.path),
        ...(typeof r.description === 'string' ? { description: r.description } : {}),
        createdAt: typeof r.createdAt === 'number' ? r.createdAt : 0,
      }));
    return {
      vaults,
      activeVaultId: typeof raw.activeVaultId === 'string' ? raw.activeVaultId : null,
    };
  } catch {
    return null;
  }
}

async function readSqliteRegistry(sqlitePath: string): Promise<LocalRegistry | null> {
  try {
    const spec = 'node:sqlite';
    const mod = (await import(spec)) as {
      DatabaseSync?: new (p: string, opts?: { readOnly?: boolean }) => SqliteDatabaseLike;
    };
    if (!mod.DatabaseSync) return null;
    const db = new mod.DatabaseSync(sqlitePath, { readOnly: true });
    try {
      const rows = db.prepare('SELECT id, name, path, description, created_at FROM vaults ORDER BY created_at DESC').all();
      const kv = db.prepare("SELECT value FROM kv WHERE key = 'active_vault'").get();
      const vaults: Vault[] = rows.map((r) => ({
        id: String(r['id']),
        name: String(r['name']),
        path: String(r['path']),
        ...(typeof r['description'] === 'string' ? { description: r['description'] } : {}),
        createdAt: typeof r['created_at'] === 'number' ? r['created_at'] : 0,
      }));
      const activeVaultId = typeof kv?.['value'] === 'string' ? kv['value'] : null;
      return { vaults, activeVaultId };
    } finally {
      db.close();
    }
  } catch {
    return null;
  }
}

export async function loadLocalRegistry(): Promise<LocalRegistry | null> {
  const dir = resolveMolioDataDir();
  const snapshotPath = path.join(dir, 'vaults.json');
  const sqlitePath = path.join(dir, 'app.sqlite');

  if (fs.existsSync(snapshotPath)) {
    const snap = readSnapshotJson(snapshotPath);
    if (snap) return snap;
  }
  if (fs.existsSync(sqlitePath)) {
    return readSqliteRegistry(sqlitePath);
  }
  return null;
}

function countFilesSafe(vaultPath: string): number {
  let count = 0;
  function walk(dir: string): void {
    if (count >= MAX_SCAN_FILES) return;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    if (entries.length > MAX_DIR_ENTRIES) return;
    for (const e of entries) {
      if (count >= MAX_SCAN_FILES) return;
      if (e.isDirectory()) {
        if (!isPrunedDir(e.name)) walk(path.join(dir, e.name));
      } else if (e.isFile() && !e.name.startsWith('.')) {
        count++;
      }
    }
  }
  walk(vaultPath);
  return count;
}

async function mustGetLocalVault(vaultId: string): Promise<Vault> {
  const reg = await loadLocalRegistry();
  if (!reg) {
    throw new DaemonError('DAEMON_UNREACHABLE', '本机未找到 Molio 数据目录，且守护进程未运行');
  }
  const vault = reg.vaults.find((v) => v.id === vaultId);
  if (!vault) {
    throw new DaemonError('NOT_FOUND', `Vault not found: ${vaultId}`, 404);
  }
  return vault;
}

function resolveConfinedPath(vaultPath: string, relPath: string): { abs: string; normRel: string } {
  const cleaned = relPath.replace(/\\/g, '/').replace(/^\/+/, '');
  if (!cleaned) {
    throw new DaemonError('HTTP_ERROR', 'File path is required', 400);
  }
  const rootAbs = path.resolve(vaultPath);
  const abs = path.resolve(rootAbs, cleaned);
  const relBack = path.relative(rootAbs, abs);
  if (relBack.startsWith('..') || path.isAbsolute(relBack)) {
    throw new DaemonError('HTTP_ERROR', `非法路径（禁止越出知识库根目录）: ${relPath}`, 400);
  }
  return { abs, normRel: relBack.replace(/\\/g, '/') };
}

export async function offlineListVaults(opts?: { minimal?: boolean }): Promise<Vault[]> {
  const reg = await loadLocalRegistry();
  if (!reg) return [];
  if (opts?.minimal) return reg.vaults;
  return reg.vaults.map((v) => ({
    ...v,
    fileCount: countFilesSafe(v.path),
  }));
}

export async function offlineGetActiveVault(opts?: { minimal?: boolean }): Promise<ActiveVaultResponse> {
  const reg = await loadLocalRegistry();
  if (!reg || !reg.activeVaultId) return { vaultId: null, vault: null };
  const found = reg.vaults.find((v) => v.id === reg.activeVaultId) ?? null;
  if (!found) return { vaultId: null, vault: null };
  return {
    vaultId: found.id,
    vault: opts?.minimal ? found : { ...found, fileCount: countFilesSafe(found.path) },
  };
}

export async function offlineGetTopDirs(vaultId: string): Promise<string[]> {
  const vault = await mustGetLocalVault(vaultId);
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(vault.path, { withFileTypes: true });
  } catch {
    return [];
  }
  return entries
    .filter((e) => e.isDirectory() && (!isPrunedDir(e.name) || e.name === '.molio'))
    .map((e) => e.name)
    .sort();
}

export async function offlineGetTree(vaultId: string): Promise<TreeNode[]> {
  const vault = await mustGetLocalVault(vaultId);
  let total = 0;

  function build(dir: string, relPrefix: string): TreeNode[] {
    if (total >= MAX_SCAN_FILES) return [];
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return [];
    }
    if (entries.length > MAX_DIR_ENTRIES) return [];

    const dirs: TreeNode[] = [];
    const files: TreeNode[] = [];
    for (const e of entries) {
      if (total >= MAX_SCAN_FILES) break;
      const rel = relPrefix ? `${relPrefix}/${e.name}` : e.name;
      const full = path.join(dir, e.name);
      if (e.isDirectory()) {
        if (isPrunedDir(e.name)) continue;
        dirs.push({
          name: e.name,
          path: rel,
          type: 'directory',
          children: build(full, rel),
        });
      } else if (e.isFile() && !e.name.startsWith('.')) {
        total++;
        let size = 0;
        let modifiedAt = 0;
        try {
          const st = fs.statSync(full);
          size = st.size;
          modifiedAt = st.mtimeMs;
        } catch {
          // ignore
        }
        files.push({ name: e.name, path: rel, type: 'file', size, modifiedAt });
      }
    }
    dirs.sort((a, b) => a.name.localeCompare(b.name, 'zh'));
    files.sort((a, b) => a.name.localeCompare(b.name, 'zh'));
    return [...dirs, ...files];
  }

  return build(vault.path, '');
}

export async function offlineReadFile(
  vaultId: string,
  relPath: string,
  force = false,
): Promise<FileContent> {
  const vault = await mustGetLocalVault(vaultId);
  const { abs, normRel } = resolveConfinedPath(vault.path, relPath);

  let st: fs.Stats;
  try {
    st = fs.statSync(abs);
  } catch {
    throw new DaemonError('NOT_FOUND', `File not found: ${normRel}`, 404);
  }
  if (!st.isFile()) {
    throw new DaemonError('NOT_FOUND', `Not a file: ${normRel}`, 404);
  }

  const ext = path.extname(abs).toLowerCase();
  const knownBinaryMime = BINARY_MIME_BY_EXT[ext];
  if (knownBinaryMime) {
    return {
      path: normRel,
      content: '',
      size: st.size,
      modifiedAt: st.mtimeMs,
      mimeType: knownBinaryMime,
    };
  }

  if (st.size > HARD_READ_LIMIT) {
    throw new DaemonError('FILE_TOO_LARGE', `File too large (${st.size} bytes)`, 413);
  }
  if (!force && st.size > SOFT_READ_LIMIT) {
    return {
      path: normRel,
      content: '',
      size: st.size,
      modifiedAt: st.mtimeMs,
      mimeType: TEXT_MIME_BY_EXT[ext] ?? 'text/plain',
      tooLarge: true,
    };
  }

  const buf = fs.readFileSync(abs);
  // NUL 字节嗅探二进制
  const sampleLen = Math.min(buf.length, 8192);
  for (let i = 0; i < sampleLen; i++) {
    if (buf[i] === 0) {
      return {
        path: normRel,
        content: '',
        size: st.size,
        modifiedAt: st.mtimeMs,
        mimeType: 'application/octet-stream',
      };
    }
  }

  return {
    path: normRel,
    content: buf.toString('utf8'),
    size: st.size,
    modifiedAt: st.mtimeMs,
    mimeType: TEXT_MIME_BY_EXT[ext] ?? 'text/plain',
    encoding: 'utf-8',
  };
}

export async function offlineSearch(
  vaultId: string,
  query: string,
  limit = 20,
): Promise<SearchResponse> {
  const vault = await mustGetLocalVault(vaultId);
  const qLower = query.trim().toLowerCase();
  if (!qLower) return { results: [], truncated: false };

  const cap = Math.max(1, Math.min(100, limit));
  const results: SearchResponse['results'] = [];
  let truncated = false;
  let scanned = 0;

  function walk(dir: string, relPrefix: string): void {
    if (truncated || scanned >= MAX_SCAN_FILES) return;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    if (entries.length > MAX_DIR_ENTRIES) return;

    for (const e of entries) {
      if (truncated || scanned >= MAX_SCAN_FILES) return;
      const rel = relPrefix ? `${relPrefix}/${e.name}` : e.name;
      const full = path.join(dir, e.name);
      if (e.isDirectory()) {
        if (!isPrunedDir(e.name)) walk(full, rel);
      } else if (e.isFile() && !e.name.startsWith('.')) {
        const ext = path.extname(e.name).toLowerCase();
        if (BINARY_MIME_BY_EXT[ext]) continue;
        scanned++;

        const nameMatch = e.name.toLowerCase().includes(qLower);
        let snippet = '';
        let hit = nameMatch;
        try {
          const st = fs.statSync(full);
          if (st.size <= SOFT_READ_LIMIT) {
            const text = fs.readFileSync(full, 'utf8');
            const idx = text.toLowerCase().indexOf(qLower);
            if (idx >= 0) {
              hit = true;
              const start = Math.max(0, idx - 30);
              const end = Math.min(text.length, idx + query.length + 30);
              snippet =
                (start > 0 ? '…' : '') +
                text.slice(start, end).replace(/\s+/g, ' ').trim() +
                (end < text.length ? '…' : '');
            } else if (nameMatch) {
              snippet = text.slice(0, 60).replace(/\s+/g, ' ').trim();
            }
          }
        } catch {
          // ignore unreadable file
        }

        if (hit) {
          if (results.length >= cap) {
            truncated = true;
            return;
          }
          results.push({ filePath: rel, fileName: e.name, snippet });
        }
      }
    }
  }

  walk(vault.path, '');
  return { results, truncated };
}

function assertNotProtected(normRel: string): void {
  const firstSeg = normRel.split('/')[0] ?? '';
  if (PROTECTED_ROOTS.has(firstSeg)) {
    throw new DaemonError('HTTP_ERROR', `禁止写入受保护目录: ${normRel}`, 400);
  }
}

export async function offlineWriteFile(
  vaultId: string,
  relPath: string,
  content: string,
): Promise<{ ok: boolean }> {
  const vault = await mustGetLocalVault(vaultId);
  const { abs, normRel } = resolveConfinedPath(vault.path, relPath);
  assertNotProtected(normRel);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, content, 'utf8');
  return { ok: true };
}

export async function offlineImportFiles(
  vaultId: string,
  files: ImportFileInput[],
  opts: { targetDir?: string; conflict?: 'skip' | 'replace' | 'rename' } = {},
): Promise<ImportFilesResponse> {
  const vault = await mustGetLocalVault(vaultId);
  const targetDir = (opts.targetDir ?? '').replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
  if (targetDir) assertNotProtected(targetDir);
  const conflict = opts.conflict ?? 'rename';

  const imported: string[] = [];
  const skipped: string[] = [];
  const renamed: Array<{ from: string; to: string }> = [];
  const errors: Array<{ file: string; reason: string }> = [];

  for (const f of files) {
    const desiredRel = targetDir ? `${targetDir}/${f.name}` : f.name;
    try {
      let { abs, normRel } = resolveConfinedPath(vault.path, desiredRel);
      assertNotProtected(normRel);

      if (fs.existsSync(abs)) {
        if (conflict === 'skip') {
          skipped.push(normRel);
          continue;
        }
        if (conflict === 'rename') {
          const ext = path.posix.extname(normRel);
          const stem = normRel.slice(0, normRel.length - ext.length);
          let n = 1;
          while (fs.existsSync(abs)) {
            const candidateRel = `${stem} (${n++})${ext}`;
            const resolved = resolveConfinedPath(vault.path, candidateRel);
            abs = resolved.abs;
            normRel = resolved.normRel;
          }
          fs.mkdirSync(path.dirname(abs), { recursive: true });
          fs.writeFileSync(abs, f.content);
          renamed.push({ from: desiredRel, to: normRel });
          continue;
        }
      }

      fs.mkdirSync(path.dirname(abs), { recursive: true });
      fs.writeFileSync(abs, f.content);
      imported.push(normRel);
    } catch (err) {
      errors.push({
        file: f.name,
        reason: err instanceof Error ? err.message : String(err),
      });
    }
  }

  return { imported, skipped, renamed, errors };
}
