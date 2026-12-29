/**
 * Vault 文件全文索引（检索 P0 层 1）——索引器。
 * 查询端见本文件 searchVaultFiles；写路径挂钩在 routes/knowledge.ts；
 * 外部/agent 编辑的新鲜度由 VaultIndexSweeper（tree-changed 防抖）+ 搜索时
 * 惰性校验共同保证。设计：docs/2026-10-10-retrieval-p0.md §4.1。
 *
 * **索引构建一律分片让位**（见 INDEX_YIELD_EVERY_FILES）：daemon 是单线程，
 * 且它同时托管 Web UI 的静态资源——一次整库冷索引（首次启动/新库/大改动后）
 * 若独占事件循环，连自己托管的 chunk 都发不出去：界面表现为「点设置不切页」
 * 「切库不弹新窗口」（2026-10-16 Windows v0.3.61-beta 报障，mac 实测 5000 文件
 * 冷索引黑屏 6.3s）。
 */
import fs from 'node:fs';
import path from 'node:path';
import type { SearchResult } from '@molio/contracts';
// 类型-only：vault-search 对 vault-vec 保持零运行时依赖（真实现由组合根注入，
// 见 VecSide），只有形状引用，避免 vault-search ↔ vault-vec 循环。
import type { VecSearchResult } from './vault-vec.js';
import { getActiveVaultId, getVault, listExternalRoots, type SqliteDb } from './db.js';
import { resolveEntry, TEXT_EXTS, MINDMAP_EXTS, assertWithinVault } from './knowledge.js';
import { isMindMapFile, extractMindMapMarkdown, MINDMAP_PARSER_REVISION } from './mindmap/index.js';
import { isWithinRoot, safeRealpath } from './external-roots.js';
import { isPrunedDirName, MAX_DIR_ENTRIES, MAX_TOTAL } from './vault-prune.js';
import { VAULT_TREE_CHANGED_EVENT, VAULT_WATCH_STATE_CHANGED_EVENT } from './vault-watcher.js';

export const MAX_INDEX_FILE_BYTES = 2 * 1024 * 1024;

/**
 * Mind-map containers get a much larger source cap: the text that actually
 * reaches the index is bounded by the parser (4MB decompressed), and real
 * maps routinely carry embedded images/thumbnails that inflate the ZIP far
 * past the 2MB text cap. Container size here only gates whether we try to
 * parse — actual content cost is bounded inside the parser.
 */
export const MAX_MINDMAP_SOURCE_BYTES = 64 * 1024 * 1024;

export function sizeCapFor(relPath: string): number {
  return isMindMapFile(relPath) ? MAX_MINDMAP_SOURCE_BYTES : MAX_INDEX_FILE_BYTES;
}

/** Parser revision recorded in index shadow state — 0 for plain text files. */
export function parserRevFor(relPath: string): number {
  return isMindMapFile(relPath) ? MINDMAP_PARSER_REVISION : 0;
}

function isIndexableExt(relPath: string): boolean {
  const ext = path.extname(relPath).toLowerCase();
  return TEXT_EXTS.includes(ext) || (MINDMAP_EXTS as readonly string[]).includes(ext);
}

/** Read indexable UTF-8 text for FTS and vector indexing; returns undefined on read/parse error. */
export function readIndexableContent(absPath: string): string | undefined {
  try {
    if (isMindMapFile(absPath)) {
      return extractMindMapMarkdown(absPath);
    }
    return fs.readFileSync(absPath, 'utf-8');
  } catch {
    return undefined;
  }
}

export { isIndexableExt };

/**
 * rowid 配对约定（2026-10-16 Windows 卡死事故后引入）：FTS 行的 rowid 恒等于
 * vault_files_state 对应行的 rowid。fts 表上 vault_id/file_path 是 UNINDEXED 列，
 * 按它们 DELETE 是**全表扫描**——每行都要读出 content（trigram 大文本）比对。
 * 一个几千文件、几亿字节的库单条 DELETE 就秒级 CPU；walk 里每个非文本文件
 * （图片/PDF，isIndexableExt 不过）都会走到 removeVaultFile，几百条秒级扫描连
 * 成片，事件循环被独占几分钟（分片让位救不了单条语句的开销——50 个文件才让
 * 位一拍，一拍里可能含几十条全表扫描）。state 是普通小行表，按主键查 rowid 是
 * O(log n)，配对后 fts 行按 rowid 删也是 O(log n)。写路径全部走「同一事务里先动
 * state 再按其 rowid 动 fts」维持配对；升级迁移见 db.ts 的 vault_fts_rowid_paired。
 */
function stateRowId(db: SqliteDb, vaultId: string, normPath: string): number | undefined {
  const row = db.prepare(
    'SELECT rowid AS rid FROM vault_files_state WHERE vault_id = ? AND file_path = ?',
  ).get(vaultId, normPath) as { rid: number } | undefined;
  return row?.rid;
}

export function indexVaultFile(db: SqliteDb, vaultId: string, vaultPath: string, relPath: string): void {
  const norm = relPath.replace(/\\/g, '/');
  const resolved = path.resolve(path.join(vaultPath, norm));
  assertWithinVault(vaultPath, resolved);

  const apply = db.transaction(() => {
    let stat: fs.Stats;
    try {
      stat = fs.statSync(resolved);
    } catch {
      removeVaultFile(db, vaultId, norm);
      return;
    }
    if (!stat.isFile() || !isIndexableExt(norm) || stat.size > sizeCapFor(norm)) {
      removeVaultFile(db, vaultId, norm);
      return;
    }
    const mtime = Math.floor(stat.mtimeMs);
    const rev = parserRevFor(norm);
    const shadow = db.prepare(
      'SELECT rowid AS rid, mtime, size, parser_rev FROM vault_files_state WHERE vault_id = ? AND file_path = ?',
    ).get(vaultId, norm) as { rid: number; mtime: number; size: number; parser_rev: number } | undefined;
    if (shadow && shadow.mtime === mtime && shadow.size === stat.size && shadow.parser_rev === rev) return; // 未变，跳过重读

    const content = readIndexableContent(resolved);
    if (content === undefined) {
      removeVaultFile(db, vaultId, norm);
      return;
    }
    // 先写 state（新文件 INSERT 得到新 rowid，已存在则 upsert 保 rowid 不变），
    // 再以 state 行的 rowid 作为 fts 行的 rowid 插入——见函数组头注释的配对约定。
    db.prepare(`INSERT INTO vault_files_state(vault_id, file_path, mtime, size, parser_rev) VALUES (?, ?, ?, ?, ?)
                ON CONFLICT(vault_id, file_path) DO UPDATE SET mtime = excluded.mtime, size = excluded.size, parser_rev = excluded.parser_rev`)
      .run(vaultId, norm, mtime, stat.size, rev);
    if (shadow) {
      db.prepare('DELETE FROM vault_files_fts WHERE rowid = ?').run(shadow.rid);
    }
    db.prepare('INSERT INTO vault_files_fts(rowid, content, vault_id, file_path) VALUES (?, ?, ?, ?)')
      .run(stateRowId(db, vaultId, norm), content, vaultId, norm);
  });
  apply();
}

export function removeVaultFile(db: SqliteDb, vaultId: string, relPath: string): void {
  // 反斜杠路径归一成与索引一致（indexVaultFile 入口就这么做）；现调用方都传 `/`，
  // 这是防御：万一日后有人传 Windows 形态进来，静默 no-op 比抛错更难查。
  const norm = relPath.replace(/\\/g, '/');
  // 先查 state（主键 O(log n)）：没有 state 行就不可能有 fts 行（两者同一事务写/删，
  // 见配对约定）。直接返回——这条 O(1) 早退是 walk 里图片/PDF 触发的海量 no-op
  // 删除风暴的关键：旧实现两条按 UNINDEXED 列的 DELETE 每条都是 fts 全表扫描。
  const rid = stateRowId(db, vaultId, norm);
  if (rid === undefined) return;
  const apply = db.transaction(() => {
    db.prepare('DELETE FROM vault_files_fts WHERE rowid = ?').run(rid);
    db.prepare('DELETE FROM vault_files_state WHERE rowid = ?').run(rid);
  });
  apply();
}

export function removeVaultDir(db: SqliteDb, vaultId: string, dirRelPath: string): void {
  const norm = dirRelPath.replace(/\\/g, '/').replace(/\/+$/, '');
  // LIKE 里的 % 和 _ 是通配符——目录名可能含 `_`（如 a_b），不转义会误删
  // 同模式的兄弟目录（a_b 会匹配 axb）。转义 + ESCAPE 让前缀按字面匹配。
  const escaped = norm.replace(/[\\%_]/g, '\\$&');
  const subtree = "file_path = ? OR file_path LIKE ? ESCAPE '\\'";
  // 先在 state（小行表，扫描毫秒级）圈出子树 rowid，再按 rowid 出 fts——fts 上按
  // UNINDEXED 列 LIKE 前缀删同样是全表扫描（见配对约定头注释）。
  const rids = db.prepare(
    `SELECT rowid AS rid FROM vault_files_state WHERE vault_id = ? AND (${subtree})`,
  ).all(vaultId, norm, escaped + '/%') as Array<{ rid: number }>;
  const apply = db.transaction(() => {
    const delFts = db.prepare('DELETE FROM vault_files_fts WHERE rowid = ?');
    for (const { rid } of rids) delFts.run(rid);
    db.prepare(`DELETE FROM vault_files_state WHERE vault_id = ? AND (${subtree})`)
      .run(vaultId, norm, escaped + '/%');
  });
  apply();
}

/**
 * 每处理多少个文件让出一次事件循环。50 ≈ 单次阻塞 60ms（mac 实测冷索引
 * 1.26ms/文件），既保住 HTTP 响应性又不把总耗时摊掉太多。
 */
export const INDEX_YIELD_EVERY_FILES = 50;

/** 让出事件循环一拍：setImmediate 走 check 阶段，排在已就绪的定时器/IO 之后。 */
function yieldToEventLoop(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

export interface ReindexOpts {
  maxTotal?: number;
  /** 每多少个文件让位一次（默认 INDEX_YIELD_EVERY_FILES；0 = 不让位，仅供测试对照）。 */
  yieldEvery?: number;
  /** 返回 true 即在下一个文件前收工（daemon 关停时别拖着跑完整库）。 */
  shouldStop?: () => boolean;
}

/**
 * 全量/增量重建一个 vault 的索引。与 scanTree 同款剪枝语义（isPrunedDirName +
 * 每目录 MAX_DIR_ENTRIES + MAX_TOTAL 截断）。未变文件经 indexVaultFile 内部的
 * 影子表判变只 stat 不重读；影子表里已消失的路径（外部/agent 删除）在此收尾清除。
 *
 * 异步分片：每 INDEX_YIELD_EVERY_FILES 个文件让出一次事件循环（每文件一个事务，
 * 事务不跨 await）。调用方必须 await——否则拿到的 indexed/removed 是半成品。
 */
export async function reindexVault(
  db: SqliteDb, vaultId: string, vaultPath: string, opts: ReindexOpts = {},
): Promise<{ indexed: number; removed: number }> {
  const maxTotal = opts.maxTotal ?? MAX_TOTAL;
  const yieldEvery = opts.yieldEvery ?? INDEX_YIELD_EVERY_FILES;
  const registered = getVault(db, vaultId);
  let removedDuringBuild = false;
  const shouldStop = () => removedDuringBuild || !!opts.shouldStop?.();
  const seen = new Set<string>();
  let indexed = 0;
  let processed = 0;
  let sliceStart = Date.now();
  const MAX_SLICE_MS = 12;

  const maybeYield = async (forceCountStep = false): Promise<void> => {
    if (yieldEvery <= 0) return;
    if (forceCountStep || Date.now() - sliceStart >= MAX_SLICE_MS) {
      await yieldToEventLoop();
      // A vault may have been unregistered while HTTP handlers had the floor.
      if (registered && (!db.open || getVault(db, vaultId)?.path !== registered.path)) removedDuringBuild = true;
      sliceStart = Date.now();
    }
  };

  // Pre-load the vault's shadow state in a SINGLE SQLite query instead of 3×
  // per-file SELECTs + no-op transactions across thousands of unchanged/binary files.
  const existingRows = db.prepare(
    'SELECT rowid AS rid, file_path, mtime, size, parser_rev FROM vault_files_state WHERE vault_id = ?',
  ).all(vaultId) as Array<{ rid: number; file_path: string; mtime: number; size: number; parser_rev: number }>;
  const known = new Map<string, { rid: number; mtime: number; size: number; parser_rev: number }>();
  for (const r of existingRows) {
    known.set(r.file_path, { rid: r.rid, mtime: r.mtime, size: r.size, parser_rev: r.parser_rev });
  }

  // Hoist prepared statements once per reindex pass (especially critical when
  // running against node:sqlite shims without built-in statement caching).
  // 分片期间 API 可删除、重建同一路径，SQLite 也可能把行号复用给其他库。
  // 快照只用于跳过未变文件。写入取当前行号，清理须确认仍是快照中的记录。
  const upsertStateStmt = db.prepare(
    `INSERT INTO vault_files_state(vault_id, file_path, mtime, size, parser_rev) VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(vault_id, file_path) DO UPDATE SET mtime = excluded.mtime, size = excluded.size, parser_rev = excluded.parser_rev
     RETURNING rowid`,
  ).pluck();
  const delFtsStmt = db.prepare('DELETE FROM vault_files_fts WHERE rowid = ?');
  const delStateStmt = db.prepare(
    `DELETE FROM vault_files_state WHERE rowid = ? AND vault_id = ? AND file_path = ?
       AND mtime = ? AND size = ? AND parser_rev = ?`,
  );
  const insFtsStmt = db.prepare(
    'INSERT OR REPLACE INTO vault_files_fts(rowid, content, vault_id, file_path) VALUES (?, ?, ?, ?)',
  );

  function removeIfUnchanged(normPath: string): number {
    const prev = known.get(normPath);
    if (!prev || !delStateStmt.run(prev.rid, vaultId, normPath, prev.mtime, prev.size, prev.parser_rev).changes) return 0;
    delFtsStmt.run(prev.rid);
    known.delete(normPath);
    return 1;
  }
  const removeByKnown = db.transaction(removeIfUnchanged);

  const upsertFileTx = db.transaction(
    (normPath: string, mtime: number, size: number, content: string) => {
      const rid = upsertStateStmt.get(vaultId, normPath, mtime, size, parserRevFor(normPath)) as number;
      insFtsStmt.run(rid, content, vaultId, normPath);
    },
  );

  // 外部素材根与 scanTree 同一个白名单：登记的挂载以 `external/<label>/…` 虚路径
  // 进索引（KB 搜索 = FTS，树/图谱可见的东西搜索必须也可见）。未登记/悬空链接
  // 由 resolveEntry 判为不可见；环由 visitedLinks 按 realpath 去重拦截。
  const externalRoots = listExternalRoots(db, vaultId).map((r) => ({
    label: r.label,
    target: r.target,
  }));
  const vaultRoot = safeRealpath(vaultPath);
  const visitedLinks = new Set<string>([vaultRoot]);

  const walk = async (absDir: string, relBase: string): Promise<void> => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(absDir, { withFileTypes: true });
    } catch {
      return;
    }
    if (entries.length > MAX_DIR_ENTRIES) return; // 与 scanTree 同款：超大目录不进
    for (const entry of entries) {
      if (shouldStop()) return;
      if (seen.size >= maxTotal) return;
      const rel = relBase ? `${relBase}/${entry.name}` : entry.name;
      const abs = path.join(absDir, entry.name);
      const info = resolveEntry(entry, absDir, vaultPath, externalRoots);
      if (!info) continue;
      // 剪枝与 scanTree 同款——但已登记挂载的 label 不隐藏（registered ⇒ visible，
      // 与 scanTree 的豁免口径一致；label 默认取目标 basename，合法名字不应连坐）。
      const isRegisteredMount =
        !!info.linkReal && !isWithinRoot(vaultRoot, info.linkReal);
      if (isPrunedDirName(entry.name) && !isRegisteredMount) continue;
      if (info.isDir) {
        // 环防护：只有链接衍生的目录可能成环（普通目录天然无环）。
        if (info.linkReal) {
          if (visitedLinks.has(info.linkReal)) continue;
          visitedLinks.add(info.linkReal);
        }
        await walk(abs, rel);
        // unwind 释放：同宿兄弟链接不静默丢，胜负不取决于 readdir 顺序。
        if (info.linkReal) visitedLinks.delete(info.linkReal);
      } else if (info.isFile) {
        const norm = rel.replace(/\\/g, '/');
        seen.add(norm);
        const prev = known.get(norm);

        // Fast skip for non-text files (images, PDFs, audio, video): zero statSync, zero SQLite queries!
        if (!isIndexableExt(norm)) {
          if (prev) removeByKnown(norm);
          processed++;
          await maybeYield(yieldEvery > 0 && processed % (yieldEvery * 4) === 0);
          continue;
        }

        let stat: fs.Stats;
        try {
          stat = fs.statSync(abs);
        } catch {
          if (prev) removeByKnown(norm);
          continue;
        }
        if (!stat.isFile() || stat.size > sizeCapFor(norm)) {
          if (prev) removeByKnown(norm);
          processed++;
          await maybeYield(yieldEvery > 0 && processed % (yieldEvery * 4) === 0);
          continue;
        }

        const mtime = Math.floor(stat.mtimeMs);
        if (prev && prev.mtime === mtime && prev.size === stat.size && prev.parser_rev === parserRevFor(norm)) {
          // Unchanged text file: 0 SQLite queries, 0 file reads!
          processed++;
          await maybeYield(yieldEvery > 0 && processed % (yieldEvery * 4) === 0);
          continue;
        }

        const resolved = path.resolve(path.join(vaultPath, norm));
        assertWithinVault(vaultPath, resolved);
        const content = readIndexableContent(resolved);
        if (content === undefined) {
          if (prev) removeByKnown(norm);
          continue;
        }
        upsertFileTx(norm, mtime, stat.size, content);
        indexed++;
        processed++;
        // 分片让位点：让 HTTP/SSE/定时器在整库索引期间照常跑（见文件头注释）。
        await maybeYield(yieldEvery > 0 && processed % yieldEvery === 0);
      }
    }
  };
  await walk(vaultPath, '');

  // If stopped mid-walk (daemon shutting down), do NOT treat unvisited files as deleted!
  if (shouldStop()) return { indexed, removed: 0 };

  // 收尾清除外部/agent 删掉的路径：直接从内存 known 表差集得出，无需再次全表查询。
  const stale: string[] = [];
  for (const [p] of known) {
    if (!seen.has(p)) stale.push(p);
  }
  let removed = 0;
  if (stale.length > 0) {
    const batch = db.transaction((paths: string[]) => {
      let count = 0;
      for (const p of paths) count += removeIfUnchanged(p);
      return count;
    });
    const chunk = yieldEvery > 0 ? yieldEvery : stale.length;
    for (let i = 0; i < stale.length; i += chunk) {
      if (i > 0) await yieldToEventLoop();
      if (shouldStop()) break;
      removed += batch(stale.slice(i, i + chunk));
    }
  }
  return { indexed, removed };
}

/**
 * 同一 vault 的索引构建去重表（按 db 实例隔离——测试各开各库，互不串）。
 *
 * 为什么必须去重：构建分片让位后不再独占线程，「启动预索引」「tree-changed
 * sweep」「首搜建库」「目录改名后重建」可能同时落到同一个 vault 上。后果有两层：
 * 重复 walk 只是浪费 CPU；更要命的是并发构建会互相踩——一个先启动的构建在收尾
 * 时按「我这轮没走到的路径」清理影子表，会把另一个构建刚写进去的行删掉（静默漏
 * 结果）；搜索也会读到半成品索引（构建途中影子表已有行，`seeded` 判据通过）。
 * 同步构建时代不存在这些：构建是原子的，谁也插不进谁中间。
 *
 * 因此把**全部**构建收进这条单行道：同一 vault 同一时刻只有一次 walk，并发方
 * 共享同一份**完整**构建。代价是并发方可能要等（几秒级冷索引），比静默漏强。
 */
const inflightBuilds = new WeakMap<SqliteDb, Map<string, Promise<void>>>();

/** 该 vault 是否有正在跑的字面构建——搜索要先等它，别读半成品。 */
export function hasInflightBuild(db: SqliteDb, vaultId: string): Promise<void> | undefined {
  return getInflight(db, vaultId, 'fts');
}

/** 查某类构建的在跑 promise（vault-vec 等其它走同一单行道的层复用）。 */
export function getInflight(db: SqliteDb, vaultId: string, buildKind: string): Promise<void> | undefined {
  return inflightBuilds.get(db)?.get(`${buildKind}\u0000${vaultId}`);
}

/**
 * 单行道登记口：该 vault 上已有构建在跑就并入它，否则把 `run` 登记为本轮构建。
 * 所有会 walk 整库的入口都必须走这里（首搜建库 / sweep / 目录改名后重建 /
 * 灾难恢复重建），否则又会出现两个 walk 互相踩。层 2 向量构建（vault-vec.ts）
 * 同样整库 walk，共用这条单行道——令牌含 buildKind，字面与向量构建互不阻塞。
 *
 * 令牌取 vaultId 而非 (vaultId, path)：path 不是独立输入——所有调用方都从
 * vaults 行取（sweep 也每次重读），让它参与令牌反而会在「同一 vault 两个 path」
 * 这种异常态下放两个 walk 并行，正是要消灭的踩踏。宁可多等，不可并行。
 */
export function registerBuild(
  db: SqliteDb, vaultId: string, buildKind: string, run: () => Promise<unknown>,
): Promise<void> {
  const token = `${buildKind}\u0000${vaultId}`;
  let byVault = inflightBuilds.get(db);
  if (!byVault) {
    byVault = new Map<string, Promise<void>>();
    inflightBuilds.set(db, byVault);
  }
  const running = byVault.get(token);
  if (running) return running;
  const task = run().then(() => undefined);
  byVault.set(token, task);
  // 无论成败都摘掉登记——失败要让后来的调用重新发起，而不是永远等一个已 reject 的 promise。
  const done = (): void => { if (byVault.get(token) === task) byVault.delete(token); };
  void task.then(done, done);
  return task;
}

/** 等（没有则触发）一次全量构建；并发调用共享同一次构建。 */
export function ensureVaultIndexed(
  db: SqliteDb, vaultId: string, vaultPath: string, opts: ReindexOpts = {},
): Promise<void> {
  return registerBuild(db, vaultId, 'fts', () => reindexVault(db, vaultId, vaultPath, opts));
}

/**
 * 内存态「至少完整索引过一次」标记（按 db 实例隔离，与 inflightBuilds 同款语义）。
 *
 * 为什么需要：空 vault / 全不可索引文件的库，影子表一行都没有——没有这个标记，
 * searchVaultFiles 里 `SELECT 1 FROM vault_files_state` 的判据每次都过不了，
 * 每次搜索都触发一次整库 walk（NAS 挂载上就是每次一个 readdir 网络延迟）。
 * 用内存态而非持久列足够：daemon 重启后 scheduleAll 启动巡检本来就会逐库 walk，
 * 搜索侧多付的那一次只在重启后首轮；而清空状态的地方（rebuildVaultFtsAll）
 * 必须同步摘标记，否则灾后到下次构建之间搜索会拿到错误的空结果。
 */
const seededVaults = new WeakMap<SqliteDb, Set<string>>();

/**
 * 灾难恢复：清空全部 vault 的文件索引后按 vaults 表逐个重建。
 * 单个 vault 目录不可达（卸载的盘等）跳过，不拖垮整体。
 * 逐 vault 顺序 await（分片让位），重建期间 daemon 仍可响应。
 *
 * 清空与重建必须在同一次登记里：清空后被别的构建插进来的话，那次构建
 * 「已经走过的文件」不会再回头重读（影子表已空）→ 索引残缺。故先等在跑的
 * 构建收工，再走单行道。极端情况下若等完后立刻又被并入（期间有人拿到登记），
 * 清空会被跳过——但给出的仍是一份完整索引，用户可重试。
 */
export async function rebuildVaultFtsAll(db: SqliteDb, opts: ReindexOpts = {}): Promise<{ vaults: number }> {
  const vaults = db.prepare('SELECT id, path FROM vaults').all() as Array<{ id: string; path: string }>;
  let n = 0;
  for (const v of vaults) {
    try {
      await hasInflightBuild(db, v.id);
      await registerBuild(db, v.id, 'fts', async () => {
        // 清空走 rowid 配对约定（fts 上按 vault_id DELETE 是全表扫描，见函数组头注释）
        const rids = db.prepare('SELECT rowid AS rid FROM vault_files_state WHERE vault_id = ?')
          .all(v.id) as Array<{ rid: number }>;
        db.transaction(() => {
          const delFts = db.prepare('DELETE FROM vault_files_fts WHERE rowid = ?');
          for (const { rid } of rids) delFts.run(rid);
          db.prepare('DELETE FROM vault_files_state WHERE vault_id = ?').run(v.id);
        })();
        // 状态已清空：摘掉「索引过」标记，让下一轮搜索重新判空建库
        seededVaults.get(db)?.delete(v.id);
        await reindexVault(db, v.id, v.path, opts);
      });
      n++;
    } catch {
      // 目录不可达——跳过
    }
  }
  return { vaults: n };
}

function sanitizeFtsQuery(query: string): { phrase: string; trimmed: string } {
  const trimmed = query.replace(/[\r\n]+/g, ' ').trim().slice(0, 200);
  return { phrase: `"${trimmed.replace(/"/g, '""')}"`, trimmed };
}

/** 融合深窗（双侧同宽）：对齐 E2 的 Recall@50 观测口径——双榜同 hit 上浮要靠
 *  足够深的 fts 窗才救得回「target 在 fts #20-#50 ＋ vec 前列」的页（E2 的
 *  防卫限度案例）。注入向量侧时 fts 抓取上限从 limit+1 提到它。 */
export const DEEP_N = 50;

/**
 * 向量侧注入口（检索三期切片②）：searchVaultFiles 对向量层只认这个形状——
 * 真实现 createVecSide 在 vault-vec.ts，由路由层（组合根）注入。这样本文件
 * 对向量实现（embedder/模型/建库策略）零依赖，测试注纯对象即可。
 * `available:false` ＝ 模型不可用/未下载/建库中：调用方退纯字面，永不外抛。
 */
export interface VecSide {
  search(query: string, limit: number): Promise<VecSearchResult>;
}

/** vec-only 命中活性检查：路径不出库 ＋ 文件还在盘上（vecSearch 全表扫描不做
 *  校验，死链不许漏进结果）。 */
function vecAlive(vaultPath: string, rel: string): boolean {
  const vaultRoot = path.resolve(vaultPath);
  const resolved = path.resolve(path.join(vaultPath, rel));
  if (resolved !== vaultRoot && !resolved.startsWith(vaultRoot + path.sep)) return false;
  try {
    return fs.statSync(resolved).isFile();
  } catch {
    return false;
  }
}

/** vec-only 命中的 snippet：fts 表的 content（层 1 影子索引，可索引文件必有）
 *  取头 60 字——没有关键词可高亮，给「这页讲什么」的头提示。 */
function ftsHeadSnippet(db: SqliteDb, vaultId: string, rel: string): string {
  // vault_id/file_path 在 FTS 中均为 UNINDEXED，直接匹配会让每条向量结果各扫一遍全库。
  const row = db.prepare(`SELECT substr(content, 1, 60) AS head FROM vault_files_fts
    WHERE rowid = (SELECT rowid FROM vault_files_state WHERE vault_id = ? AND file_path = ?)
      AND vault_id = ? AND file_path = ?`).get(vaultId, rel, vaultId, rel) as { head?: string } | undefined;
  return (row?.head ?? '').replace(/\s+/g, ' ').trim();
}

type LexicalRow = { file_path: string; snip: string };
// 只复用原始 SQL 候选，不跳过文件校验、补索引或向量查询。两个计数分别覆盖
// 本连接写入和其他连接提交。事务内完全绕过，避免回滚后的结果被继续使用。
const lexicalCache = new WeakMap<SqliteDb, { version: string; pages: Map<string, LexicalRow[]> }>();

function lexicalPage(db: SqliteDb, vaultId: string, query: string, count: number, run: () => LexicalRow[]) {
  if (db.inTransaction || count > 101) return run();
  const version = db.prepare('SELECT total_changes()').pluck().get() + '/' + db.pragma('data_version', { simple: true });
  let cache = lexicalCache.get(db);
  if (!cache || cache.version !== version) {
    cache = { version, pages: new Map() };
    lexicalCache.set(db, cache);
  }
  const key = JSON.stringify([vaultId, query, count]);
  const hit = cache.pages.get(key);
  if (hit) return hit.slice();
  const rows = run();
  if (cache.pages.size >= 16) cache.pages.delete(cache.pages.keys().next().value!);
  cache.pages.set(key, rows.slice());
  return rows;
}

/**
 * vault 全文搜索（替代 knowledge.ts 的 walk+includes searchFiles）。
 * - 首搜建库：影子表为空 = 该 vault 从未索引，reindexVault（成本 ≈ 旧实现
 *   每次搜索的 walk，一次性支付）。构建分片让位——本次搜索请求会等它跑完，
 *   但 daemon 不会因此卡住别的请求（含 Web UI 自己的静态资源）。
 * - ≥3 字符：FTS5 短语查询（净化同 searchConversationIds）+ bm25 升序 + snippet。
 * - <3 字符：trigram 无法成串，对 fts 表 content LIKE 回退（无 bm25，路径稳定序）。
 * - 惰性校验：逐命中 stat——ENOENT 出索引并剔除；mtime/size 变了重索引该文件且
 *   整榜重查一轮（只重试一次，防循环）。
 * - 向量融合（检索三期切片②，拍板①②）：opts.vec 注入时——≥3 字走加权 RRF
 *   （rrfMerge，k=60，w_fts=2:w_vec=1，fts 抓取上限提到 DEEP_N）；<3 字走纯向量
 *   路（拍板①：LIKE 只作降级兜底，向量可用时 2 字查询不再全表扫描）；向量侧
 *   available:false 或抛错一律退纯字面（结果统一标 source:'fts'）——层 2 永远
 *   不能让层 1 变慢或变坏。不注入 opts.vec ＝ 今天行为逐字节不变（无 source）。
 */
export async function searchVaultFiles(
  db: SqliteDb, vaultId: string, vaultPath: string, query: string, limit = 20,
  opts: { vec?: VecSide } = {},
): Promise<{ results: Array<SearchResult & { source?: 'fts' | 'vec' | 'hybrid' }>; truncated: boolean }> {
  const { phrase, trimmed } = sanitizeFtsQuery(query);
  if (!trimmed) return { results: [], truncated: false };

  // 抓取上限：注入向量侧时取深窗与 limit+1 的较大者——DEEP_N 保「双榜同 hit
  // 上浮」需要的窗深，limit+1 保 matched>limit 的截断判定在任意 limit（路由
  // 上限 100）下都成立；未注入维持 limit+1（原始口径，行为不变）。
  // 声明须在 askVec 之前（短路面要用；const TDZ 不是可依赖的顺序）。
  const deepN = opts.vec ? Math.max(DEEP_N, limit + 1) : limit + 1;

  // 向量面询问（<3 短路与 ≥3 融合共用）：任何异常 ≈ 不可用，这条路径不外抛。
  const askVec = async (): Promise<VecSearchResult> => {
    if (!opts.vec) return { available: false, results: [] };
    try {
      return await opts.vec.search(trimmed, deepN);
    } catch {
      return { available: false, results: [] };
    }
  };

  // 拍板① 短路：<3 字（整条 LIKE 路径）且向量面注入 → 先问向量，可用即返回。
  // 这条路径不跑 LIKE 全表扫描、不跑惰性校验、不触发 fts 首建（fts 由启动
  // sweep 与 ≥3 首搜负责）——s50k 档 117ms 丑数从主路径消失。不可用/抛错落回
  // 下方字面路径（LIKE 兜底，行为与合并前一致）。2 字专名的字面损失是拍板时
  // 明接受的取舍。
  // FTS5 trigram 按 Unicode 码点分词，JS length 会把扩展汉字算成两个字符。
  const shortQuery = Array.from(trimmed).length < 3;
  if (opts.vec && shortQuery) {
    const early = await askVec();
    if (early.available) {
      const results = early.results
        .filter((v) => vecAlive(vaultPath, v.filePath))
        .slice(0, limit)
        .map((v) => ({
          filePath: v.filePath,
          fileName: v.filePath.split('/').pop() ?? v.filePath,
          snippet: ftsHeadSnippet(db, vaultId, v.filePath),
          source: 'vec' as const,
        }));
      return { results, truncated: early.results.length > limit };
    }
  }

  // 有 in-flight 构建先等它：分片构建途中影子表已有行，光看 seeded 会查到半成品
  // （静默漏结果）。该 vault 从未建过库才由本请求触发一次构建；空/全不可索引库
  // 建完影子表仍为空，靠 seededVaults 标记别在每次搜索时反复 walk（见其头注释）。
  const building = hasInflightBuild(db, vaultId);
  if (building) await building;
  else if (!db.prepare('SELECT 1 FROM vault_files_state WHERE vault_id = ? LIMIT 1').get(vaultId)) {
    if (!seededVaults.get(db)?.has(vaultId)) {
      await ensureVaultIndexed(db, vaultId, vaultPath);
      let seeded = seededVaults.get(db);
      if (!seeded) {
        seeded = new Set<string>();
        seededVaults.set(db, seeded);
      }
      seeded.add(vaultId);
    }
  }

  const runQuery = () => lexicalPage(db, vaultId, trimmed, deepN, () => {
    if (shortQuery) {
      // snippet 取匹配处 ±30（与旧 searchFiles 一致）——SearchPanel 靠 snippet 内
      // indexOf 高亮关键词，若取文件开头则 2 字中文查询（旗舰场景）的高亮全失效。
      const like = `%${trimmed.replace(/[\\%_]/g, '\\$&')}%`;
      // 先按复合主键查前三页的路径。热门短词命中足够时，后面的文件不可能
      // 排进本页。稀有短词保留原顺序扫描，避免对整库逐行随机读取 FTS。
      // LIKE 对 ASCII 忽略大小写。只在需要时折叠大小写，避免中文短词复制整篇正文。
      const position = /[A-Za-z]/.test(trimmed) ? 'instr(lower(f.content), lower(?))' : 'instr(f.content, ?)';
      const first = db.prepare(
        `SELECT s.file_path, substr(f.content, max(1, ${position} - 30), length(?) + 60) AS snip
         FROM (SELECT rowid AS rid, file_path FROM vault_files_state
               WHERE vault_id = ? ORDER BY file_path LIMIT ?) s
         CROSS JOIN vault_files_fts f
         WHERE f.rowid = s.rid AND f.vault_id = ? AND f.file_path = s.file_path
           AND f.content LIKE ? ESCAPE '\\'
         ORDER BY s.file_path LIMIT ?`,
      ).all(trimmed, trimmed, vaultId, Math.min(256, deepN * 3), vaultId, like, deepN) as LexicalRow[];
      if (first.length === deepN) return first;
      return db.prepare(
        `SELECT file_path,
                substr(content, max(1, ${position} - 30), length(?) + 60) AS snip
         FROM vault_files_fts f
         WHERE vault_id = ? AND content LIKE ? ESCAPE '\\'
         ORDER BY file_path LIMIT ?`,
      ).all(trimmed, trimmed, vaultId, like, deepN) as LexicalRow[];
    }
    // FTS5 的默认 rank 与 bm25(vault_files_fts) 相同，ORDER BY rank 可让
    // 虚拟表内部处理排序和 LIMIT，避免为全部命中行取正文。
    return db.prepare(
      `SELECT file_path, snippet(vault_files_fts, 0, '', '', '…', 24) AS snip
       FROM vault_files_fts WHERE vault_files_fts MATCH ? AND vault_id = ?
       ORDER BY rank LIMIT ?`,
    ).all(phrase, vaultId, deepN) as LexicalRow[];
  });

  let rows = runQuery();
  // truncated 按剔除前的原始命中数判定：limit+1 条命中里若被剔掉几条，再拿
  // 剩余数和 limit 比会漏报「还有更多」（30 条命中取 21、剔 2、limit=20 →
  // 剩 19 条 <limit 报 false，实际还有 9 条没展示）。
  let matched = rows.length;
  // 惰性校验最多两轮：第一轮逐条校验；期间若有文件因外部修改被重索引，整榜
  // 重查后**从头再校验一遍**（重查的 rows 是全新数组，不能沿用旧下标——旧实现
  // 用旧 i 继续走新数组，新榜在旧长度之后的行逃过校验，脏行直通结果）。
  // 只重试一次，防「改了又改」循环。
  const vaultRoot = path.resolve(vaultPath);
  const lookup = db.prepare('SELECT mtime, size FROM vault_files_state WHERE vault_id = ? AND file_path = ?');
  for (let attempt = 0; attempt < 2; attempt++) {
    let needsRequery = false;
    for (let i = rows.length - 1; i >= 0; i--) {
      const rel = rows[i]!.file_path;
      const resolved = path.resolve(path.join(vaultPath, rel));
      if (resolved !== vaultRoot && !resolved.startsWith(vaultRoot + path.sep)) {
        rows.splice(i, 1); // 索引被污染的防御：路径出库的直接剔掉
        continue;
      }
      let stat: fs.Stats;
      try {
        stat = fs.statSync(resolved);
      } catch {
        removeVaultFile(db, vaultId, rel); // 外部删除：出结果 + 出索引
        rows.splice(i, 1);
        if (matched === deepN) needsRequery = true; // 本页打满，后面可能还有命中
        continue;
      }
      const shadow = lookup.get(vaultId, rel) as { mtime: number; size: number } | undefined;
      if (!stat.isFile() || !shadow || shadow.mtime !== Math.floor(stat.mtimeMs) || shadow.size !== stat.size) {
        indexVaultFile(db, vaultId, vaultPath, rel); // 外部修改：重索引这一份
        // 第二轮也可能遇到刚进入窗口的脏行。不能把更新前的摘要交给调用方。
        rows.splice(i, 1);
        needsRequery = true; // 内容可能变了，整榜重查一次
      }
    }
    if (!needsRequery || attempt === 1) break;
    rows = runQuery();
    matched = Math.max(matched, rows.length);
  }

  const toResult = (r: { file_path: string; snip: string }, source?: 'fts') => ({
    filePath: r.file_path,
    fileName: r.file_path.split('/').pop() ?? r.file_path,
    snippet: r.snip.replace(/\s+/g, ' ').trim(),
    ...(source ? { source } : {}),
  });

  // 未注入向量侧：今天的行为逐字节不变（无 source 字段）。
  if (!opts.vec) {
    return { results: rows.slice(0, limit).map((r) => toResult(r)), truncated: matched > limit };
  }

  // <3 字走到这里必然向量不可用（可用的在上方短路返回）——纯字面兜底。
  // ≥3 字才需要向量榜参与融合。
  const vecRes: VecSearchResult = !shortQuery
    ? await askVec()
    : { available: false, results: [] };

  if (!vecRes.available) {
    return { results: rows.slice(0, limit).map((r) => toResult(r, 'fts')), truncated: matched > limit };
  }

  // ≥3 字：加权 RRF 融合（拍板②）。fts rows 已过惰性校验（外部删除已剔除）；
  // vec-only 行在此逐条活性检查（死链剔除）＋补头snippet。
  const merged = rrfMerge(rows, vecRes.results);
  const results: Array<SearchResult & { source: 'fts' | 'vec' | 'hybrid' }> = [];
  for (const r of merged) {
    if (results.length >= limit) break;
    if (r.source === 'vec' && !vecAlive(vaultPath, r.file_path)) continue;
    results.push({
      filePath: r.file_path,
      fileName: r.file_path.split('/').pop() ?? r.file_path,
      snippet: (r.snip ?? ftsHeadSnippet(db, vaultId, r.file_path)).replace(/\s+/g, ' ').trim(),
      source: r.source,
    });
  }
  // 截断三信号：fts 原始命中超 limit（字面口径）、vec 榜打满深窗（语义口径）、
  // 合并并集超 limit（两窗都没打满的中库——漏报它会让「还有更多」消失）。
  // 三者都按「剔除前」口径计，宁过报不漏报（与 fts 侧 raw-matched 先例一致）。
  return { results, truncated: matched > limit || vecRes.results.length >= deepN || merged.length > limit };
}

/**
 * 后台索引新鲜度巡检（检索 P0 层 1 的「活库」地基）。
 *
 * 为什么需要它：写路径挂钩（routes/knowledge.ts）只覆盖经 Molio API 的写入；
 * agent（Claude Code 的 Write/Edit）与外部编辑器直写磁盘不经过那些函数，搜索时
 * 惰性校验又只复核「已命中」的文件——新文件在 sweep 前根本不会被发现。本类订阅
 * VaultWatcher 的 tree-changed（外部/agent 落盘会触发 chokidar），按 vault 防抖
 * 合并后跑一次 reindexVault（stat-only walk，未变文件不重读）。启动时 scheduleAll
 * 给已挂载的 vault 各排一次，补齐 daemon 停机期间的外部改动。
 */
/** scheduleAll 里相邻 vault 预索引之间的错峰间隔（毫秒）。 */
const STAGGER_MS = 250;

export class VaultIndexSweeper {
  private timers = new Map<string, ReturnType<typeof setTimeout>>();
  /** 每个 vault 正在跑（或已入串行队列等待跑）的 sweep，保持同一 vault 返回同一个 promise。 */
  private running = new Map<string, Promise<void>>();
  /** 正在跑的 sweep 期间又收到 tree-changed 的 vault——跑完立刻补一次，不丢改动。 */
  private dirty = new Set<string>();
  /** 全局串行尾指针：多库后台预索引逐库顺序执行，避免 10 个大库同时并发抢占主线程与磁盘 IO。 */
  private serialTail: Promise<void> = Promise.resolve();
  private stopped = false;
  private readonly debounceMs: number;
  private readonly vecWarmup?: (vaultId: string, vaultPath: string, shouldStop: () => boolean) => Promise<void>;

  constructor(
    private readonly db: SqliteDb,
    opts: {
      debounceMs?: number;
      /** 向量保鲜钩子（切片②）：fts sweep 后对「已语义化」的库 fire-and-forget 重嵌。
       *  组合根传入（ensureVecIndexed 适配）；不传 = 无向量保鲜（行为不变）。 */
      vecWarmup?: (vaultId: string, vaultPath: string, shouldStop: () => boolean) => Promise<void>;
    } = {},
  ) {
    this.debounceMs = opts.debounceMs ?? 4000;
    this.vecWarmup = opts.vecWarmup;
  }

  /** 排一次防抖 sweep；同 vault 连续触发合并为一次（重置定时器）。 */
  scheduleVault(vaultId: string, extraDelayMs = 0): void {
    if (this.stopped) return;
    const existing = this.timers.get(vaultId);
    if (existing) clearTimeout(existing);
    const t = setTimeout(() => {
      this.timers.delete(vaultId);
      void this.sweepVaultNow(vaultId);
    }, this.debounceMs + extraDelayMs);
    t.unref?.();
    this.timers.set(vaultId, t);
  }

  /**
   * 启动预索引：对 vaults 表里全部 vault 各排一次，优先排当前 active vault，
   * 相邻库错峰（测试小 debounce 时跟随缩小错峰，生产逐库串行不并发）。
   */
  scheduleAll(): void {
    const rows = this.db.prepare('SELECT id FROM vaults').all() as Array<{ id: string }>;
    const activeId = getActiveVaultId(this.db);
    if (activeId) {
      rows.sort((a, b) => (a.id === activeId ? -1 : b.id === activeId ? 1 : 0));
    }
    const stagger = Math.min(this.debounceMs, STAGGER_MS);
    rows.forEach(({ id }, i) => this.scheduleVault(id, i * stagger));
  }

  /**
   * 扫一个 vault（测试/立即刷新入口）。vault 不存在或目录不可达则静默跳过。
   * 同一 vault 已有 sweep 在跑时不并发：登记 dirty 并返回同一个 in-flight
   * promise（调用方可安全 await，不会拿到半成品）。跨库 sweep 通过 serialTail
   * 串行排队，消除多库启动/切换时的并发扫盘风暴。
   *
   * 刻意不写成 async 方法——async 每次调用都包一层新 promise，
   * 「同一 vault 返回同一个 promise」这个去重语义就没了。
   */
  sweepVaultNow(vaultId: string): Promise<void> {
    // 关停后不再起新构建（与 scheduleVault 同款门禁）：否则会登记一次必被
    // shouldStop 掐断的 walk，还可能撞上 closeDatabase 后的连接。
    if (this.stopped) return Promise.resolve();
    const inflight = this.running.get(vaultId);
    if (inflight) {
      this.dirty.add(vaultId);
      return inflight;
    }
    const task = this.serialTail
      .then(() => (this.stopped ? undefined : this.runSweep(vaultId)))
      .then(
        () => this.finishSweep(vaultId),
        () => this.finishSweep(vaultId),
      );
    this.serialTail = task;
    this.running.set(vaultId, task);
    return task;
  }

  private async runSweep(vaultId: string): Promise<void> {
    const vault = getVault(this.db, vaultId);
    if (!vault) return;
    try {
      // ensureVaultIndexed：并发方（首搜建库等）共享同一份构建，不重复 walk。
      // shouldStop：关停时别拖着跑完整库（daemon 会在 gracefulShutdown 里
      // closeDatabase，索引器必须尽快收工，否则后续语句打在已关的连接上）。
      await ensureVaultIndexed(this.db, vaultId, vault.path, { shouldStop: () => this.stopped });
      // 向量保鲜（切片②）：只对 vault_files_vec 已有行的库触发——空表 = 从未
      // 语义化，不主动全库嵌入（万文件 ≈5 分钟不该在无人用过语义搜索时发生；
      // 首建由搜索侧 createVecSide 负责）。fire-and-forget：不进 serialTail、
      // 不阻塞他库的字面巡检；失败静默（下次 tree-changed 再试）。这里跨表查
      // vault_files_vec 是刻意的政策判定——新鲜度责任在本类，政策判据与向量
      // 建库解耦（不 import vault-vec，依赖方向不反转）。
      if (this.vecWarmup && this.db.prepare('SELECT 1 FROM vault_files_vec WHERE vault_id = ? LIMIT 1').get(vaultId)) {
        void this.vecWarmup(vaultId, vault.path, () => this.stopped).catch(() => {});
      }
    } catch {
      // 目录不可达 / 关停竞态——下次 tree-changed 再试，不打断服务
    }
  }

  private finishSweep(vaultId: string): void {
    this.running.delete(vaultId);
    if (this.dirty.delete(vaultId) && !this.stopped) void this.sweepVaultNow(vaultId);
  }

  /** 清定时器（server 优雅关停调用）。stop 后 scheduleVault 不再排新任务，
   *  在跑的 sweep 也在下一个文件前收工。 */
  stop(): void {
    this.stopped = true;
    for (const t of this.timers.values()) clearTimeout(t);
    this.timers.clear();
    this.dirty.clear();
  }
}

/**
 * 把「库内容变了 → 排一次防抖 sweep」的接线收敛成可单测的函数。
 * server.ts 模块加载时调用；这里的单测用 EventEmitter + 临时库直接验证
 * 事件名与载荷传递，不必起整个 server（那会打开真实数据目录）。
 */
export function wireVaultSweeper(
  watcher: { on(event: string, listener: (vaultId: string) => void): unknown },
  sweeper: { scheduleVault(vaultId: string, extraDelayMs?: number): void },
): void {
  watcher.on(VAULT_TREE_CHANGED_EVENT, (vaultId: string) => sweeper.scheduleVault(vaultId));
  // 监听重臂（watch() 先关旧实例再开新的，落盘事件可能在盲窗里丢）也要巡检一次：
  // 就绪态翻转说明「信号曾经断过」，断窗里的改动没有 tree-changed 可依赖。
  watcher.on(VAULT_WATCH_STATE_CHANGED_EVENT, (vaultId: string) => sweeper.scheduleVault(vaultId));
}

/**
 * 加权 RRF 融合（检索三期切片②，拍板②）：score = Σ w/(k+rank+1)，k=60、
 * w_fts=2 : w_vec=1。数学界：0-based i 的 fts 命中得分 2/(60+i+1) ≥ vec#1 的
 * 1/61 ⟺ i ≤ 61——FTS 前 61 名严格不被任何纯语义命中挤出（L@5 结构性不劣化，
 * E2 实测 L@5=60% 不能被融合再劣化），第 62 名精确同分按 fts 侧靠前判。
 * 双榜同 hit 得分相加上浮，恰好对冲「提到压过主题」（目标页语义榜通常靠前）。
 * vec-only 条目 snip 为 null——调用方负责补（fts 表头 60 字）。
 */
export function rrfMerge(
  fts: Array<{ file_path: string; snip: string }>,
  vec: Array<{ filePath: string }>,
  k = 60,
  wFts = 2,
  wVec = 1,
): Array<{ file_path: string; snip: string | null; source: 'fts' | 'vec' | 'hybrid' }> {
  const scored = new Map<string, { score: number; ftsRank?: number; vecRank?: number; snip: string | null }>();
  fts.forEach((r, i) => {
    const e = scored.get(r.file_path) ?? { score: 0, snip: r.snip };
    e.score += wFts / (k + i + 1);
    e.ftsRank = i;
    scored.set(r.file_path, e);
  });
  vec.forEach((r, j) => {
    const e = scored.get(r.filePath) ?? { score: 0, snip: null };
    e.score += wVec / (k + j + 1);
    e.vecRank = j;
    scored.set(r.filePath, e);
  });
  return [...scored.entries()]
    .sort(([, a], [, b]) =>
      b.score - a.score
      || (a.ftsRank ?? Infinity) - (b.ftsRank ?? Infinity)
      || (a.vecRank ?? Infinity) - (b.vecRank ?? Infinity))
    .map(([file_path, e]) => ({
      file_path,
      snip: e.snip,
      source: e.ftsRank !== undefined ? (e.vecRank !== undefined ? 'hybrid' : 'fts') : 'vec',
    }));
}
