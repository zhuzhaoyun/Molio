/**
 * Knowledge Base API routes — vault CRUD + file operations + wiki build.
 */

import { Hono } from 'hono';
import { stream } from 'hono/streaming';
import { createReadStream, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmdirSync, statSync, writeFileSync } from 'node:fs';
import { Readable } from 'node:stream';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import type Database from 'better-sqlite3';
import type { CreateVaultRequest, ExternalRoot, ExternalRootsResponse, RelocateVaultRequest, TreeNode } from '@molio/contracts';
import { MAX_IMPORT_FILE_SIZE, MAX_IMPORT_BATCH_SIZE } from '@molio/contracts';
import {
  listVaults,
  getVault,
  createVault,
  deleteVault,
  listKbHistory,
  addKbHistory,
  getActiveVaultId,
  setActiveVaultId,
  updateVaultPath,
  listExternalRoots,
  addExternalRoot,
  removeExternalRoot,
  rowToExternalRoot,
} from '../core/db.js';
import {
  withinBoundary,
  resolveVirtualToReal,
  validateExternalRoot,
  createDirectoryLink,
  removeDirectoryLink,
  externalMountDir,
  type ExternalRootRef,
} from '../core/external-roots.js';
import {
  scanTree,
  countFiles,
  readFile,
  resolveFilePath,
  resolveCanonicalPath,
  writeFile,
  FileConflictError,
  MindMapProtectedError,
  deleteFile,
  DeleteTargetError,
  createDirectory,
  deleteDirectory,
  validateVaultPath,
  renamePath,
  ensureVaultDir,
  importFiles,
  isInsideProtected,
  vaultPathMissing,
  vaultPathMissingMessage,
  listPublishableTopDirs,
  assertWriteWithinVault,
  type ImportResult,
} from '../core/knowledge.js';
import { searchVaultFiles, indexVaultFile, removeVaultFile, removeVaultDir, ensureVaultIndexed, hasInflightBuild, type VecSide } from '../core/vault-search.js';
import { detectEncoding, decodeAll, ENCODING_SAMPLE_BYTES } from '../core/encoding.js';
import { parseMarkdownOutline, buildXmindBuffer } from '../core/mindmap/index.js';
import { buildTreeInWorker } from '../core/vault-worker.js';
import { TreeCache } from '../core/tree-cache.js';
import { VAULT_TREE_CHANGED_EVENT, type VaultWatcher } from '../core/vault-watcher.js';
import { reconcileVault } from '../core/skills/vault-config.js';
import { FileTooLargeError } from '../core/encoding.js';
import { createSampleVault, SampleVaultPathError } from '../core/sample-vault.js';
import { ThrottledWarn } from '../core/throttled-warn.js';

/**
 * 树扫描失败是**静默**的（前端 refreshTree 的 catch 吞掉），日志是唯一线索。
 * 按 vault 限频——扫描失败通常成串出现（同一个坏路径被反复重试）。
 */
const treeErrorWarn = new ThrottledWarn();

/** Characters a mount label may not contain (Windows-illegal + path separators). */
const ILLEGAL_LABEL = /[\\/:*?"<>|]/;

/**
 * 知识库文件夹已不在磁盘上（被移动/删除）。读路径统一走这里给结构化错误——
 * 让 UI 引导「重新定位」，而不是吞成静默空树（2026-12 排查：scanTree 的
 * readdir catch 会把 ENOENT 呈现为「空库」，写路径更会在旧路径 mkdir 重建）。
 * tree 请求 404；写请求 409（库记录在、磁盘实体不在的状态冲突）。
 */
const vaultMissingError = (vaultPath: string) => ({
  error: { code: 'VAULT_PATH_MISSING', message: vaultPathMissingMessage(vaultPath) },
});

export function knowledgeRoutes(
  db: Database.Database,
  vaultWatcher: VaultWatcher,
  /**
   * @param treeCache 文件树缓存。默认自建一个（每个 app 实例一份）——server.ts 会
   *   把 VaultWatcher 的 tree-changed 接到同一个实例上做失效；测试可注入受控实例。
   * @param isTreeCacheable 该 vault 现在能不能吃树缓存（默认总是可以）。server.ts 传
   *   VaultWatcher.isReady——watcher 未就绪时没有失效信号，必须每次重扫。
   */
  treeCache: TreeCache = new TreeCache(),
  isTreeCacheable: (vaultId: string) => boolean = () => true,
  /**
   * H3 预热钩子：vault 被触碰（树请求 = UI 打开知识库的第一步）时同步回调一次。
   * 调用方（server.ts）决定 fire-and-forget 语义（接 makeGraphWarmer 提前建图 +
   * worker 布局预跑）。可选参数，不传 = 行为与之前完全一致（既有测试零改动）。
   */
  onVaultTouched?: (vault: { id: string; path: string }) => void,
  /**
   * 向量面工厂（检索三期切片②）：返回 undefined = 该库纯字面（legacy 形状，
   * 响应无 source 字段）。组合根（server.ts）用 createVecSide 构造，并以
   * MOLIO_VEC_DISABLED=1 整体关闸；本路由只做注入，不含任何策略。
   */
  vecFactory?: (vaultId: string, vaultPath: string) => VecSide | undefined,
): Hono {
  const app = new Hono();

  // Electron commits outside this process. Both sides use exclusive mkdir
  // from the final validation through replacement, never while awaiting the
  // user. A fresh session prevents a crashed instance blocking future saves.
  const writeSession = randomUUID();
  const lock = path.join(tmpdir(), 'molio-write-' + writeSession);
  function saveFile(root: string, relPath: string, content: string, revision: unknown) {
    try {
      mkdirSync(lock, { mode: 0o700 });
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'EEXIST') throw new FileConflictError();
      throw err;
    }
    try {
      return writeFile(root, relPath, content, revision);
    } finally {
      rmdirSync(lock);
    }
  }

  const uncachedTreeInflight = new Map<string, Promise<TreeNode[]>>();
  const buildUncachedTreeDedup = (vaultId: string, vaultPath: string): Promise<TreeNode[]> => {
    const existing = uncachedTreeInflight.get(vaultId);
    if (existing) return existing;
    const job = buildTreeInWorker(vaultPath, externalRefs(db, vaultId)).finally(() => {
      if (uncachedTreeInflight.get(vaultId) === job) {
        uncachedTreeInflight.delete(vaultId);
      }
    });
    uncachedTreeInflight.set(vaultId, job);
    return job;
  };

  // ─── Vaults ───

  // GET /api/knowledge/vaults — list all vaults
  app.get('/vaults', (c) => {
    const rows = listVaults(db);
    c.header('Vary', 'Prefer');
    if (c.req.header('Prefer') === 'return=minimal') {
      return c.json({
        writeSession,
        vaults: rows.map(({ fileCount: _count, ...metadata }) => ({
          ...metadata,
          pathMissing: vaultPathMissing(metadata.path),
        })),
      });
    }
    const vaults = rows.map((v) => ({
      ...v,
      fileCount: countFilesSafe(v.path),
      pathMissing: vaultPathMissing(v.path),
    }));
    return c.json({ vaults });
  });

  // POST /api/knowledge/vaults — create a vault
  app.post('/vaults', async (c) => {
    const body = await c.req.json<CreateVaultRequest>();
    if (!body.name || !body.path) {
      return c.json({ error: { code: 'BAD_REQUEST', message: 'name and path are required' } }, 400);
    }

    // Reject dot-dir roots and vault nesting/overlap before touching disk —
    // 2026-09 support incident: a user registered `<vault>\.claude` as a
    // standalone vault and every reference then resolved against the wrong root.
    const pathIssue = validateVaultPath(body.path, listVaults(db));
    if (pathIssue) {
      return c.json({ error: { code: pathIssue.code, message: pathIssue.message } }, 400);
    }

    try {
      ensureVaultDir(body.path);
      const vault = createVault(db, body.name, body.path, body.description);
      // Fan the effective skills into the new vault — bundled (whole-dir) +
      // library/core (molio-- single file) + CLAUDE.md rules. Best-effort:
      // reconcileVault swallows EACCES so provisioning is never aborted.
      reconcileVault(db, vault);
      addKbHistory(db, vault.id, 'edit', `Vault "${vault.name}" created`);
      void vaultWatcher.watch(vault.id, vault.path);
      return c.json({ ...vault, fileCount: 0 }, 201);
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Failed to create vault';
      return c.json({ error: { code: 'INTERNAL', message } }, 500);
    }
  });

  // POST /api/knowledge/sample-vault — provision the built-in sample vault.
  // Idempotent by design: the activation CTA can be clicked twice (or from two
  // windows) and must never create duplicate registrations or overwrite edits.
  app.post('/sample-vault', (c) => {
    try {
      const result = createSampleVault(db, vaultWatcher);
      return c.json(result, result.created ? 201 : 200);
    } catch (err) {
      if (err instanceof SampleVaultPathError) {
        return c.json({ error: { code: err.code, message: err.message } }, 400);
      }
      const message = err instanceof Error ? err.message : 'Failed to create sample vault';
      return c.json({ error: { code: 'INTERNAL', message } }, 500);
    }
  });

  // DELETE /api/knowledge/vaults/:id — delete vault metadata (not files)
  app.delete('/vaults/:id', (c) => {
    const vault = getVault(db, c.req.param('id'));
    if (!vault) {
      return c.json({ error: { code: 'NOT_FOUND', message: 'Vault not found' } }, 404);
    }
    deleteVault(db, c.req.param('id'));
    void vaultWatcher.unwatch(c.req.param('id'));
    return c.body(null, 204);
  });

  // PATCH /api/knowledge/vaults/:id { path } — relocate the vault to a new folder.
  // 文件夹被用户移动/改名后的正规出口：只改注册路径，vault id 不变——会话关联、
  // 入库状态（相对路径）、外部素材根注册全部保留（删库重开会全丢，见 2026-12 排查）。
  app.patch('/vaults/:id', async (c) => {
    const vault = getVault(db, c.req.param('id'));
    if (!vault) {
      return c.json({ error: { code: 'NOT_FOUND', message: 'Vault not found' } }, 404);
    }
    const body = await c.req.json<RelocateVaultRequest>().catch(() => null);
    const nextPath = typeof body?.path === 'string' ? body.path.trim() : '';
    if (!nextPath) {
      return c.json({ error: { code: 'BAD_REQUEST', message: 'path is required' } }, 400);
    }
    // 目标必须已经搬好（存在且是目录）——不代用户创建位置
    try {
      if (!statSync(nextPath).isDirectory()) {
        return c.json({ error: { code: 'VAULT_PATH_NOT_FOUND', message: `目标不是文件夹：${nextPath}` } }, 400);
      }
    } catch {
      return c.json({ error: { code: 'VAULT_PATH_NOT_FOUND', message: `目标文件夹不存在：${nextPath}` } }, 400);
    }
    const pathIssue = validateVaultPath(nextPath, listVaults(db), { excludeVaultId: vault.id });
    if (pathIssue) {
      return c.json({ error: { code: pathIssue.code, message: pathIssue.message } }, 400);
    }
    updateVaultPath(db, vault.id, nextPath);
    // 缓存跟上：树缓存就地失效；watcher 重挂（内部先 unwatch 旧路径）——就绪前
    // isReady=false ⇒ 树/图谱缓存按既有门控自然不吃旧路径的值。
    treeCache.invalidate(vault.id);
    void vaultWatcher.watch(vault.id, nextPath).catch(() => {});
    const updated = getVault(db, vault.id)!;
    // 技能副本当场重铺：新目录可能没有 .claude（同步工具做副本时常跳过点目录），
    // 不能等下一次 daemon 重启才补。reconcileVault 自身 best-effort（失败只 warn，
    // 且此刻新路径必然存在，不会触发「复活旧路径」的短路——短路只挡失效路径）。
    reconcileVault(db, updated);
    addKbHistory(db, vault.id, 'edit', `知识库路径迁移至 ${nextPath}`);
    return c.json({ ...updated, pathMissing: false, fileCount: countFilesSafe(updated.path) });
  });

  // ─── Active vault ───

  // GET /api/knowledge/active-vault — the user's currently-selected vault.
  // Used by external clients (e.g. the Molio-forked Web Clipper) to know which
  // vault a new clip should land in, mirroring "save to the open vault".
  app.get('/active-vault', (c) => {
    const id = getActiveVaultId(db);
    if (!id) {
      return c.json({ vaultId: null, vault: null });
    }
    const vault = getVault(db, id);
    if (!vault) {
      // Stale pointer — vault was deleted out of band. Clear it.
      setActiveVaultId(db, null);
      return c.json({ vaultId: null, vault: null });
    }
    c.header('Vary', 'Prefer');
    if (c.req.header('Prefer') === 'return=minimal') {
      const { fileCount: _count, ...metadata } = vault;
      return c.json({ vaultId: id, vault: { ...metadata, pathMissing: vaultPathMissing(vault.path) } });
    }
    return c.json({
      vaultId: id,
      vault: {
        ...vault,
        fileCount: countFilesSafe(vault.path),
        pathMissing: vaultPathMissing(vault.path),
      },
    });
  });

  // POST /api/knowledge/active-vault { id } — set the active vault.
  // Called by the web/desktop UI whenever the user switches vault, so external
  // clients reading GET /active-vault follow along.
  app.post('/active-vault', async (c) => {
    const body = await c.req.json<{ id: string | null }>();
    if (body.id === null || body.id === undefined) {
      setActiveVaultId(db, null);
      return c.json({ ok: true, vaultId: null });
    }
    const vault = getVault(db, body.id);
    if (!vault) {
      return c.json({ error: { code: 'NOT_FOUND', message: 'Vault not found' } }, 404);
    }
    setActiveVaultId(db, body.id);
    return c.json({ ok: true, vaultId: body.id });
  });

  // ─── File tree ───

  // GET /api/knowledge/vaults/:id/tree — scan vault directory tree
  app.get('/vaults/:id/tree', async (c) => {
    const vault = getVault(db, c.req.param('id'));
    if (!vault) {
      return c.json({ error: { code: 'NOT_FOUND', message: 'Vault not found' } }, 404);
    }

    // 根目录已不在磁盘（被移动/删除）：结构化 404 让 UI 引导重新定位。
    // 不触发 onVaultTouched——失效路径上没有图可预热。
    if (vaultPathMissing(vault.path)) {
      return c.json(vaultMissingError(vault.path), 404);
    }

    try {
      // 树缓存与图谱缓存（#337）同一套规矩：watcher 未就绪 → 没有失效信号 →
      // 每次重扫（= 无缓存时的行为），绝不让「没有信号」冒充「内容没变」。
      const tree = isTreeCacheable(vault.id)
        ? await treeCache.getOrBuild(vault.id, () => buildTreeInWorker(vault.path, externalRefs(db, vault.id)))
        : await buildUncachedTreeDedup(vault.id, vault.path);
      onVaultTouched?.(vault);
      return c.json({ tree });
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Failed to scan vault';
      treeErrorWarn.warn(
        `tree:${vault.id}`,
        `[knowledge] GET /vaults/${vault.id}/tree failed (${vault.path}): ${message}`,
      );
      return c.json({ error: { code: 'INTERNAL', message } }, 500);
    }
  });

  // GET /api/knowledge/vaults/:id/top-dirs — 一级目录列表（发布页目录选择用）
  // 排除隐藏目录（. 开头），但 .molio 显式放行（默认选中发布）。
  app.get('/vaults/:id/top-dirs', (c) => {
    const vault = getVault(db, c.req.param('id'));
    if (!vault) {
      return c.json({ error: { code: 'NOT_FOUND', message: 'Vault not found' } }, 404);
    }
    try {
      return c.json({ dirs: listPublishableTopDirs(vault.path) });
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Failed to scan vault';
      return c.json({ error: { code: 'INTERNAL', message } }, 500);
    }
  });

  // ─── File content ───

  // GET /api/knowledge/vaults/:id/files/* — read a file
  app.get('/vaults/:id/files/*', (c) => {
    const vault = getVault(db, c.req.param('id'));
    if (!vault) {
      return c.json({ error: { code: 'NOT_FOUND', message: 'Vault not found' } }, 404);
    }

    // Extract relative path from the wildcard segment
    const fullPath = c.req.path;
    const prefix = `/api/knowledge/vaults/${vault.id}/files/`;
    const relPath = decodeURIComponent(fullPath.slice(prefix.length));

    if (!relPath) {
      return c.json({ error: { code: 'BAD_REQUEST', message: 'File path is required' } }, 400);
    }

    try {
      const force = c.req.query('force') === '1';
      const file = readFile(vault.path, relPath, { force, externalRoots: externalRefs(db, vault.id) });
      return c.json(file);
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Failed to read file';
      if (err instanceof FileTooLargeError) {
        return c.json({ error: { code: 'FILE_TOO_LARGE', message } }, 413);
      }
      const code = (err as NodeJS.ErrnoException).code;
      if (code === 'ENOENT') {
        return c.json({ error: { code: 'NOT_FOUND', message } }, 404);
      }
      return c.json({ error: { code: 'INTERNAL', message } }, 500);
    }
  });

  // GET /api/knowledge/vaults/:id/resolve/* — resolve a (possibly extension-less
  // or wiki-prefix-less) path to its canonical vault-relative path. Used by the
  // frontend when opening files from assistant links / molio:// / graph, so the
  // tab title and tree highlight match the real on-disk file.
  app.get('/vaults/:id/resolve/*', (c) => {
    const vault = getVault(db, c.req.param('id'));
    if (!vault) {
      return c.json({ error: { code: 'NOT_FOUND', message: 'Vault not found' } }, 404);
    }

    const fullPath = c.req.path;
    const prefix = `/api/knowledge/vaults/${vault.id}/resolve/`;
    const relPath = decodeURIComponent(fullPath.slice(prefix.length));

    if (!relPath) {
      return c.json({ error: { code: 'BAD_REQUEST', message: 'File path is required' } }, 400);
    }

    // Must consult the registry: opening a mounted file from a chat link /
    // molio:// / graph goes through this endpoint.
    const canonical = resolveCanonicalPath(vault.path, relPath, externalRefs(db, vault.id));
    if (canonical === null) {
      return c.json({ error: { code: 'NOT_FOUND', message: 'File not found' } }, 404);
    }
    return c.json({ path: canonical });
  });

  // POST /api/knowledge/vaults/:id/files/* — write/create a file
  app.post('/vaults/:id/files/*', async (c) => {
    const vault = getVault(db, c.req.param('id'));
    if (!vault) {
      return c.json({ error: { code: 'NOT_FOUND', message: 'Vault not found' } }, 404);
    }
    if (vaultPathMissing(vault.path)) {
      return c.json(vaultMissingError(vault.path), 409);
    }

    const fullPath = c.req.path;
    const prefix = `/api/knowledge/vaults/${vault.id}/files/`;
    const relPath = decodeURIComponent(fullPath.slice(prefix.length));

    if (!relPath) {
      return c.json({ error: { code: 'BAD_REQUEST', message: 'File path is required' } }, 400);
    }

    try {
      const body = await c.req.json<{ content: string; expectedRevision?: unknown }>();
      // Request bodies are asynchronous. Recheck the vault after receiving the
      // body so relocation cannot direct a stale save into the previous root.
      if (getVault(db, vault.id)?.path !== vault.path) throw new FileConflictError();
      const revision = saveFile(vault.path, relPath, body.content, body.expectedRevision);
      // 检索 P0 层1：经 Molio API 的写入即时更新索引（不等 watcher/sweep）
      indexVaultFile(db, vault.id, vault.path, relPath);
      // 树缓存就地失效（同上：不等 chokidar 的 ~1s 轮询，否则刚建的文件刷新树看不到）
      treeCache.invalidate(vault.id);
      addKbHistory(db, vault.id, 'edit', `File "${relPath}" saved`);
      return c.json({ ok: true, revision });
    } catch (err) {
      if (err instanceof FileConflictError) {
        return c.json({ error: { code: 'FILE_CONFLICT', message: err.message } }, 409);
      }
      // 思维导图源文件只读（XMind 资产）：文本写入路径一律 400，防覆盖原文件
      if (err instanceof MindMapProtectedError) {
        return c.json({ error: { code: 'MINDMAP_READONLY', message: err.message } }, 400);
      }
      const message = err instanceof Error ? err.message : 'Failed to write file';
      return c.json({ error: { code: 'INTERNAL', message } }, 500);
    }
  });

  // DELETE /api/knowledge/vaults/:id/files/* — delete a file
  app.delete('/vaults/:id/files/*', async (c) => {
    const vault = getVault(db, c.req.param('id'));
    if (!vault) {
      return c.json({ error: { code: 'NOT_FOUND', message: 'Vault not found' } }, 404);
    }
    if (vaultPathMissing(vault.path)) {
      return c.json(vaultMissingError(vault.path), 409);
    }

    const fullPath = c.req.path;
    const prefix = `/api/knowledge/vaults/${vault.id}/files/`;
    const relPath = decodeURIComponent(fullPath.slice(prefix.length));

    if (!relPath) {
      return c.json({ error: { code: 'BAD_REQUEST', message: 'File path is required' } }, 400);
    }

    try {
      await deleteFile(vault.path, relPath);
      removeVaultFile(db, vault.id, relPath);
      treeCache.invalidate(vault.id);
      addKbHistory(db, vault.id, 'edit', `File "${relPath}" deleted`);
      return c.body(null, 204);
    } catch (err) {
      if (err instanceof DeleteTargetError) {
        return c.json({ error: { code: 'DELETE_TARGET_CHANGED', message: '删除目标已改变或无效，请刷新后重新确认。' } }, 409);
      }
      const message = err instanceof Error ? err.message : 'Failed to delete file';
      return c.json({ error: { code: 'INTERNAL', message } }, 500);
    }
  });

  // PUT /api/knowledge/vaults/:id/files/* — rename a file
  app.put('/vaults/:id/files/*', async (c) => {
    const vault = getVault(db, c.req.param('id'));
    if (!vault) {
      return c.json({ error: { code: 'NOT_FOUND', message: 'Vault not found' } }, 404);
    }
    if (vaultPathMissing(vault.path)) {
      return c.json(vaultMissingError(vault.path), 409);
    }

    const fullPath = c.req.path;
    const prefix = `/api/knowledge/vaults/${vault.id}/files/`;
    const relPath = decodeURIComponent(fullPath.slice(prefix.length));

    if (!relPath) {
      return c.json({ error: { code: 'BAD_REQUEST', message: 'File path is required' } }, 400);
    }

    try {
      const body = await c.req.json<{ newPath: string }>();
      if (!body.newPath) {
        return c.json({ error: { code: 'BAD_REQUEST', message: 'newPath is required' } }, 400);
      }
      // Explicit protected-dir check for clearer error messaging
      if (isInsideProtected(relPath)) {
        return c.json({ error: { code: 'BAD_REQUEST', message: `Cannot move files out of protected directory: ${relPath}` } }, 400);
      }
      if (isInsideProtected(body.newPath)) {
        return c.json({ error: { code: 'BAD_REQUEST', message: `Cannot move files into protected directory: ${body.newPath}` } }, 400);
      }
      // renamePath 同时服务文件与目录——先判源类型再改名（改名后源路径即消失）。
      const oldAbs = path.resolve(path.join(vault.path, relPath));
      const wasDir = existsSync(oldAbs) && statSync(oldAbs).isDirectory();
      renamePath(vault.path, relPath, body.newPath);
      treeCache.invalidate(vault.id);
      if (wasDir) {
        // 目录改名/移动：清旧子树索引 + 重建（新子树路径全变，需重新索引）。
        // 构建走单行道（ensureVaultIndexed）而不是裸 reindexVault：同一 vault 同时
        // 只允许一次 walk。直接并发 walk 的话，先启动的那个构建收尾时会把它没走到的
        // 路径当「已删除」清掉——包括这次刚索引的新路径（静默漏结果）。
        // 先等在跑的收工（它可能经过了改名前的位置，未必看得到新树），再由这次
        // ——起点在改名之后——重建。
        removeVaultDir(db, vault.id, relPath);
        await hasInflightBuild(db, vault.id);
        await ensureVaultIndexed(db, vault.id, vault.path);
      } else {
        // 先清旧路径再索引新路径——否则旧路径残留幽灵命中
        removeVaultFile(db, vault.id, relPath);
        indexVaultFile(db, vault.id, vault.path, body.newPath);
      }
      addKbHistory(db, vault.id, 'edit', `Renamed "${relPath}" → "${body.newPath}"`);
      return c.json({ ok: true });
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Failed to rename file';
      return c.json({ error: { code: 'INTERNAL', message } }, 500);
    }
  });

  // ─── Raw file serving (for images, PDFs, etc.) ───

  // GET /api/knowledge/vaults/:id/raw/* — serve raw file with proper Content-Type
  app.get('/vaults/:id/raw/*', (c) => {
    const vault = getVault(db, c.req.param('id'));
    if (!vault) {
      return c.json({ error: { code: 'NOT_FOUND', message: 'Vault not found' } }, 404);
    }

    const fullPath = c.req.path;
    const prefix = `/api/knowledge/vaults/${vault.id}/raw/`;
    const relPath = decodeURIComponent(fullPath.slice(prefix.length));

    if (!relPath) {
      return c.json({ error: { code: 'BAD_REQUEST', message: 'File path is required' } }, 400);
    }

    try {
      // Mounted binaries (image / PDF / video) live physically outside the
      // vault: map the virtual `external/<label>/...` path to its real target
      // first. Vault paths go through the canonical resolver so bare
      // ![[image.png]] embeds can find nested attachments (same resolution as
      // text files).
      const roots = externalRefs(db, vault.id);
      const virtual = resolveVirtualToReal(vault.path, roots, relPath);
      const canonical = virtual ? null : resolveCanonicalPath(vault.path, relPath, roots);
      // canonical is vault-relative; virtual is already an absolute real target.
      let absPath: string | null = virtual
        ?? (canonical ? resolveFilePath(vault.path, canonical) : null);
      if (!absPath) {
        // The canonical resolver folds "not found" and "refused at the
        // readable boundary" into the same null. Recover the stream's explicit
        // 403 for escapes: a file that exists lexically but whose realpath
        // leaves the boundary is FORBIDDEN, not a bare 404.
        try {
          const lexical = resolveFilePath(vault.path, relPath);
          if (existsSync(lexical)) absPath = lexical;
        } catch {
          // lexical escape (`../…`) — fall through to the 404
        }
      }
      if (!absPath) {
        return c.json({ error: { code: 'NOT_FOUND', message: `File not found: ${relPath}` } }, 404);
      }
      // Same readable boundary as readFile: the realpath (following the mount
      // link, and any symlink nested inside the vault) must land inside the
      // vault or a registered root. Without this the stream served whatever a
      // link pointed at — resolveFilePath only checks the lexical path.
      //
      // The boundary is proven on the realpath, so the stream must open THAT
      // path: opening the lexical `absPath` re-walks the symlink and a swap
      // between the two calls would stream an unvalidated file (TOCTOU).
      const real = realpathSync(absPath);
      if (!withinBoundary(real, vault.path, roots)) {
        return c.json({ error: { code: 'FORBIDDEN', message: 'Path traversal not allowed' } }, 403);
      }

      const ext = path.extname(absPath).toLowerCase();
      const mime = RAW_MIME[ext] ?? 'application/octet-stream';
      const stat = statSync(real);
      const fileSize = stat.size;

      // HTTP Range support — required for <video>/<audio> seek and efficient
      // partial loads. Browsers always send `Range: bytes=0-` for media; PDF
      // viewers and image lazy-loads also benefit. No Range header → serve the
      // whole file as before (backward compatible).
      const rangeHeader = c.req.header('range');
      const rangeMatch = rangeHeader?.match(/bytes=(\d+)-(\d*)/);
      if (rangeMatch) {
        const start = parseInt(rangeMatch[1]!, 10);
        const end = rangeMatch[2] ? parseInt(rangeMatch[2], 10) : fileSize - 1;
        const chunkSize = end - start + 1;
        const partial = createReadStream(real, { start, end });
        return new Response(Readable.toWeb(partial), {
          status: 206,
          headers: {
            'Content-Type': mime,
            'Content-Range': `bytes ${start}-${end}/${fileSize}`,
            'Content-Length': String(chunkSize),
            'Accept-Ranges': 'bytes',
          },
        });
      }

      const fullStream = createReadStream(real);
      return new Response(Readable.toWeb(fullStream), {
        headers: {
          'Content-Type': mime,
          'Content-Length': String(fileSize),
          'Accept-Ranges': 'bytes',
        },
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Failed to read file';
      return c.json({ error: { code: 'INTERNAL', message } }, 500);
    }
  });

  // GET /api/knowledge/vaults/:id/export-xmind?path=<rel> — mind map OUTPUT
  // (phase 3): fold a Markdown document's outline into a standard `.xmind`
  // and stream it as a download. Markdown sources only (re-exporting an
  // existing `.xmind` is pointless); nothing is written into the vault, so
  // the mind-map immutability constraint is untouched.
  app.get('/vaults/:id/export-xmind', (c) => {
    const vault = getVault(db, c.req.param('id'));
    if (!vault) {
      return c.json({ error: { code: 'NOT_FOUND', message: 'Vault not found' } }, 404);
    }

    const relPath = c.req.query('path');
    if (!relPath) {
      return c.json({ error: { code: 'BAD_REQUEST', message: 'path query parameter is required' } }, 400);
    }
    if (path.extname(relPath).toLowerCase() !== '.md') {
      return c.json({ error: { code: 'EXPORT_NOT_MARKDOWN', message: 'Only Markdown files can be exported as .xmind' } }, 400);
    }

    let absPath: string;
    try {
      absPath = resolveFilePath(vault.path, relPath);
    } catch {
      return c.json({ error: { code: 'NOT_FOUND', message: `File not found: ${relPath}` } }, 404);
    }
    if (!existsSync(absPath)) {
      return c.json({ error: { code: 'NOT_FOUND', message: `File not found: ${relPath}` } }, 404);
    }

    try {
      // Same readable boundary as the raw route: prove it on the realpath,
      // then read THAT path (no TOCTOU window between check and open).
      const real = realpathSync(absPath);
      if (!withinBoundary(real, vault.path, externalRefs(db, vault.id))) {
        return c.json({ error: { code: 'FORBIDDEN', message: 'Path traversal not allowed' } }, 403);
      }

      const MAX_EXPORT_SOURCE_BYTES = 10 * 1024 * 1024;
      if (statSync(real).size > MAX_EXPORT_SOURCE_BYTES) {
        return c.json({ error: { code: 'EXPORT_TOO_LARGE', message: 'Source file exceeds the 10MB export limit' } }, 413);
      }

      // Same decode path as readFile: detect from a 64KB sample (GBK family,
      // BOM, …) so what the reading view shows is what gets exported.
      const raw = readFileSync(real);
      const sample = raw.subarray(0, Math.min(raw.length, ENCODING_SAMPLE_BYTES));
      const md = decodeAll(raw, detectEncoding(sample));
      const fallbackTitle = path.basename(relPath, path.extname(relPath));
      const buffer = buildXmindBuffer(parseMarkdownOutline(md, { fallbackTitle }));

      // RFC 5987: ASCII fallback for legacy clients + filename* so CJK and
      // spaces survive (a plain filename="测试 文档.xmind" garbles on download).
      const outName = `${fallbackTitle || 'export'}.xmind`;
      const asciiFallback = outName.replace(/[^\x20-\x7e]/g, '').replace(/"/g, '') || 'export.xmind';
      return new Response(Buffer.from(buffer), {
        headers: {
          'Content-Type': 'application/vnd.xmind.workbook',
          'Content-Disposition':
          `attachment; filename="${asciiFallback}"; filename*=UTF-8''${encodeURIComponent(outName)}`,
        },
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Failed to export file';
      return c.json({ error: { code: 'INTERNAL', message } }, 500);
    }
  });

  // ─── External source roots (read-only mounts) ───

  // GET /api/knowledge/vaults/:id/external-roots — list mounts + liveness.
  // `valid:false` covers both a target that vanished (folder deleted / drive
  // unplugged) and a row whose link was removed out from under it. The registry
  // row is kept either way so the UI can offer an unmount instead of silently
  // dropping the user's configuration.
  app.get('/vaults/:id/external-roots', (c) => {
    const vault = getVault(db, c.req.param('id'));
    if (!vault) return c.json({ error: { code: 'NOT_FOUND', message: 'Vault not found' } }, 404);
    const roots: ExternalRootsResponse['roots'] = listExternalRoots(db, vault.id).map((r) => ({
      ...rowToExternalRoot(r),
      valid:
        existsSync(r.target) &&
        mountLinkState(path.join(externalMountDir(vault.path), r.label)) === 'link',
    }));
    return c.json({ roots });
  });

  // POST /api/knowledge/vaults/:id/external-roots { target, label? } — mount.
  // The only route in the feature that mutates the filesystem.
  app.post('/vaults/:id/external-roots', async (c) => {
    const vault = getVault(db, c.req.param('id'));
    if (!vault) return c.json({ error: { code: 'NOT_FOUND', message: 'Vault not found' } }, 404);
    if (vaultPathMissing(vault.path)) {
      return c.json(vaultMissingError(vault.path), 409);
    }
    // A literal `null` body parses to null, so the fallback needs its own `??`.
    const body = (await c.req.json().catch(() => ({}))) ?? {};
    const target = String(body.target ?? '').trim();
    if (!target) return c.json({ error: { code: 'BAD_REQUEST', message: 'target is required' } }, 400);

    const existing = listExternalRoots(db, vault.id);
    try {
      // Existence, and disjointness from both the vault and every registered
      // root — two paths to the same file would break the read-only contract.
      validateExternalRoot(vault.path, target, existing.map((r) => ({ label: r.label, target: r.target })));
    } catch (err) {
      return c.json({ error: { code: 'BAD_REQUEST', message: (err as Error).message } }, 400);
    }

    const label = String(body.label ?? path.basename(target)).trim();
    if (!label || ILLEGAL_LABEL.test(label) || label === '.' || label === '..') {
      return c.json({ error: { code: 'BAD_REQUEST', message: 'Invalid label' } }, 400);
    }

    // The container dir may already hold an in-vault file/dir with this name
    // (writes directly under external/ are allowed — the mount is the link
    // BELOW it), or a leftover link from an earlier mount. Refuse rather than
    // clobber. `mountLinkState` (lstat) and not `existsSync`: the latter is
    // blind to a DANGLING link, which would then make the create below die with
    // EEXIST and render the label permanently unmountable.
    const linkPath = path.join(externalMountDir(vault.path), label);
    if (mountLinkState(linkPath) !== 'absent') {
      return c.json({ error: { code: 'CONFLICT', message: `Mount already exists: ${label}` } }, 409);
    }
    if (existing.some((r) => r.label === label)) {
      return c.json({ error: { code: 'CONFLICT', message: `Label already in use: ${label}` } }, 409);
    }

    mkdirSync(externalMountDir(vault.path), { recursive: true });
    try {
      createDirectoryLink(target, linkPath);
    } catch (err) {
      // EEXIST here means something took the name between the check above and
      // this call — a race, still a conflict, not a server fault.
      if ((err as NodeJS.ErrnoException).code === 'EEXIST') {
        return c.json({ error: { code: 'CONFLICT', message: `Mount already exists: ${label}` } }, 409);
      }
      return c.json({ error: { code: 'INTERNAL', message: (err as Error).message } }, 500);
    }
    try {
      const row = addExternalRoot(db, vault.id, label, realpathSync(target));
      // A newly mounted root adds watch coverage for its target.
      vaultWatcher.watch(vault.id, vault.path).catch(() => {});
      // The link-add event never reaches the (re-armed) watcher — announce the
      // mutation so FTS indexes the mount and other windows refresh their tree.
      vaultWatcher.notifyExternalMutation(vault.id);
      // `valid` is true by construction here (the link was just created), and
      // the rest of the shape matches the GET list item for item.
      const root: ExternalRoot = { ...rowToExternalRoot(row), valid: true };
      return c.json({ root }, 201);
    } catch (err) {
      // Roll back the link so a DB failure cannot leave an unregistered mount.
      // If the rollback itself fails the invariant is genuinely broken, so that
      // case is reported distinctly instead of masquerading as a conflict.
      try {
        removeDirectoryLink(linkPath);
      } catch (rollbackErr) {
        console.error('[knowledge] external-root rollback failed:', rollbackErr);
        return c.json(
          {
            error: {
              code: 'INTERNAL',
              message: `Mount not registered and cleanup failed — a stale link remains at ${linkPath}`,
            },
          },
          500,
        );
      }
      // The duplicate-label conflict is already handled by the pre-check above,
      // so anything thrown by the insert is an internal fault (DB/disk), not
      // something the caller can fix by changing the request.
      console.error('[knowledge] external-root registration failed:', err);
      return c.json({ error: { code: 'INTERNAL', message: (err as Error).message } }, 500);
    }
  });

  // DELETE /api/knowledge/vaults/:id/external-roots/:rootId — unmount.
  // Unlinks ONLY when the path really is the mount link. `external/` is
  // in-vault-writable by design, so a plain file/dir that has since taken the
  // name must be left untouched. The registry row is dropped either way.
  app.delete('/vaults/:id/external-roots/:rootId', (c) => {
    const vault = getVault(db, c.req.param('id'));
    if (!vault) return c.json({ error: { code: 'NOT_FOUND', message: 'Vault not found' } }, 404);
    const row = listExternalRoots(db, vault.id).find((r) => r.id === c.req.param('rootId'));
    if (!row) return c.json({ error: { code: 'NOT_FOUND', message: 'Root not found' } }, 404);

    const linkPath = path.join(externalMountDir(vault.path), row.label);
    // lstat-based, so a dangling link (target deleted out of band) is still
    // recognised and removed — `existsSync` reports it missing and would orphan
    // it forever: the row is gone afterwards, so nothing could clean it up.
    if (mountLinkState(linkPath) === 'link') {
      try {
        removeDirectoryLink(linkPath);
      } catch (err) {
        // Keep the row: it is the only handle left that can retry the cleanup.
        console.error('[knowledge] external-root unmount failed:', err);
        return c.json({ error: { code: 'INTERNAL', message: (err as Error).message } }, 500);
      }
    }
    removeExternalRoot(db, vault.id, row.id);
    // The FTS index must mirror what is reachable: the mount namespace's rows
    // go with the link. The next reindex would drop them anyway, but the
    // interim window would serve ghost rows behind a dead link — and a vault
    // whose ONLY indexed rows were the mount's would still count as "seeded"
    // (ensureVaultIndexed keys on any vault_files_state row existing).
    removeVaultDir(db, vault.id, `external/${row.label}`);
    vaultWatcher.watch(vault.id, vault.path).catch(() => {});
    // Same announcement as mount: the link's removal event dies with the old
    // watcher, so tree/SSE/sweeper must be told out of band.
    vaultWatcher.notifyExternalMutation(vault.id);
    return c.body(null, 204);
  });

  // ─── Asset upload ───

  const ASSETS_DIR = '.molio/assets';

  // POST /api/knowledge/vaults/:id/assets/upload — upload an image asset
  app.post('/vaults/:id/assets/upload', async (c) => {
    const vault = getVault(db, c.req.param('id'));
    if (!vault) {
      return c.json({ error: { code: 'NOT_FOUND', message: 'Vault not found' } }, 404);
    }
    if (vaultPathMissing(vault.path)) {
      return c.json(vaultMissingError(vault.path), 409);
    }

    // Size check via Content-Length header (guard before reading body).
    // Parse strictly: a missing/non-numeric/oversized value is rejected
    // immediately so the body is never buffered into memory. The daemon has no
    // auth (CORS allows any localhost origin), so without this guard a spoofed
    // or absent Content-Length could force OOM by buffering an arbitrarily
    // large body before the post-read check below runs.
    const rawLen = c.req.header('Content-Length');
    const contentLength = rawLen != null ? parseInt(rawLen, 10) : NaN;
    const MAX_SIZE = 50 * 1024 * 1024; // 50 MB
    if (!Number.isFinite(contentLength) || contentLength < 0 || contentLength > MAX_SIZE) {
      return c.json({ error: { code: 'PAYLOAD_TOO_LARGE', message: 'Image too large (max 50MB)' } }, 413);
    }

    try {
      const body = await c.req.parseBody();
      const file = body['file'];

      if (!file || typeof file === 'string') {
        return c.json({ error: { code: 'BAD_REQUEST', message: 'No file provided' } }, 400);
      }

      // file is a File-like object with .name, .type, and .arrayBuffer()
      const fileObj = file as File;
      const mimeType = fileObj.type || 'application/octet-stream';

      // Validate image type
      const ALLOWED_TYPES = ['image/png', 'image/jpeg', 'image/gif', 'image/webp'];
      if (!ALLOWED_TYPES.includes(mimeType)) {
        return c.json({ error: { code: 'BAD_REQUEST', message: 'Unsupported image format (PNG/JPEG/GIF/WebP only)' } }, 400);
      }

      const EXT_BY_TYPE: Record<string, string> = {
        'image/jpeg': '.jpg',
        'image/png': '.png',
        'image/gif': '.gif',
        'image/webp': '.webp',
      };
      const ext = EXT_BY_TYPE[mimeType] ?? '.webp';

      // Generate unique filename
      const now = new Date();
      const pad = (n: number) => String(n).padStart(2, '0');
      const ts = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;

      // Read file bytes
      const bytes = await fileObj.arrayBuffer();
      const buf = Buffer.from(bytes);

      // Validate actual size after reading (defense against Content-Length spoofing)
      if (buf.byteLength > MAX_SIZE) {
        return c.json({ error: { code: 'PAYLOAD_TOO_LARGE', message: 'Image too large (max 50MB)' } }, 413);
      }

      // Ensure .molio/assets/ directory exists. recursive:true is idempotent
      // (no EEXIST), so any error here is a real OS failure (EACCES/ENOSPC/EROFS)
      // and should propagate rather than be swallowed — otherwise the subsequent
      // writeFileSync surfaces a misleading ENOENT that hides the real cause.
      mkdirSync(resolveFilePath(vault.path, ASSETS_DIR), { recursive: true });

      // Write to disk using an exclusive-create (`wx`) flag with EEXIST retry.
      // The previous existsSync + writeFileSync pair was racy: the `await`
      // arrayBuffer() between check and write yields the event loop, so two
      // same-second uploads could both pass the check and overwrite each other.
      // `wx` makes the check-and-create atomic at the OS level — if the file
      // already exists we bump the sequence counter and retry (bounded).
      const MAX_NAME_RETRIES = 1000;
      let relPath = '';
      let absPath = '';
      for (let seq = 1; seq <= MAX_NAME_RETRIES; seq++) {
        relPath = `${ASSETS_DIR}/${ts}-${seq}${ext}`;
        absPath = resolveFilePath(vault.path, relPath);
        // Same resolved write boundary as every other write entry: a symlink
        // planted at .molio/assets must not let an upload land outside the
        // vault (resolveFilePath only checks the lexical prefix).
        try {
          assertWriteWithinVault(absPath, vault.path);
        } catch (err) {
          if ((err as NodeJS.ErrnoException).code === 'E_EXTERNAL_READONLY') {
            return c.json({ error: { code: 'FORBIDDEN', message: (err as Error).message } }, 403);
          }
          throw err;
        }
        try {
          writeFileSync(absPath, buf, { flag: 'wx' });
          break;
        } catch (err) {
          if ((err as NodeJS.ErrnoException).code === 'EEXIST') {
            continue;
          }
          throw err;
        }
      }
      if (!absPath) {
        throw new Error('Failed to generate a unique asset filename after maximum retries');
      }

      const url = `/api/knowledge/vaults/${vault.id}/raw/${encodeURIComponent(relPath).replace(/%2F/g, '/')}`;

      return c.json({ filePath: relPath, url }, 201);
    } catch (err) {
      console.error('[knowledge] asset upload failed:', err);
      const message = err instanceof Error ? err.message : 'Failed to upload asset';
      return c.json({ error: { code: 'INTERNAL', message } }, 500);
    }
  });

  // ─── File import (drag-and-drop / ImportModal) ───

  // Limits live in @molio/contracts — shared with the web pre-flight checks
  // so the UI filters files against exactly what the daemon enforces.
  const MAX_IMPORT_SIZE = MAX_IMPORT_FILE_SIZE;
  const MAX_BATCH_SIZE = MAX_IMPORT_BATCH_SIZE;

  // POST /api/knowledge/vaults/:id/import — import files via multipart
  app.post('/vaults/:id/import', async (c) => {
    const vault = getVault(db, c.req.param('id'));
    if (!vault) {
      return c.json({ error: { code: 'NOT_FOUND', message: 'Vault not found' } }, 404);
    }
    if (vaultPathMissing(vault.path)) {
      return c.json(vaultMissingError(vault.path), 409);
    }

    // Size guard via Content-Length (if present — FormData uses chunked encoding)
    const rawLen = c.req.header('Content-Length');
    if (rawLen != null) {
      const contentLength = parseInt(rawLen, 10);
      if (contentLength > MAX_BATCH_SIZE) {
        return c.json(
          { error: { code: 'PAYLOAD_TOO_LARGE', message: 'File too large (max 100MB)' } },
          413,
        );
      }
    }

    try {
      const body = await c.req.parseBody({ all: true });
      const targetDir = (typeof body['targetDir'] === 'string' ? body['targetDir'] : '').replace(/^\/+|\/+$/g, '');
      const conflict = (typeof body['conflict'] === 'string' ? body['conflict'] : 'ask') as
        'ask' | 'skip' | 'replace' | 'rename';

      // Validation: targetDir must not be a protected directory
      if (targetDir && isInsideProtected(targetDir)) {
        return c.json(
          { error: { code: 'BAD_REQUEST', message: `Cannot import into protected directory: ${targetDir}` } },
          400,
        );
      }

      // Collect files from the multipart body
      const fileEntries: Array<{ name: string; buffer: Buffer }> = [];
      const perFileErrors: ImportResult['errors'] = [];
      for (const [key, value] of Object.entries(body)) {
        if (!key.startsWith('files')) continue;
        if (Array.isArray(value)) {
          for (const item of value) {
            if (item && typeof item === 'object' && 'arrayBuffer' in item) {
              const file = item as File;
              const buf = Buffer.from(await file.arrayBuffer());
              if (buf.byteLength > MAX_IMPORT_SIZE) {
                perFileErrors.push({ file: file.name, reason: 'file_too_large' });
              } else {
                fileEntries.push({ name: file.name, buffer: buf });
              }
            }
          }
        } else if (value && typeof value === 'object' && 'arrayBuffer' in value) {
          const file = value as File;
          const buf = Buffer.from(await file.arrayBuffer());
          if (buf.byteLength > MAX_IMPORT_SIZE) {
            perFileErrors.push({ file: file.name, reason: 'file_too_large' });
          } else {
            fileEntries.push({ name: file.name, buffer: buf });
          }
        }
      }

      if (fileEntries.length === 0) {
        return c.json({ error: { code: 'BAD_REQUEST', message: 'No files provided' } }, 400);
      }

      const result = importFiles(vault.path, fileEntries, targetDir, conflict);
      treeCache.invalidate(vault.id);
      // Per-file reasons ride along verbatim (`unsupported_format`,
      // `protected_dir`, …, `external_readonly`). The mounted source roots are
      // read-only, so an import naming one lands here as `external_readonly`
      // and MUST stay in the response — dropping it would look like a silent
      // success. User-facing copy for the reason is Task 8's; the route's job
      // is only to not swallow it.
      result.errors = [...perFileErrors, ...result.errors];
      // 导入的每个落盘文件（含改名后的）即时入索引。renamed[].to 是裸 basename
      // （ImportResult 的字段语义，web 直接展示文件名），缺 targetDir 前缀——
      // 直接拿去 indexVaultFile 永远 stat 失败静默 no-op，这里与 imported 同款拼全。
      const renamedPaths = result.renamed.map((r) => (targetDir ? `${targetDir}/${r.to}` : r.to));
      for (const p of [...result.imported, ...renamedPaths]) {
        indexVaultFile(db, vault.id, vault.path, p);
      }

      // If conflict: "ask" and conflicts were found, return 409
      if (result.conflicts && result.conflicts.length > 0) {
        return c.json(result, 409);
      }

      addKbHistory(db, vault.id, 'import', `${result.imported.length} file(s) imported`);
      return c.json(result, 200);
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Failed to import files';
      return c.json({ error: { code: 'INTERNAL', message } }, 500);
    }
  });

  // ─── Directory creation ───

  // POST /api/knowledge/vaults/:id/dirs/* — create a directory
  app.post('/vaults/:id/dirs/*', (c) => {
    const vault = getVault(db, c.req.param('id'));
    if (!vault) {
      return c.json({ error: { code: 'NOT_FOUND', message: 'Vault not found' } }, 404);
    }
    if (vaultPathMissing(vault.path)) {
      return c.json(vaultMissingError(vault.path), 409);
    }

    const fullPath = c.req.path;
    const prefix = `/api/knowledge/vaults/${vault.id}/dirs/`;
    const relPath = decodeURIComponent(fullPath.slice(prefix.length));

    try {
      createDirectory(vault.path, relPath);
      treeCache.invalidate(vault.id);
      return c.json({ ok: true });
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Failed to create directory';
      return c.json({ error: { code: 'INTERNAL', message } }, 500);
    }
  });

  // DELETE /api/knowledge/vaults/:id/dirs/* — delete a directory
  app.delete('/vaults/:id/dirs/*', async (c) => {
    const vault = getVault(db, c.req.param('id'));
    if (!vault) {
      return c.json({ error: { code: 'NOT_FOUND', message: 'Vault not found' } }, 404);
    }
    if (vaultPathMissing(vault.path)) {
      return c.json(vaultMissingError(vault.path), 409);
    }

    const fullPath = c.req.path;
    const prefix = `/api/knowledge/vaults/${vault.id}/dirs/`;
    const relPath = decodeURIComponent(fullPath.slice(prefix.length));

    if (!relPath) {
      return c.json({ error: { code: 'BAD_REQUEST', message: 'Directory path is required' } }, 400);
    }

    try {
      await deleteDirectory(vault.path, relPath);
      treeCache.invalidate(vault.id);
      removeVaultDir(db, vault.id, relPath);
      addKbHistory(db, vault.id, 'edit', `Directory "${relPath}" deleted`);
      return c.body(null, 204);
    } catch (err) {
      if (err instanceof DeleteTargetError) {
        return c.json({ error: { code: 'DELETE_TARGET_CHANGED', message: '删除目标已改变或无效，请刷新后重新确认。' } }, 409);
      }
      const message = err instanceof Error ? err.message : 'Failed to delete directory';
      return c.json({ error: { code: 'INTERNAL', message } }, 500);
    }
  });

  // ─── History ───

  // GET /api/knowledge/vaults/:id/history — list vault history
  app.get('/vaults/:id/history', (c) => {
    const vault = getVault(db, c.req.param('id'));
    if (!vault) {
      return c.json({ error: { code: 'NOT_FOUND', message: 'Vault not found' } }, 404);
    }

    const limit = Number(c.req.query('limit') ?? '50');
    const history = listKbHistory(db, vault.id, limit);
    return c.json({ history });
  });

  // ─── Wiki ───

  // GET /api/knowledge/vaults/:id/wiki/status — check wiki initialization status
  app.get('/vaults/:id/wiki/status', (c) => {
    const vault = getVault(db, c.req.param('id'));
    if (!vault) {
      return c.json({ error: { code: 'NOT_FOUND', message: 'Vault not found' } }, 404);
    }

    const indexExists = existsSync(path.join(vault.path, 'wiki', 'INDEX.md'));
    const wikiDirExists = existsSync(path.join(vault.path, 'wiki'));

    return c.json({
      initialized: indexExists,
      indexExists,
      wikiDirExists,
    });
  });

  // GET /api/knowledge/vaults/:id/search — 全文搜索
  app.get('/vaults/:id/search', async (c) => {
    const vault = getVault(db, c.req.param('id'));
    if (!vault) {
      return c.json({ error: { code: 'NOT_FOUND', message: 'Vault not found' } }, 404);
    }

    const q = c.req.query('q') ?? '';
    if (!q.trim()) {
      return c.json({ error: { code: 'BAD_REQUEST', message: 'Query (q) is required' } }, 400);
    }
    const rawLimit = Number(c.req.query('limit') ?? '20');
    const limit = !Number.isFinite(rawLimit) || rawLimit <= 0 || !Number.isInteger(rawLimit)
      ? 20
      : Math.min(rawLimit, 100);

    try {
      const { results, truncated } = await searchVaultFiles(db, vault.id, vault.path, q, limit, {
        vec: vecFactory?.(vault.id, vault.path),
      });
      return c.json({ results, truncated });
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Failed to search vault';
      return c.json({ error: { code: 'INTERNAL', message } }, 500);
    }
  });

  // ─── Vault tree change events (SSE) ───

  // GET /api/knowledge/vaults/:id/events — live tree-change notifications
  // Pushed by VaultWatcher (chokidar) so the UI refreshes when files land
  // externally (Chrome extension clippings, weixin media, external edits)
  // without relying on window focus.
  app.get('/vaults/:id/events', (c) => {
    const vaultId = c.req.param('id');
    const vault = getVault(db, vaultId);
    if (!vault) {
      return c.json({ error: { code: 'NOT_FOUND', message: 'Vault not found' } }, 404);
    }

    c.header('Content-Type', 'text/event-stream');
    c.header('Cache-Control', 'no-cache');
    c.header('Connection', 'keep-alive');

    const sseStream = createVaultSSEStream(vaultWatcher, vaultId);

    return stream(c, async (s) => {
      c.req.raw.signal.addEventListener('abort', sseStream.cleanup);
      s.onAbort(sseStream.cleanup);
      try {
        await s.pipe(sseStream.stream);
      } catch (err) {
        // Client disconnected mid-stream — cleanup() already tore down the
        // watcher listener and ping interval. Swallow ERR_INVALID_STATE
        // ("ReadableStream is already closed") so the uncaughtException
        // handler doesn't kill the daemon process.
        if ((err as NodeJS.ErrnoException)?.code !== 'ERR_INVALID_STATE') {
          throw err;
        }
      } finally {
        c.req.raw.signal.removeEventListener('abort', sseStream.cleanup);
        sseStream.cleanup();
      }
    });
  });

  return app;
}

/**
 * Classify what occupies a mount path: `'absent'`, `'link'` (a directory link —
 * POSIX dir symlink or Windows junction, both reported as symbolic links by
 * `lstat`), or `'other'` (a plain file/directory).
 *
 * `lstat`, never `stat`/`existsSync`: a dangling link — the normal state once a
 * mounted folder is deleted or its drive unplugged — still `lstat`s fine while
 * `existsSync` calls it missing. That difference decides both whether a mount
 * may be created here (a dangling link still occupies the name and would make
 * `symlinkSync` fail with EEXIST) and whether an unmount may unlink the path
 * (a plain in-vault file must survive).
 */
function mountLinkState(p: string): 'absent' | 'link' | 'other' {
  try {
    return lstatSync(p).isSymbolicLink() ? 'link' : 'other';
  } catch {
    return 'absent';
  }
}

/** Registered external roots as scanner refs (label + canonical target). */
function externalRefs(db: Database.Database, vaultId: string): ExternalRootRef[] {
  return listExternalRoots(db, vaultId).map((r) => ({ label: r.label, target: r.target }));
}

/** Safe count — return 0 if vault path doesn't exist yet. */
function countFilesSafe(vaultPath: string): number {
  try {
    return countFiles(vaultPath);
  } catch {
    return 0;
  }
}

/**
 * Build a long-lived SSE stream that emits `tree-changed` frames when the
 * VaultWatcher reports changes for the given vault. Mirrors the pattern in
 * sse.ts: subscriptions + keepalive live inside the ReadableStream, and
 * `cancel`/`cleanup` tear them down on client disconnect.
 */
function createVaultSSEStream(
  vaultWatcher: VaultWatcher,
  vaultId: string,
): { stream: ReadableStream<Uint8Array>; cleanup: () => void } {
  const encoder = new TextEncoder();
  let ping: ReturnType<typeof setInterval> | null = null;
  let listener: ((changedId: string) => void) | null = null;
  let output: ReadableStreamDefaultController<Uint8Array> | undefined;

  const doCleanup = () => {
    if (ping) {
      clearInterval(ping);
      ping = null;
    }
    if (listener) {
      vaultWatcher.off(VAULT_TREE_CHANGED_EVENT, listener);
      listener = null;
    }
  };

  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      output = controller;
      // Flush headers and make a newly connected stream observable immediately.
      controller.enqueue(encoder.encode('data: ping\n\n'));
      listener = (changedId: string) => {
        if (changedId !== vaultId) return;
        const frame = `data: ${JSON.stringify({ type: 'tree-changed' })}\n\n`;
        try {
          controller.enqueue(encoder.encode(frame));
        } catch {
          /* stream closed — cleanup will handle */
        }
      };
      vaultWatcher.on(VAULT_TREE_CHANGED_EVENT, listener);

      ping = setInterval(() => {
        try {
          controller.enqueue(encoder.encode('data: ping\n\n'));
        } catch {
          /* stream closed */
        }
      }, 15_000);
      ping.unref?.();
    },
    cancel() {
      doCleanup();
    },
  });

  return {
    stream,
    // The producer is locked while Hono pipes it; stream.cancel() cannot
    // release its resources then. Close the producer and dispose directly.
    cleanup: () => {
      doCleanup();
      try { output?.close(); } catch { /* already closed or canceled */ }
    },
  };
}

const RAW_MIME: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.svg': 'image/svg+xml',
  '.webp': 'image/webp',
  '.bmp': 'image/bmp',
  '.ico': 'image/x-icon',
  '.pdf': 'application/pdf',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  // Video
  '.mp4': 'video/mp4',
  '.mov': 'video/quicktime',
  '.webm': 'video/webm',
  '.mkv': 'video/x-matroska',
  '.avi': 'video/x-msvideo',
  // Audio
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.m4a': 'audio/mp4',
  '.flac': 'audio/flac',
  '.aac': 'audio/aac',
  '.ogg': 'audio/ogg',
};
