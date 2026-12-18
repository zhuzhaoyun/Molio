/**
 * Graph API routes — knowledge graph data for visualisation.
 *
 * 图的实际构建（扫描整库 + 解析 [[wikilinks]]）在 `core/graph-build.ts`，
 * 并且跑在 worker 线程里（core/vault-worker.ts）：整库扫描是秒级的同步操作，
 * 留在请求线程上会连带卡住文件树与聊天 SSE。
 * 这里只负责 HTTP：取 vault、过缓存、裁局部图、错误映射。
 */

import { Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import type Database from 'better-sqlite3';
import { getVault, listExternalRoots } from '../core/db.js';
import type { ExternalRootRef } from '../core/external-roots.js';
import { GraphCache } from '../core/graph-cache.js';
import { filterCachedLocalGraph } from '../core/graph-build.js';
import { buildGraphInWorker, getGraphPositions } from '../core/vault-worker.js';
import { vaultPathMissing, vaultPathMissingMessage } from '../core/knowledge.js';
import { LARGE_GRAPH_NODES, REFINE_COVERAGE, type GraphData, type GraphScope } from '@molio/contracts';

// 兼容既有导入点（测试与一次性调用都从这里拿）——实现已经搬去 core/graph-build.ts。
// 注意：这里导出的是**同步**的进程内实现；HTTP 路由走的是 worker 版本。
export { buildGraph, buildLocalGraph, filterLocalGraph, isGraphExcludedFile } from '../core/graph-build.js';

/**
 * 缓存只在「失效信号活着」的 vault 上生效：库内容变了必须有东西来告诉缓存。
 * VaultWatcher 的 tree-changed 就是那个信号，但它在**监听就绪前、以及监听失败
 * 后是不存在的**（watch() 是 fire-and-forget，失败只 warn）。没有信号还缓存，
 * 就等于把「没有信号」当成「内容没变」——图谱会停在旧数据上直到 TTL 到期。
 */
async function buildGraphCached(
  cache: GraphCache | Pick<GraphCache, 'getOrBuild'>,
  vault: { id: string; path: string },
  isCacheable: (vaultId: string) => boolean,
  externalRoots: ExternalRootRef[],
): Promise<GraphData> {
  if (!isCacheable(vault.id)) return buildGraphInWorker(vault.path, externalRoots);
  return cache.getOrBuild(vault.id, () => buildGraphInWorker(vault.path, externalRoots));
}

/**
 * @param cache 图谱缓存。默认自建一个（每个 app 实例一份）——server.ts 会把
 *   VaultWatcher 的 tree-changed 接到同一个实例上做失效；测试可注入受控实例。
 * @param isCacheable 该 vault 现在能不能吃缓存（默认总是可以）。server.ts 传
 *   VaultWatcher.isReady；测试可注入受控判定。
 */
export function graphRoutes(
  db: Database.Database,
  cache: GraphCache = new GraphCache(),
  isCacheable: (vaultId: string) => boolean = () => true,
): Hono {
  const app = new Hono();

  // 只保存有序的 Float32 坐标，不保存笔记内容和路径。桌面端换端口也能恢复。
  db.exec(`CREATE TABLE IF NOT EXISTS graph_layouts (
    vault_id TEXT NOT NULL REFERENCES vaults(id) ON DELETE CASCADE,
    fingerprint TEXT NOT NULL, positions BLOB NOT NULL,
    PRIMARY KEY (vault_id, fingerprint)
  )`);
  const layoutPath = '/:vaultId/layout/:fingerprint';
  app.use(layoutPath, async (c, next) => {
    if (!getVault(db, c.req.param('vaultId'))) return c.notFound();
    if (!/^[0-9a-f]{16}$/.test(c.req.param('fingerprint'))) return c.body(null, 400);
    c.header('Cache-Control', 'no-store');
    return next();
  });
  app.get(layoutPath, (c) => {
    const coords = db.prepare('SELECT positions FROM graph_layouts WHERE vault_id=? AND fingerprint=?')
      .pluck().get(c.req.param('vaultId'), c.req.param('fingerprint')) as Buffer | undefined;
    if (!coords) return c.body(null, 204);
    return c.body(new Uint8Array(coords), 200, { 'Content-Type': 'application/octet-stream' });
  });
  app.put(layoutPath, bodyLimit({ maxSize: 1024 * 1024 }), async (c) => {
    if (c.req.header('Content-Type') !== 'application/octet-stream') return c.body(null, 415);
    const id = c.req.param('vaultId');
    const bytes = await c.req.arrayBuffer();
    if (!bytes.byteLength || bytes.byteLength % 8 !== 0 ||
        !new Float32Array(bytes).every(n => Number.isFinite(n) && Math.abs(n) <= 1e7)) return c.body(null, 400);
    if (!getVault(db, id)) return c.notFound();
    db.transaction(() => {
      db.prepare('INSERT OR REPLACE INTO graph_layouts VALUES (?, ?, ?)')
        .run(id, c.req.param('fingerprint'), Buffer.from(bytes));
      db.prepare(`DELETE FROM graph_layouts WHERE vault_id=? AND rowid NOT IN
        (SELECT rowid FROM graph_layouts WHERE vault_id=? ORDER BY rowid DESC LIMIT 8)`).run(id, id);
    })();
    return c.body(null, 204);
  });

  // GET /api/graph/:vaultId — build graph from vault markdown files
  app.get('/:vaultId', async (c) => {
    const vault = getVault(db, c.req.param('vaultId'));
    if (!vault) {
      return c.json({ error: { code: 'NOT_FOUND', message: 'Vault not found' } }, 404);
    }
    // 文件夹已不在：与树路由同一契约——200 空图会让图谱页谎称「该知识库中没有
    // Markdown 文件」（scanTree 吞 ENOENT 的静默空库，2026-12 review Important #1）。
    if (vaultPathMissing(vault.path)) {
      return c.json({ error: { code: 'VAULT_PATH_MISSING', message: vaultPathMissingMessage(vault.path) } }, 404);
    }

    try {
      // Mounted folders contribute nodes too — the graph must match the tree.
      const graphData = await buildGraphCached(cache, vault, isCacheable, externalRefs(db, vault.id));
      if (graphData.nodes.length >= LARGE_GRAPH_NODES) return c.json(graphData);
      // H3：布局种子 best-effort 附加——worker 预跑完成且覆盖率达标才附；缺失/未达标
      // （会话头预跑未完、图刚改过、worker 刚重建）= 字段缺省 = 浏览器走现状，零回归。
      let payload: GraphData = graphData;
      try {
        const positions = await getGraphPositions(vault.path);
        if (positions && positions.length >= Math.ceil(graphData.nodes.length * REFINE_COVERAGE)) {
          payload = { ...graphData, positions };
        }
      } catch {
        // 种子通道异常不连累主响应
      }
      return c.json(payload);
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Failed to build graph';
      return c.json({ error: { code: 'INTERNAL', message } }, 500);
    }
  });

  // GET /api/graph/:vaultId/local — scoped sub-graph（file=1跳邻域 / dir=文件夹子图）
  app.get('/:vaultId/local', async (c) => {
    const vault = getVault(db, c.req.param('vaultId'));
    if (!vault) {
      return c.json({ error: { code: 'NOT_FOUND', message: 'Vault not found' } }, 404);
    }
    if (vaultPathMissing(vault.path)) {
      return c.json({ error: { code: 'VAULT_PATH_MISSING', message: vaultPathMissingMessage(vault.path) } }, 404);
    }

    const scopeType = c.req.query('scope');
    if (scopeType !== 'file' && scopeType !== 'dir') {
      return c.json(
        { error: { code: 'BAD_REQUEST', message: "query 'scope' must be 'file' or 'dir'" } },
        400,
      );
    }
    const scopePath = (c.req.query('path') ?? '').trim().replace(/\/+$/, '');
    if (!scopePath) {
      return c.json({ error: { code: 'BAD_REQUEST', message: "query 'path' is required" } }, 400);
    }
    const depthRaw = c.req.query('depth');
    let depth = 1;
    if (depthRaw != null && depthRaw !== '') {
      depth = Number(depthRaw);
      if (!Number.isInteger(depth) || depth < 1) {
        return c.json(
          { error: { code: 'BAD_REQUEST', message: "query 'depth' must be a positive integer" } },
          400,
        );
      }
      if (depth > 1) {
        return c.json(
          { error: { code: 'BAD_REQUEST', message: 'depth > 1 is not supported yet' } },
          400,
        );
      }
    }

    try {
      const scope: GraphScope =
        scopeType === 'file' ? { type: 'file', path: scopePath, depth } : { type: 'dir', path: scopePath };
      // 局部图 = 同一张全量图做一次过滤：缓存全量图，切 scope 就不用重扫整库
      const full = await buildGraphCached(cache, vault, isCacheable, externalRefs(db, vault.id));
      return c.json(filterCachedLocalGraph(full, scope));
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Failed to build local graph';
      return c.json({ error: { code: 'INTERNAL', message } }, 500);
    }
  });

  return app;
}
/** Registered external roots as scanner refs (label + canonical target). */
function externalRefs(db: Database.Database, vaultId: string): ExternalRootRef[] {
  return listExternalRoots(db, vaultId).map((r) => ({ label: r.label, target: r.target }));
}

/**
 * H3 预热器（设计 §3.1 裁定 1）：把「vault 被触碰 → 建图 + 触发 worker 预跑」提前到
 * 树请求（UI 打开知识库的第一步）。每 vaultId 每进程至多一次；错误静默（best-effort）。
 * server.ts 把它接到 knowledge 路由的 onVaultTouched 上。
 */
export function makeGraphWarmer(
  cache: GraphCache | Pick<GraphCache, 'getOrBuild'>,
  isCacheable: (vaultId: string) => boolean,
): (vault: { id: string; path: string }, externalRoots: ExternalRootRef[]) => Promise<void> {
  const done = new Set<string>();
  return async (vault, externalRoots) => {
    if (done.has(vault.id)) return;
    done.add(vault.id);
    try {
      await buildGraphCached(cache, vault, isCacheable, externalRoots);
    } catch {
      // 预热失败不打扰任何人：后续 GET 走正常建图路径
    }
  };
}
