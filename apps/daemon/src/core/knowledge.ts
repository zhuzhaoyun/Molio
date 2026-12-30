/**
 * Knowledge Base filesystem operations — scan directory tree, read/write files.
 * Vaults map to local folders; files live on disk (not in SQLite).
 */

import fs from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import path from 'node:path';
import trash from 'trash';
import type { TreeNode, FileContent } from '@molio/contracts';
import { detectEncoding, decodeAll, decideReadStrategy, FileTooLargeError, ENCODING_SAMPLE_BYTES } from './encoding.js';
// Pruning predicate + caps live in a dependency-free module so importing them
// (e.g. from VaultWatcher) does not transitively load encoding.ts.
export { PRUNE_DIR_NAMES, isPrunedDirName, MAX_DIR_ENTRIES, MAX_TOTAL } from './vault-prune.js';
import { isPrunedDirName, MAX_DIR_ENTRIES, MAX_TOTAL, warnOversizedDir } from './vault-prune.js';
import { ThrottledWarn } from './throttled-warn.js';
import {
  withinBoundary,
  isWithinRoot,
  safeRealpath,
  isExternalMountPath,
  resolveVirtualToReal,
  type ExternalRootRef,
} from './external-roots.js';
import {
  MINDMAP_EXTS,
  isMindMapFile,
  extractMindMapMarkdown,
  MindMapParseError,
  MindMapProtectedError,
} from './mindmap/index.js';
export { MINDMAP_EXTS, MindMapProtectedError };

// The "hit MAX_TOTAL … truncating" warning fires at most once per scan, but the
// UI rescans the vault on every `tree-changed` event and on mount/vault-switch —
// so a vault that genuinely exceeds the cap re-triggers it many times a second.
// Throttle per (fn, dir); suppressed repeats fold into the next emission (see
// throttled-warn.ts). Same stderr→SLS-ERROR noise rationale as the
// oversized-directory warning.
const maxTotalWarn = new ThrottledWarn();

/** Reset the MAX_TOTAL throttle — test hook so cases start from a clean slate. */
export function resetMaxTotalWarnState(): void {
  maxTotalWarn.reset();
}

interface ScanCtx {
  visited: number;
  stopped: boolean;
  maxDirEntries: number;
  maxTotal: number;
  roots: ExternalRootRef[];
  /** realpaths of symlink-derived directories already entered — cycle guard. */
  seen: Set<string>;
}

/** Optional overrides for scanTree / countFiles caps (mainly for tests). */
export interface ScanOpts {
  maxDirEntries?: number;
  maxTotal?: number;
  /** Registered external roots — links resolving outside these are invisible. */
  externalRoots?: ExternalRootRef[];
}

/**
 * Scan a vault directory and return the file tree.
 * Only includes supported file types (see ALLOWED_EXTS) and directories.
 * Pruned directories (PRUNE_DIR_NAMES / oversized) are not descended into.
 */
export function scanTree(vaultPath: string, relBase = '', opts: ScanOpts = {}): TreeNode[] {
  return scanTreeInner(vaultPath, relBase, {
    visited: 0,
    stopped: false,
    maxDirEntries: opts.maxDirEntries ?? MAX_DIR_ENTRIES,
    maxTotal: opts.maxTotal ?? MAX_TOTAL,
    roots: opts.externalRoots ?? [],
    seen: new Set<string>([safeRealpath(vaultPath)]),
  }).nodes;
}

interface ScanResult {
  nodes: TreeNode[];
  /** This directory itself was pruned (over the per-dir entry cap). */
  selfPruned?: true;
}

/**
 * Resolve a directory entry's real type, following symlinks only when the real
 * target stays inside the whitelist (vault ∪ registered external roots).
 * Returns null when the entry must be treated as invisible — an unregistered
 * or dangling link, or one whose real target is a pruned directory.
 *
 * `linkReal` is non-null only for symlink-derived entries and is what the
 * callers' cycle guards key on (a plain directory can never close a loop).
 */
export function resolveEntry(
  entry: fs.Dirent,
  absDir: string,
  vaultPath: string,
  roots: ExternalRootRef[],
): { isDir: boolean; isFile: boolean; linkReal: string | null } | null {
  let isDir = entry.isDirectory();
  let isFile = entry.isFile();
  let linkReal: string | null = null;

  // A junction/symlink reports neither isDirectory nor isFile on its Dirent.
  // Follow it, but only if the real target is inside the whitelist; otherwise
  // treat it as invisible (not an error).
  if (entry.isSymbolicLink()) {
    try {
      const linkAbs = path.join(absDir, entry.name);
      const real = fs.realpathSync(linkAbs);
      if (!withinBoundary(real, vaultPath, roots)) return null;
      // Pruning is name-based on the LINK name; a link whose real target is a
      // pruned artifact dir *inside the vault* (e.g. `notes -> <vault>/node_modules`)
      // would otherwise be walked, bypassing vault-prune's FD/event-loop safeguard.
      // Scoped to in-vault targets on purpose: a REGISTERED external root is
      // explicitly requested by the user, so a target folder legitimately named
      // `dist` / `out` / `.notes` must not silently vanish from the tree while
      // the API keeps reporting the mount as valid ("registered ⇒ visible").
      if (isWithinRoot(safeRealpath(vaultPath), real) && isPrunedDirName(path.basename(real))) {
        return null;
      }
      const st = fs.statSync(linkAbs);
      isDir = st.isDirectory();
      isFile = st.isFile();
      linkReal = real;
    } catch {
      return null; // dangling link
    }
  }
  return { isDir, isFile, linkReal };
}

function scanTreeInner(vaultPath: string, relBase: string, ctx: ScanCtx): ScanResult {
  if (ctx.stopped) return { nodes: [] };
  const absDir = relBase ? path.join(vaultPath, relBase) : vaultPath;
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(absDir, { withFileTypes: true });
  } catch {
    return { nodes: [] };
  }

  // Backstop: prune oversized subtrees instead of stat-ing thousands of files.
  // Return empty children flagged selfPruned — the parent still pushes the
  // directory node (now empty + pruned) so the UI can show a "too many files"
  // hint instead of a silent blank that reads as "the click did nothing".
  if (entries.length > ctx.maxDirEntries) {
    warnOversizedDir('scanTree', absDir, entries.length, ctx.maxDirEntries);
    return { nodes: [], selfPruned: true };
  }
  const nodes: TreeNode[] = [];

  for (const entry of entries) {
    const relPath = relBase ? `${relBase}/${entry.name}` : entry.name;

    // Resolve first: the name-based prune below must be able to tell a plain
    // artifact directory from a REGISTERED external mount link whose label
    // happens to be a pruned name. The default label is the target's basename,
    // so mounting `/data/dist` or `~/.notes` yields exactly that — and hiding it
    // would leave a mount the API reports as valid with no tree entry at all.
    const entryInfo = resolveEntry(entry, absDir, vaultPath, ctx.roots);
    if (!entryInfo) continue;

    // Prune by entry name (node_modules / dist / .git …) — but never a link that
    // resolves into a registered external root: that mount was explicitly
    // requested, so its label must not silently hide it.
    const isRegisteredMount =
      !!entryInfo.linkReal && !isWithinRoot(safeRealpath(vaultPath), entryInfo.linkReal);
    if (isPrunedDirName(entry.name) && !isRegisteredMount) continue;

    if (entryInfo.isDir) {
      // Cycle guard: only symlink-derived dirs can form loops.
      if (entryInfo.linkReal) {
        if (ctx.seen.has(entryInfo.linkReal)) continue;
        ctx.seen.add(entryInfo.linkReal);
      }
      const child = scanTreeInner(vaultPath, relPath, ctx);
      // Release on unwind: cycles still terminate (an ancestor stays on the
      // stack while its descendant re-enters), but the same real dir reached
      // through two sibling links is no longer silently dropped, and the
      // winner no longer depends on readdir order.
      if (entryInfo.linkReal) ctx.seen.delete(entryInfo.linkReal);
      nodes.push({
        name: entry.name,
        path: relPath,
        type: 'directory',
        children: child.nodes,
        pruned: child.selfPruned || undefined,
      });
      if (ctx.stopped) break;
    } else if (entryInfo.isFile && isSupportedFile(entry.name)) {
      ctx.visited++;
      if (ctx.visited > ctx.maxTotal) {
        if (!ctx.stopped) {
          ctx.stopped = true;
          maxTotalWarn.warn(
            `scanTree:${absDir}`,
            `[knowledge] scanTree hit MAX_TOTAL (${ctx.maxTotal}) file cap, truncating at ${absDir}`,
          );
        }
        break;
      }
      const absFile = path.join(absDir, entry.name);
      // readdir 与 stat 之间文件可能已被删/移走（agent 直写、回收站删除、外部
      // 编辑器）：单个文件消失不该让整棵树的请求 500 —— 跳过它即可，下一次扫描
      // 自然收敛。前端刷新失败是静默的，500 会让用户看到一棵不动的旧树。
      let stat: fs.Stats;
      try {
        stat = fs.statSync(absFile);
      } catch {
        continue;
      }
      nodes.push({
        name: entry.name,
        path: relPath,
        type: 'file',
        size: stat.size,
        modifiedAt: stat.mtimeMs,
      });
    }
  }

  // Sort: directories first, then files, alphabetically
  nodes.sort((a, b) => {
    if (a.type !== b.type) return a.type === 'directory' ? -1 : 1;
    return a.name.localeCompare(b.name);
  });

  return { nodes };
}

/**
 * Count all supported files in a vault directory (recursive).
 * Pruned directories (PRUNE_DIR_NAMES / oversized) are not descended into.
 */
export function countFiles(vaultPath: string, opts: ScanOpts = {}): number {
  // Deliberately does NOT follow links: the count stays conservative and never
  // queries the external-root whitelist (see scanTree for the followed variant).
  return countFilesInner(vaultPath, {
    visited: 0,
    stopped: false,
    maxDirEntries: opts.maxDirEntries ?? MAX_DIR_ENTRIES,
    maxTotal: opts.maxTotal ?? MAX_TOTAL,
    roots: [],
    seen: new Set<string>(),
  });
}

function countFilesInner(dir: string, ctx: ScanCtx): number {
  if (ctx.stopped) return 0;
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return 0;
  }
  if (entries.length > ctx.maxDirEntries) {
    warnOversizedDir('countFiles', dir, entries.length, ctx.maxDirEntries);
    return 0;
  }
  let count = 0;
  for (const entry of entries) {
    if (isPrunedDirName(entry.name)) continue;
    if (entry.isDirectory()) {
      count += countFilesInner(path.join(dir, entry.name), ctx);
      if (ctx.stopped) break;
    } else if (entry.isFile() && isSupportedFile(entry.name)) {
      ctx.visited++;
      if (ctx.visited > ctx.maxTotal) {
        if (!ctx.stopped) {
          ctx.stopped = true;
          maxTotalWarn.warn(
            `countFiles:${dir}`,
            `[knowledge] countFiles hit MAX_TOTAL (${ctx.maxTotal}) file cap, truncating at ${dir}`,
          );
        }
        break;
      }
      count++;
    }
  }
  return count;
}

/**
 * Read a file from a vault. Path is relative to vault root.
 * For text files, returns content as UTF-8 string.
 * For binary files (images, PDF, DOCX), content is empty — use raw file URL or openPath.
 *
 * `externalRoots` widens the readable boundary to the registered source roots
 * (see external-roots.ts); without it only the vault itself is readable.
 */
export function readFile(
  vaultPath: string,
  relPath: string,
  opts: { force?: boolean; externalRoots?: ExternalRootRef[] } = {},
): FileContent {
  const roots = opts.externalRoots ?? [];
  // Normalize agent-absolute / ./-prefixed paths for disk resolution, but echo
  // the caller's original path in the response (existing API contract).
  const reqPath = relPath;
  relPath = toVaultRelativePath(vaultPath, relPath);

  // A registered mount addresses a real folder OUTSIDE the vault, so it cannot
  // go through resolveFilePath/fallbacks — resolve it against the registry and
  // boundary-check the realpath below. An UNKNOWN label falls through to the
  // normal resolution instead: `external/` is then just an ordinary vault
  // folder, and a genuine (unregistered) mount link is still refused by the
  // realpath boundary a few lines down.
  let resolved: string;
  let external = false;
  const mountTarget = resolveVirtualToReal(vaultPath, roots, relPath);
  if (mountTarget) {
    if (!fs.existsSync(mountTarget)) {
      const err = new Error(`File not found: ${relPath}`) as NodeJS.ErrnoException;
      err.code = 'ENOENT';
      throw err;
    }
    resolved = mountTarget;
    external = true;
  } else {
    resolved = resolveFilePath(vaultPath, relPath);
    if (!fs.existsSync(resolved)) {
      resolved = resolveWithFallbacks(vaultPath, relPath);
    }
  }

  if (!fs.existsSync(resolved)) {
    const err = new Error(`File not found: ${relPath}`) as NodeJS.ErrnoException;
    err.code = 'ENOENT';
    throw err;
  }

  // Follow symlinks and re-validate the real path is still inside the vault (or
  // a registered external root) before reading — defends against a symlink
  // swapped in to escape the boundary. Mounted paths are already outside the
  // vault lexically, so only the realpath whitelist applies to them.
  const real = external
    ? realWithinBoundary(vaultPath, resolved, roots)
    : resolveRealWithinVault(vaultPath, resolved, roots);

  const stat = fs.statSync(real);
  const mimeType = getMimeType(path.basename(real));
  const isText = isTextFile(real);
  const isMindMap = isMindMapFile(real);

  // Three-tier cap. Encoding is detected from a 64KB sample for text files so
  // even tooLarge text files report their encoding on the card.
  const strategy = decideReadStrategy(stat.size, opts.force === true);
  const sample = isText ? readSample(real, ENCODING_SAMPLE_BYTES) : Buffer.alloc(0);
  const encoding = isText ? detectEncoding(sample) : undefined;

  if (strategy === 'refuse') {
    throw new FileTooLargeError(stat.size);
  }
  if (strategy === 'tooLarge') {
    return {
      path: reqPath, content: '', size: stat.size, modifiedAt: stat.mtimeMs, mimeType, encoding,
      tooLarge: true, ...(isMindMap ? { kind: 'mindmap' as const } : {}),
    };
  }

  let content = '';
  let revision: string | undefined;
  let parseError: string | undefined;
  if (isText) {
    const bytes = fs.readFileSync(real);
    revision = fileRevision(stat, bytes);
    content = decodeAll(bytes, encoding ?? 'utf-8');
  } else if (isMindMap) {
    try {
      content = extractMindMapMarkdown(real);
    } catch (err) {
      parseError = err instanceof MindMapParseError ? err.code : 'XMIND_INVALID';
      const reason = XMIND_PARSE_REASON[parseError] ?? '文件格式不受支持或已损坏';
      content = `> [!warning]\n> 无法解析该 XMind 文件（${reason}）。请点击顶部按钮在 XMind 中打开查看。\n`;
    }
  }
  return {
    path: reqPath,
    content,
    revision,
    size: stat.size,
    modifiedAt: stat.mtimeMs,
    mimeType,
    encoding,
    ...(isMindMap ? { kind: 'mindmap' as const } : {}),
    ...(parseError ? { parseError } : {}),
  };
}

/** Read up to `n` bytes from the start of a file (for encoding detection). */
function readSample(filePath: string, n: number): Buffer {
  const fd = fs.openSync(filePath, 'r');
  try {
    const buf = Buffer.allocUnsafe(Math.min(n, fs.fstatSync(fd).size));
    fs.readSync(fd, buf, 0, buf.length, 0);
    return buf;
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * Candidate relPaths to try for a requested file, in priority order:
 *   1. the path as requested;
 *   2. with Windows separators normalized to '/' — AI citations of Windows
 *      paths often keep backslashes ('work\raw\a.txt') on any host OS;
 *   3. with a leading vault-directory-name segment stripped — truncated
 *      absolute citations arrive as '<vaultDir>/raw/a.txt' (2026-09 support
 *      incident: '01M10…-vault/raw/…' references were unresolvable forever
 *      even though the file sat at 'raw/…' inside the vault).
 */
function citationCandidates(vaultPath: string, relPath: string): string[] {
  const out = new Set<string>([relPath]);
  const normalized = relPath.replace(/\\/g, '/');
  out.add(normalized);
  const vaultDirName = path.basename(vaultPath);
  const ci = process.platform === 'win32';
  const eq = (a: string, b: string): boolean =>
    ci ? a.toLowerCase() === b.toLowerCase() : a === b;
  const segs = normalized.split('/');
  for (let i = segs.length - 2; i >= 0; i--) {
    const seg = segs[i];
    if (seg && eq(seg, vaultDirName)) {
      out.add(segs.slice(i + 1).join('/'));
      break;
    }
  }
  return [...out];
}

/**
 * Try multiple fallback strategies to find a file that may be missing
 * an extension, in a subdirectory, or have case mismatches.
 */
function resolveWithFallbacks(vaultPath: string, relPath: string): string {
  for (const candidate of citationCandidates(vaultPath, relPath)) {
    const hit = tryResolveCandidate(vaultPath, candidate);
    if (hit) return hit;
  }
  // Return the original resolved path if all fallbacks fail
  return resolveFilePath(vaultPath, relPath);
}

/** Resolve directory segments case-insensitively, retaining real names and the vault boundary. */
function resolveDirectoryCase(vaultPath: string, requestedDir: string): string | null {
  const root = path.resolve(vaultPath);
  assertWithinVault(vaultPath, requestedDir);
  let current = root;
  try {
    for (const segment of path.relative(root, requestedDir).split(path.sep).filter(Boolean)) {
      const entries = fs.readdirSync(current, { withFileTypes: true });
      if (entries.length > MAX_DIR_ENTRIES) return null;
      // existsSync is case-insensitive on Windows and can therefore succeed
      // for a differently-cased request. Always recover the spelling from
      // the directory entry so canonical paths match the vault tree.
      const exact = entries.find((entry) => entry.name === segment);
      const matches = entries.filter((entry) => entry.name.toLowerCase() === segment.toLowerCase());
      // Prefer an exact spelling; otherwise an ambiguous case-insensitive
      // match must not resolve to an arbitrary entry.
      const match = exact ?? (matches.length === 1 ? matches[0] : undefined);
      if (!match) return null;
      const candidate = path.join(current, match.name);
      const real = resolveRealWithinVault(vaultPath, candidate);
      if (!fs.statSync(real).isDirectory()) return null;
      current = candidate;
    }
    return current;
  } catch {
    return null;
  }
}

/** Recover the actual on-disk spelling for an existing file path. */
function resolveFileCase(vaultPath: string, requestedFile: string): string | null {
  const exact = resolveFilePath(vaultPath, requestedFile);
  const dir = resolveDirectoryCase(vaultPath, path.dirname(exact));
  if (!dir) return null;
  try {
    const entries = fs.readdirSync(dir);
    const base = path.basename(exact);
    const exactEntry = entries.find((entry) => entry === base);
    const matches = entries.filter((entry) => entry.toLowerCase() === base.toLowerCase());
    const match = exactEntry ?? (matches.length === 1 ? matches[0] : undefined);
    if (!match) return null;
    const candidate = path.join(dir, match);
    resolveRealWithinVault(vaultPath, candidate);
    return candidate;
  } catch {
    return null;
  }
}

/** Run the per-candidate fallback strategies (prefixes, .md, case, stem). */
function tryResolveCandidate(vaultPath: string, relPath: string): string | null {
  const ext = path.extname(relPath).toLowerCase();
  const hasExt = !!ext;

  // Prefixes to try: vault root, then wiki/ subdirectory
  const prefixes = [''];
  if (!relPath.startsWith('wiki/')) {
    prefixes.push('wiki/');
  }

  for (const prefix of prefixes) {
    const baseRelPath = prefix + relPath;

    // Strategy A: exact path
    const exact = resolveFilePath(vaultPath, baseRelPath);
    if (fs.existsSync(exact)) return exact;

    const targetDir = resolveDirectoryCase(vaultPath, path.dirname(exact));
    if (!targetDir) continue;

    // Strategy B: add .md extension (preserve on-disk case by listing entries)
    if (!hasExt) {
      const md = resolveFilePath(vaultPath, baseRelPath + '.md');
      const mdDir = targetDir;
      const mdBase = path.basename(md);
      try {
        const mdEntries = fs.readdirSync(mdDir);
        const mdMatch = mdEntries.find((e) => e.toLowerCase() === mdBase.toLowerCase());
        if (mdMatch) {
          const candidate = path.join(mdDir, mdMatch);
          assertWithinVault(vaultPath, candidate);
          return candidate;
        }
      } catch {
        // directory not found — continue to next strategy
      }
    }

    // Strategy C: case-insensitive search in the target directory
    const targetBase = path.basename(exact);
    const targetLower = targetBase.toLowerCase();
    try {
      const entries = fs.readdirSync(targetDir);
      // Exact case-insensitive match
      let match = entries.find((e) => e.toLowerCase() === targetLower);
      // Try with .md if original has no extension (.md has priority over other exts)
      if (!match && !hasExt) {
        match = entries.find((e) => e.toLowerCase() === targetLower + '.md');
      }
      // Stem match for any other supported extension. .md was already tried
      // above, so this only fires for non-md files (e.g. [[entities/报告]] →
      // 报告.pdf). Mirrors the daemon-wide rule that .md is the primary format.
      if (!match && !hasExt) {
        match = entries.find((e) => {
          const eExt = path.extname(e).toLowerCase();
          if (eExt === '.md' || !ALLOWED_EXTS.includes(eExt)) return false;
          return path.basename(e, eExt).toLowerCase() === targetLower;
        });
      }
      if (match) {
        // Re-validate so a matched entry can never bypass the vault boundary
        // (defense-in-depth).
        const candidate = path.join(targetDir, match);
        assertWithinVault(vaultPath, candidate);
        return candidate;
      }
    } catch {
      // directory not found — try next prefix
    }
  }

  // Strategy D: bare page name (no directory component) — recursively search
  // the vault. Wiki links are conventionally bare page names like
  // "[[知识库五范式]]", but the file usually lives in a nested wiki/
  // subdirectory, so the per-directory search above misses it. Walk the tree
  // for a file whose stem matches (case-insensitive, ±.md).
  if (!relPath.includes('/')) {
    const found = findFileByStem(vaultPath, relPath, hasExt);
    if (found) return found;
  }

  // All strategies missed for this candidate
  return null;
}

/**
 * Recursively walk the vault for a file matching a bare page name.
 * - With extension: match the full filename (case-insensitive).
 * - Without extension: match the filename stem (basename minus extension),
 *   so "[[知识库五范式]]" resolves to "知识库五范式.md" anywhere in the tree.
 * Hidden entries (`.molio`, `.claude`, …) are skipped.
 */
function findFileByStem(
  vaultPath: string,
  bareName: string,
  hasExt: boolean,
): string | null {
  const nameLower = bareName.toLowerCase();
  const stemLower = hasExt
    ? path.basename(bareName, path.extname(bareName)).toLowerCase()
    : nameLower;
  let result: string | null = null;

  const walk = (dir: string): void => {
    if (result) return;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    // Don't descend into oversized directories — a wiki link target never
    // lives inside a dumped dataset, and walking 50k entries is wasteful.
    if (entries.length > MAX_DIR_ENTRIES) return;
    for (const entry of entries) {
      if (isPrunedDirName(entry.name)) continue;
      const abs = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(abs);
        if (result) return;
      } else if (entry.isFile()) {
        const entryLower = entry.name.toLowerCase();
        const match = hasExt
          ? entryLower === nameLower
          : entryLower === nameLower ||
            path.basename(entry.name, path.extname(entry.name)).toLowerCase() === stemLower;
        if (match) {
          assertWithinVault(vaultPath, abs);
          result = abs;
          return;
        }
      }
    }
  };

  walk(vaultPath);
  return result;
}

/**
 * Normalize a client-supplied path into a vault-relative path before the
 * strict resolvers see it. Claude Code's Write tool reports file paths as
 * absolute (e.g. `/vault/wiki/hot.md`) or `./wiki/hot.md`; the read API is
 * documented as vault-relative. Absolute paths that live inside the vault are
 * reduced to vault-relative form; `./` prefixes are stripped. Paths that
 * resolve outside the vault are left untouched so `resolveFilePath`'s
 * assertWithinVault still rejects them (defense against traversal).
 */
export function toVaultRelativePath(vaultPath: string, relPath: string): string {
  if (!relPath) return relPath;
  // Normalize Windows separators — Write input may come from a win agent.
  const p = relPath.replace(/\\/g, '/');
  if (path.isAbsolute(p)) {
    const rel = path.relative(path.resolve(vaultPath), p);
    if (!rel.startsWith('..') && !path.isAbsolute(rel)) {
      return rel.split(path.sep).join('/');
    }
    return p;
  }
  // Relative: strip a leading `./` and redundant leading slashes.
  return p.replace(/^\.\/+/, '');
}

/** Resolve a vault-relative path to an absolute filesystem path. */
export function resolveFilePath(vaultPath: string, relPath: string): string {
  const absFile = path.join(vaultPath, relPath);
  const resolved = path.resolve(absFile);
  assertWithinVault(vaultPath, resolved);
  return resolved;
}

/**
 * Resolve a vault-relative path to its canonical vault-relative path (with the
 * real on-disk extension), WITHOUT reading the file. Returns null if no file
 * matches. Used by the resolve API so the frontend can normalize assistant /
 * molio:// / wiki-link paths against the same logic readFile uses — keeping
 * "open from chat link" consistent with "open from directory".
 *
 * `externalRoots` mirrors readFile: a path under the virtual external namespace
 * resolves against the registry, and its canonical form IS the virtual path
 * (the on-disk target is meaningless to the tree, which lists mount content
 * under `external/<label>/...`).
 */
export function resolveCanonicalPath(
  vaultPath: string,
  relPath: string,
  externalRoots: ExternalRootRef[] = [],
): string | null {
  if (!relPath) return null;
  relPath = toVaultRelativePath(vaultPath, relPath);
  if (isExternalMountPath(relPath)) {
    // Unknown label → fall through and treat `external/` as an ordinary vault
    // folder (the realpath boundary below still refuses a genuine mount link).
    const target = resolveVirtualToReal(vaultPath, externalRoots, relPath);
    if (target) {
      if (!fs.existsSync(target)) return null;
      try {
        realWithinBoundary(vaultPath, target, externalRoots);
      } catch {
        return null;
      }
      return relPath;
    }
  }
  let resolved: string;
  try {
    resolved = resolveFilePath(vaultPath, relPath);
    if (fs.existsSync(resolved)) {
      // On case-insensitive filesystems existsSync accepts aliases with the
      // wrong spelling. Return the directory entry's canonical path instead.
      if (process.platform === 'win32' || process.platform === 'darwin') {
        resolved = resolveFileCase(vaultPath, relPath) ?? resolved;
      }
    } else {
      resolved = resolveWithFallbacks(vaultPath, relPath);
    }
  } catch {
    return null;
  }
  if (!fs.existsSync(resolved)) return null;
  try {
    // Security: confirm the real path is still inside the vault or a whitelisted
    // external root (symlink-escape guard). We do NOT use the realpath for the
    // relative path computation — scanTree stores paths relative to the
    // (non-realpath) vaultPath, so we match that to keep tree node.path equal.
    resolveRealWithinVault(vaultPath, resolved, externalRoots);
  } catch {
    return null;
  }
  return path.relative(path.resolve(vaultPath), resolved).split(path.sep).join('/');
}

/**
 * Verify an already-resolved absolute path stays inside the vault root.
 * Uses a trailing path separator so a sibling directory like
 * `/data/vault-secret` is NOT mistaken for `/data/vault`. The daemon has no
 * authentication (CORS allows any localhost origin), so this guard is the
 * primary boundary against path-traversal exfiltration.
 */
export function assertWithinVault(vaultPath: string, resolved: string): void {
  const vaultRoot = path.resolve(vaultPath);
  if (resolved !== vaultRoot && !resolved.startsWith(vaultRoot + path.sep)) {
    throw new Error('Path traversal not allowed');
  }
}

/**
 * Resolve the real on-disk path (following symlinks) and confirm it remains
 * inside the vault OR inside a registered external root. Closes a
 * TOCTOU/symlink-escape: between an existsSync check and a later read, a file
 * could be replaced with a symlink pointing outside the boundary, and
 * statSync/readFileSync follow symlinks by default.
 *
 * The vault root itself may contain symlink components (e.g. macOS tmpdir
 * `/var` → `/private/var`), so we canonicalize both sides before comparing.
 * `roots` is the whitelist; an empty list degrades to the vault-only boundary.
 */
function resolveRealWithinVault(vaultPath: string, resolved: string, roots: ExternalRootRef[] = []): string {
  // Lexical layer: the path string must not escape the vault. Kept separate
  // from the realpath layer so `external/<label>/...` (lexically inside the
  // vault, physically outside it) passes here and is judged below.
  assertWithinVault(vaultPath, resolved);
  return realWithinBoundary(vaultPath, resolved, roots);
}

/**
 * realpath the candidate and enforce the readable boundary (vault ∪ registered
 * external roots). `withinBoundary` compares the path it is handed verbatim —
 * it never realpaths — so the symlink resolution has to happen here.
 */
function realWithinBoundary(vaultPath: string, resolved: string, roots: ExternalRootRef[]): string {
  const real = fs.realpathSync(resolved);
  if (!withinBoundary(real, vaultPath, roots)) {
    throw new Error('Path traversal not allowed');
  }
  return real;
}

/**
 * True when a mutation's destination is physically inside the vault.
 *
 * A string prefix check cannot express this, so this resolves instead: Windows
 * and default macOS filesystems are case-insensitive (`External/` names the
 * same junction as `external/`), win32 additionally strips trailing dots/spaces
 * and offers 8.3 short names (`external./…`, `EXTERNAL~1/…`), and a symlink
 * inside the vault can alias any target. Paths are also routinely produced by
 * an LLM, so spelling variants are the normal case, not the adversarial one.
 *
 * We resolve the destination's nearest EXISTING ancestor — the deepest
 * component the OS will hand a realpath back for; for a file that does not
 * exist yet that is its parent directory, i.e. where the write would land —
 * and require the result to stay inside the vault. External roots are
 * deliberately NOT part of this boundary: they are read-only.
 *
 * Accepted delta: a write routed through a vault-internal symlink pointing
 * outside the vault is refused instead of followed.
 */
function isWriteWithinVault(resolved: string, vaultPath: string): boolean {
  let probe = resolved;
  while (!fs.existsSync(probe)) {
    const parent = path.dirname(probe);
    if (parent === probe) break; // filesystem root
    probe = parent;
  }
  // safeRealpath, not realpathSync: a dangling link would otherwise throw a
  // filesystem error here instead of being judged by the caller.
  return isWithinRoot(safeRealpath(vaultPath), safeRealpath(probe));
}

/**
 * Reject a mutation whose destination resolves outside the vault — the external
 * source roots are folders Molio does not own (a link, not a copy), so a write
 * there would silently edit files outside the vault.
 */
export function assertWriteWithinVault(resolved: string, vaultPath: string): void {
  if (isWriteWithinVault(resolved, vaultPath)) return;
  const err = new Error('External source roots are read-only (cannot write outside the vault)') as NodeJS.ErrnoException;
  err.code = 'E_EXTERNAL_READONLY';
  throw err;
}

export class FileConflictError extends Error {
  constructor() {
    super('磁盘文件已变化、只读或正被修改，已阻止覆盖。当前编辑仍保留。');
  }
}

// Compare original bytes (before decoding) and identity, not the client clock
// or mtime alone. Same-sized edits and path replacements must both be noticed.
function fileRevision(stat: fs.Stats, bytes: Buffer): string {
  return createHash('sha256').update(stat.dev + ':' + stat.ino + ':').update(bytes).digest('hex');
}

function saveRevision(resolved: string, expected: unknown, content: string): string {
  if (typeof expected !== 'string' || !/^[a-f0-9]{64}$/.test(expected)) throw new FileConflictError();
  const stat = fs.lstatSync(resolved, { throwIfNoEntry: false });
  if (!stat?.isFile() || stat.nlink !== 1 || decideReadStrategy(stat.size, true) !== 'full') {
    throw new FileConflictError();
  }
  // Renaming a sibling only requires directory permissions on POSIX.
  // Preserve the write barrier of the old in-place save, including ACLs.
  if ((stat.mode & 0o222) === 0) throw new FileConflictError();
  try {
    fs.accessSync(resolved, fs.constants.W_OK);
  } catch {
    throw new FileConflictError();
  }
  // Stage before the final check so even a disk-full failure preserves the original.
  const tmp = path.join(path.dirname(resolved), '.molio-save-' + randomUUID());
  const bytes = Buffer.from(content, 'utf8');
  const fd = fs.openSync(tmp, 'wx', stat.mode & 0o777);
  try {
    try {
      fs.writeFileSync(fd, bytes);
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    const next = fileRevision(fs.statSync(tmp), bytes);
    const current = fs.lstatSync(resolved, { throwIfNoEntry: false });
    if (!current?.isFile() || current.nlink !== 1 || current.mode !== stat.mode || current.size !== stat.size ||
        fileRevision(current, fs.readFileSync(resolved)) !== expected) throw new FileConflictError();
    fs.renameSync(tmp, resolved);
    return next;
  } catch (err) {
    fs.rmSync(tmp, { force: true });
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') throw new FileConflictError();
    throw err;
  }
}

/** Unconditional creation, or compare-and-replace when given an editor revision. */
export function writeFile(vaultPath: string, relPath: string, content: string, expectedRevision?: unknown): string | void {
  const absFile = path.join(vaultPath, relPath);

  // Security: prevent path traversal (sibling-directory bypass), then confirm
  // where the write actually lands (symlink / case-insensitive aliases).
  const resolved = path.resolve(absFile);
  assertWithinVault(vaultPath, resolved);
  assertWriteWithinVault(resolved, vaultPath);

  // Mind-map source files are user assets owned by XMind: the read/index side
  // parses them, but a text write (append/save/create, incl. case variants on
  // case-insensitive filesystems) must never replace the binary.
  if (isMindMapFile(resolved)) {
    throw new MindMapProtectedError(relPath);
  }

  if (expectedRevision !== undefined) return saveRevision(resolved, expectedRevision, content);
  fs.mkdirSync(path.dirname(resolved), { recursive: true });
  fs.writeFileSync(resolved, content, 'utf-8');
}

export class DeleteTargetError extends Error {
  constructor() {
    super('Delete target changed or invalid. Refresh the vault and confirm the selection again.');
  }
}

// A file confirmation must never authorize a recursive directory removal.
// Containment alone also accepts the vault root itself (e.g. "sub/..").
async function trashEntry(vaultPath: string, relPath: string, directory: boolean): Promise<void> {
  const resolved = path.resolve(path.join(vaultPath, relPath));
  assertWithinVault(vaultPath, resolved);
  assertWriteWithinVault(resolved, vaultPath);
  if (resolved === path.resolve(vaultPath)) throw new DeleteTargetError();
  const stat = fs.lstatSync(resolved, { throwIfNoEntry: false });
  if (!stat) return;
  if (!(directory ? stat.isDirectory() : stat.isFile()) ||
      safeRealpath(resolved) === safeRealpath(vaultPath)) {
    throw new DeleteTargetError();
  }
  await trash(resolved);
}

/** Move a single file to the system recycle bin. */
export async function deleteFile(vaultPath: string, relPath: string): Promise<void> {
  await trashEntry(vaultPath, relPath, false);
}

/**
 * Rename / move a file or directory within a vault.
 */
export function renamePath(vaultPath: string, oldRelPath: string, newRelPath: string): void {
  const absOld = path.resolve(path.join(vaultPath, oldRelPath));
  const absNew = path.resolve(path.join(vaultPath, newRelPath));

  // Security: both paths must be inside the vault...
  assertWithinVault(vaultPath, absOld);
  assertWithinVault(vaultPath, absNew);
  // ...and both must resolve there on disk. Both directions of a move matter:
  // moving a mounted file out would remove it from the user's folder, moving
  // one in would write to it.
  assertWriteWithinVault(absOld, vaultPath);
  assertWriteWithinVault(absNew, vaultPath);

  // Protected-dir guard: don't move files out of or into protected directories
  if (isInsideProtected(oldRelPath)) {
    throw new Error(`Cannot move files out of protected directory: ${oldRelPath}`);
  }
  if (isInsideProtected(newRelPath)) {
    throw new Error(`Cannot move files into protected directory: ${newRelPath}`);
  }

  if (!fs.existsSync(absOld)) {
    throw new Error(`Source not found: ${oldRelPath}`);
  }

  // Create parent directories for the new path
  fs.mkdirSync(path.dirname(absNew), { recursive: true });
  fs.renameSync(absOld, absNew);
}

/**
 * Delete a directory (recursively) from a vault — moves to system recycle bin.
 */
export async function deleteDirectory(vaultPath: string, relPath: string): Promise<void> {
  await trashEntry(vaultPath, relPath, true);
}

/**
 * Create a directory inside a vault.
 */
export function createDirectory(vaultPath: string, relPath: string): void {
  const absDir = path.join(vaultPath, relPath);

  const resolved = path.resolve(absDir);
  assertWithinVault(vaultPath, resolved);
  assertWriteWithinVault(resolved, vaultPath);

  fs.mkdirSync(resolved, { recursive: true });
}

/**
 * Ensure a vault directory exists on disk.
 */
export function ensureVaultDir(vaultPath: string): void {
  fs.mkdirSync(vaultPath, { recursive: true });
}

function isSupportedFile(name: string): boolean {
  const ext = path.extname(name).toLowerCase();
  return ALLOWED_EXTS.includes(ext);
}

/** Text file extensions — content read as UTF-8 */
export const TEXT_EXTS = [
  // Documents / structured text
  '.md', '.txt', '.html', '.htm', '.json', '.yaml', '.yml',
  // Code — agents routinely write scripts into vaults (e.g. data pipelines
  // alongside wiki sources); read them back as text, not "binary".
  '.py', '.js', '.mjs', '.cjs', '.ts', '.tsx', '.jsx',
  '.java', '.c', '.h', '.cpp', '.hpp', '.go', '.rs', '.rb', '.php', '.swift', '.kt',
  '.sh', '.bash', '.zsh', '.bat', '.ps1',
  '.css', '.scss', '.less',
  // Data / config
  '.csv', '.tsv', '.xml', '.toml', '.ini', '.cfg', '.conf', '.sql', '.log',
];

/** Image file extensions — displayed inline via <img> */
export const IMAGE_EXTS = ['.png', '.jpg', '.jpeg', '.gif', '.svg', '.webp', '.bmp', '.ico'];

/** Video file extensions — displayed inline via <video> */
export const VIDEO_EXTS = ['.mp4', '.mov', '.webm', '.mkv', '.avi'];

/** Audio file extensions — displayed inline via <audio> */
export const AUDIO_EXTS = ['.mp3', '.wav', '.m4a', '.flac', '.aac', '.ogg'];

/** Binary file extensions — opened via system default program */
export const BINARY_EXTS = ['.pdf', '.docx', '.doc', '.pptx', '.ppt', '.xlsx', '.xls'];

/** Directories that reject external file imports and internal drag moves. */
export const PROTECTED_DIRS = ['wiki', 'docling_output'];

/** Union of all supported extensions — what scanTree displays == what imports accept. */
export const ALLOWED_EXTS = [...TEXT_EXTS, ...IMAGE_EXTS, ...VIDEO_EXTS, ...AUDIO_EXTS, ...BINARY_EXTS, ...MINDMAP_EXTS];

/** Check whether a relative path lies inside a protected directory or is one. */
export function isInsideProtected(relPath: string): boolean {
  return PROTECTED_DIRS.some(
    d => relPath === d || relPath.startsWith(d + '/')
  );
}

/** Molio 工作区目录——点目录里唯一参与发布的例外（内含 assets 等被正文引用的资源）。 */
export const MOLIO_WORKSPACE_DIR = '.molio';

/** Parse failure code → human-readable reason for the read-API warning card. */
const XMIND_PARSE_REASON: Record<string, string> = {
  XMIND_ENCRYPTED: '该文件已加密',
  XMIND_TOO_LARGE: '文件解压后超出大小上限',
  XMIND_INVALID: '文件格式不受支持或已损坏',
};

/**
 * Vault 一级「可发布目录」：非隐藏目录 + `.molio`，按名排序。
 *
 * 发布页的目录选择（GET /vaults/:id/top-dirs）与升版打包的 include 兜底共用这条规则。
 * 两处必须一致：打包器对点目录的默认排除只认 `include` 里的显式项，一旦某条路径拿不到
 * 这份清单，`.molio` 就会被静默丢掉（2026-10 明史升版丢 .molio 的根因）。
 */
export function listPublishableTopDirs(vaultPath: string): string[] {
  const dirs: string[] = [];
  for (const entry of fs.readdirSync(vaultPath, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    if (entry.name.startsWith('.') && entry.name !== MOLIO_WORKSPACE_DIR) continue;
    dirs.push(entry.name);
  }
  return dirs.sort();
}

// ─── Vault root path validation ───

/**
 * 磁盘上这个 vault 根目录还活着吗？false 的情况：
 *   - 路径不存在（用户移动/改名/删除了文件夹）
 *   - 断链 symlink（existsSync 语义天然覆盖）
 *   - 路径存在但是普通文件——readdir 会失败，scanTree 会吞成空树，
 *     与「文件夹没了」同样按失效处理。
 * 注意：目录存在但不可读（EACCES）不算失效——那是权限问题，另有报错路径。
 */
export function vaultPathMissing(vaultPath: string): boolean {
  try {
    return !fs.statSync(vaultPath).isDirectory();
  } catch {
    return true;
  }
}

/** 树请求/写闸返回给前端的失效文案——点名路径，暗示「文件没丢，位置变了」。 */
export function vaultPathMissingMessage(vaultPath: string): string {
  return `知识库文件夹不在此路径，可能已被移动或删除：${vaultPath}`;
}

/** Why validateVaultPath rejected a candidate vault root. */
export interface VaultPathIssue {
  code: 'VAULT_PATH_DOT_DIR' | 'VAULT_PATH_NESTED' | 'VAULT_PATH_EXISTS';
  message: string;
}

/** Minimal vault snapshot validateVaultPath needs — satisfied by db Vault rows. */
export interface ExistingVaultRef {
  id: string;
  name: string;
  path: string;
}

/**
 * Validate a candidate vault ROOT path before registration. Returns the first
 * issue found, or null when the path is acceptable.
 *
 * Regression guard (2026-09 support incident): a user registered
 * `<vault>\.claude` as a standalone vault — Windows Explorer does NOT hide
 * dot-prefixed dirs — and the overlapping roots made stored references resolve
 * against the wrong root, surfacing as "无法打开文件" across four vaults.
 * Rejects:
 *   - any path segment starting with '.' — dot-dirs are tool-internal
 *     (.claude / .molio / .git / …), never knowledge roots;
 *   - exact duplicates and nesting in EITHER direction (candidate inside an
 *     existing vault, or an existing vault inside the candidate) — the same
 *     relative path must never mean two different disk locations.
 *
 * Pure function over paths: existing vaults are passed in, so tests need no
 * database. Comparison is case-insensitive where the filesystem is
 * (Windows), exact elsewhere.
 */
export function validateVaultPath(
  vaultPath: string,
  existingVaults: ExistingVaultRef[] = [],
  opts: { excludeVaultId?: string } = {},
): VaultPathIssue | null {
  const resolved = path.resolve(vaultPath);
  const ci = process.platform === 'win32';
  const norm = (p: string): string => (ci ? p.toLowerCase() : p);

  // Dot-segment check — split on both separators so Windows-style input
  // ('D:\AI\Molio\work\.claude') segments correctly on any platform.
  const segments = resolved.split(/[\\/]+/).filter(Boolean);
  const dotSegment = segments.find((s) => s.startsWith('.'));
  if (dotSegment) {
    return {
      code: 'VAULT_PATH_DOT_DIR',
      message:
        `不能把「${dotSegment}」设为知识库文件夹：以点开头的文件夹（如 .claude、.molio）` +
        '是软件或工具的内部目录，请选择存放资料的业务文件夹',
    };
  }

  const cand = norm(resolved);
  const candPrefix = cand.endsWith(path.sep) ? cand : cand + path.sep;
  for (const v of existingVaults) {
    if (opts.excludeVaultId && v.id === opts.excludeVaultId) continue;
    const existing = norm(path.resolve(v.path));
    if (cand === existing) {
      return {
        code: 'VAULT_PATH_EXISTS',
        message: `该目录已被知识库「${v.name}」使用，请选择其他文件夹`,
      };
    }
    const existingPrefix = existing.endsWith(path.sep) ? existing : existing + path.sep;
    if (cand.startsWith(existingPrefix) || existing.startsWith(candPrefix)) {
      return {
        code: 'VAULT_PATH_NESTED',
        message: `与知识库「${v.name}」的文件夹互相嵌套，请为知识库选择独立的文件夹`,
      };
    }
  }
  return null;
}

export function isTextFile(filePath: string): boolean {
  const ext = path.extname(filePath).toLowerCase();
  return TEXT_EXTS.includes(ext);
}

function getMimeType(filePath: string): string {
  const ext = path.extname(filePath).toLowerCase();
  return MIME_TYPES[ext] ?? 'application/octet-stream';
}

/** Result of an importFiles call — per-file outcomes. */
export interface ImportResult {
  imported: string[];
  renamed: Array<{ from: string; to: string }>;
  skipped: string[];
  errors: Array<{ file: string; reason: string }>;
  /** Conflict files when conflict: "ask" — present ONLY when conflicts were detected.
   *  Separated from `errors` so callers can distinguish "needs user decision"
   *  from "permanently invalid" without coupling to reason strings. */
  conflicts?: Array<{ file: string; reason: string }>;
}

/** ILLEGAL_CHARS: characters forbidden in filenames on Windows + macOS. */
const ILLEGAL_CHARS = /[\\/:*?"<>|]/;

/**
 * Write multiple files into a vault, handling validation, protected-dir
 * checks, and conflict resolution in a single pass.
 */
export function importFiles(
  vaultPath: string,
  files: Array<{ name: string; buffer: Buffer }>,
  targetDir: string,
  conflict: 'ask' | 'skip' | 'replace' | 'rename',
): ImportResult {
  const result: ImportResult = { imported: [], renamed: [], skipped: [], errors: [] };
  const conflicts: ImportResult['errors'] = [];

  // 1. Pre-validate all files (collect errors; don't write anything yet)
  const valid: Array<{ name: string; buffer: Buffer; relPath: string }> = [];
  for (const f of files) {
    const ext = path.extname(f.name).toLowerCase();
    if (!ALLOWED_EXTS.includes(ext)) {
      result.errors.push({ file: f.name, reason: 'unsupported_format' });
      continue;
    }
    if (ILLEGAL_CHARS.test(f.name)) {
      result.errors.push({ file: f.name, reason: 'illegal_chars' });
      continue;
    }
    const relPath = targetDir ? `${targetDir}/${f.name}` : f.name;
    // protected-dir check on the TARGET
    if (isInsideProtected(relPath)) {
      result.errors.push({ file: f.name, reason: 'protected_dir' });
      continue;
    }
    // Read-only boundary, resolved rather than string-matched — a case variant,
    // a vault-internal symlink alias or a link into an external root all land
    // outside the vault. Reported per-file (bulk API) rather than thrown, so
    // one rejected target never discards the rest of the batch.
    if (!isWriteWithinVault(path.resolve(path.join(vaultPath, relPath)), vaultPath)) {
      result.errors.push({ file: f.name, reason: 'external_readonly' });
      continue;
    }
    valid.push({ name: f.name, buffer: f.buffer, relPath });
  }

  // 2. For conflict: "ask", pre-check and return 409 if any conflicts exist.
  //    The caller (route) uses this to decide the HTTP status.
  if (conflict === 'ask') {
    for (const f of valid) {
      const absFile = path.resolve(path.join(vaultPath, f.relPath));
      if (fs.existsSync(absFile)) {
        conflicts.push({ file: f.name, reason: 'conflict' });
      }
    }
    if (conflicts.length > 0) {
      // Return early — the route will send 409 with the conflict list.
      // Preserve validation errors (unsupported_format, etc.) collected in step 1
      // alongside the conflict list so consumers can show a complete picture.
      result.conflicts = conflicts;
      return result;
    }
    // No conflicts — proceed with "rename" as safety net.
  }

  // 3. Write files
  for (const f of valid) {
    const absFile = path.resolve(path.join(vaultPath, f.relPath));
    assertWithinVault(vaultPath, absFile);

    let writePath = absFile;
    let finalName = f.name;

    if (fs.existsSync(absFile)) {
      if (conflict === 'skip') {
        result.skipped.push(f.relPath);
        continue;
      }
      if (conflict === 'replace') {
        // fall through to write (overwrites below)
      }
      if (conflict === 'rename' || conflict === 'ask') {
        let seq = 1;
        const dir = path.dirname(absFile);
        const ext = path.extname(f.name);
        const base = path.basename(f.name, ext);
        while (seq <= 1000) {
          const renamed = `${dir}${path.sep}${base} (${seq})${ext}`;
          if (!fs.existsSync(renamed)) {
            writePath = renamed;
            finalName = `${base} (${seq})${ext}`;
            break;
          }
          seq++;
        }
        if (seq > 1000) {
          result.errors.push({ file: f.name, reason: 'rename_exhausted' });
          continue;
        }
        result.renamed.push({
          from: f.name,
          to: finalName,
        });
      }
    }

    // Create parent directories and write
    fs.mkdirSync(path.dirname(writePath), { recursive: true });
    fs.writeFileSync(writePath, f.buffer);

    const importedRelPath = targetDir ? `${targetDir}/${finalName}` : finalName;
    result.imported.push(importedRelPath);
  }

  return result;
}

const MIME_TYPES: Record<string, string> = {
  // Text
  '.md': 'text/markdown',
  '.txt': 'text/plain',
  '.html': 'text/html',
  '.htm': 'text/html',
  '.json': 'application/json',
  '.yaml': 'text/yaml',
  '.yml': 'text/yaml',
  // Code / data text — mimeType is informational for the read API card; the
  // text-vs-binary gate is TEXT_EXTS (isTextFile), not this map.
  '.py': 'text/x-python',
  '.js': 'text/javascript',
  '.mjs': 'text/javascript',
  '.cjs': 'text/javascript',
  '.ts': 'text/typescript',
  '.tsx': 'text/typescript',
  '.jsx': 'text/javascript',
  '.css': 'text/css',
  '.csv': 'text/csv',
  '.tsv': 'text/tab-separated-values',
  '.xml': 'application/xml',
  '.toml': 'text/plain',
  '.ini': 'text/plain',
  '.sql': 'application/sql',
  '.xmind': 'application/vnd.xmind.workbook',
  '.log': 'text/plain',
  // Images
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.svg': 'image/svg+xml',
  '.webp': 'image/webp',
  '.bmp': 'image/bmp',
  '.ico': 'image/x-icon',
  // Binary documents
  '.pdf': 'application/pdf',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.doc': 'application/msword',
  '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  '.ppt': 'application/vnd.ms-powerpoint',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.xls': 'application/vnd.ms-excel',
};

/**
 * 全文搜索已改走 FTS5 索引（vault-search.ts 的 searchVaultFiles，检索 P0 层 1）。
 * 旧的 walk+includes 实现随 #329 下线；这里不再保留死代码。
 */
