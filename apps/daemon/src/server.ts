import { Hono } from 'hono';
import { cors } from 'hono/cors';
import type Database from 'better-sqlite3';
import { StorageCleanupService } from './core/storage/service.js';
import { storageRoutes } from './routes/storage.js';
import { RunManager } from './core/RunManager.js';
import { openDatabase, closeDatabase } from './core/db.js';
import { agentsRoutes } from './routes/agents.js';
import { runsRoutes } from './routes/runs.js';
import { eventsRoutes } from './routes/events.js';
import { toolResultRoutes } from './routes/tool-result.js';
import { configRoutes } from './routes/config.js';
import { skillsRoutes } from './routes/skills.js';
import { conversationRoutes } from './routes/conversations.js';
import { projectRoutes } from './routes/projects.js';
import { knowledgeRoutes } from './routes/knowledge.js';
import { publishRoutes, cleanupAllBridges } from './routes/publish.js';
import { proxyRoutes } from './routes/proxy.js';
import { graphRoutes, makeGraphWarmer } from './routes/graph.js';
import { weixinRoutes } from './routes/weixin.js';
import { feishuRoutes } from './routes/feishu.js';
import { maintenanceRoutes } from './routes/maintenance.js';
import { quizRoutes } from './routes/quiz.js';
import { authRoutes } from './routes/auth.js';
import { marketRoutes } from './routes/market.js';
import { diagnosticsRoutes } from './routes/diagnostics.js';
import { createDiagnosticsDeps } from './core/diagnostics/run-diagnostics.js';
import { createStaticFileMiddleware } from './static-files.js';
import { AuthClient } from './core/auth/auth-client.js';
import { WeixinService } from './core/weixin/service.js';
import { FeishuService } from './core/feishu/service.js';
import { ConversationService } from './core/conversations/service.js';
import { listExternalRoots } from './core/db.js';
import { createKnowledgeServices } from './knowledge-services.js';
import { createVecSide, ensureVecIndexed, getSharedEmbedder, queueVaultVecBuild } from './core/vault-vec.js';
import { initVecPreload, isVecDisabled } from './core/vec-preload.js';
import { vecPreloadRoutes } from './routes/vec-preload.js';
import { disposeVaultWorkers } from './core/vault-worker.js';
import { createPreloadManager } from './core/preload-manager.js';
import { preloadRoutes } from './routes/preload.js';
import { loadAccessConfig } from './core/access/config.js';
import { createSessionStore } from './core/access/sessions.js';
import { createAccessGuard } from './core/access/guard.js';
import { accessRoutes } from './routes/access.js';

// Validate before constructing services or opening application data.
export const accessConfig = loadAccessConfig(process.env);
export const runManager = new RunManager();
export const db: Database.Database = openDatabase();
export const storage = new StorageCleanupService(db, runManager);
export const adminSessions = accessConfig.mode === 'server'
  ? createSessionStore(db, { credential: JSON.stringify([accessConfig.username, accessConfig.passwordHash]) })
  : null;
export const conversationService = new ConversationService(db);
export const weixinService = new WeixinService(runManager, conversationService, db);
export const feishuService = new FeishuService(runManager, conversationService, db);
export const { vaultWatcher, vaultIndexSweeper, graphCache, treeCache } = createKnowledgeServices(db);
// 切片③：向量模型预载链接线——下载完成后逐库 bootstrap（过串行队列，与 sweeper/
// 搜索 bootstrap 互不并发）；重试前复位嵌入器降级标记。
initVecPreload({
  listVaults: () => db.prepare('SELECT id, path FROM vaults').all() as Array<{ id: string; path: string }>,
  ensureIndex: (vaultId, vaultPath) =>
    queueVaultVecBuild(db, vaultId, () => ensureVecIndexed(db, vaultId, vaultPath, getSharedEmbedder(), {})),
  __resetEmbedder: () => getSharedEmbedder().resetFailed(),
});
export const preloadManager = createPreloadManager();
// 云端认证 client（懒读 MOLIO_AUTH_URL，未设置时回落内置官方地址
// DEFAULT_AUTH_URL；显式空白才算未配置 → 登录端点回 503）。
// 启动恢复（restoreSession）由 index.ts 在 listen 之后异步触发，不阻塞启动。
export const authClient = new AuthClient();

export const app = new Hono();

app.use('*', createAccessGuard(accessConfig, adminSessions));

// CORS — allow Vite dev server, daemon itself, and Electron dev
app.use('*', cors({
  origin: (origin) => {
    if (!origin) return origin;
    if (accessConfig.mode === 'server') return origin === accessConfig.publicOrigin ? origin : undefined;
    try {
      const url = new URL(origin);
      if ((url.hostname === 'localhost' || url.hostname === '127.0.0.1') && url.protocol === 'http:') {
        return origin;
      }
    } catch { /* ignore */ }
    return undefined;
  },
  credentials: accessConfig.mode === 'server',
}));

app.route('/api/access', accessRoutes(accessConfig, adminSessions));

// Health check — includes process metrics so the desktop shell can bridge
// daemon memory data to ARMS (the daemon has no ARMS SDK of its own).
app.get('/api/health', (c) => {
  if (accessConfig.mode === 'server') return c.json({ status: 'ok' as const });
  const mem = process.memoryUsage();
  return c.json({
    status: 'ok' as const,
    version: '0.1.0',
    memory: {
      rss: mem.rss,
      heapTotal: mem.heapTotal,
      heapUsed: mem.heapUsed,
      external: mem.external,
      arrayBuffers: mem.arrayBuffers,
    },
    activeRuns: runManager.getActiveRunCount(),
    uptime: Math.floor(process.uptime()),
  });
});

// Graceful shutdown endpoint — called by the desktop shell before quitting
// so we can flush in-flight assistant replies to the database.
app.post('/api/shutdown', async (c) => {
  console.log('Shutdown requested by desktop shell, flushing active runs...');
  storage.stop();
  cleanupAllBridges();
  weixinService.stop();
  await feishuService.stop();
  void vaultWatcher.stop();
  vaultIndexSweeper.stop();
  disposeVaultWorkers();
  runManager.cancelAll('shutdown:desktop-request');
  closeDatabase();
  // Give the HTTP response a chance to be sent before exiting
  setTimeout(() => process.exit(0), 100);
  return c.body(null, 204);
});


// Routes
app.route('/api/storage', storageRoutes(storage, authClient));
app.route('/api/agents', agentsRoutes(runManager));
app.route('/api/runs', runsRoutes(db, runManager, conversationService));
app.route('/api/runs', eventsRoutes(runManager));
app.route('/api/runs', toolResultRoutes(runManager));
app.route('/api/config', configRoutes({
  // Agent env overrides (CLAUDE_BIN etc.) change binary resolution — drop the
  // detection cache so GET /api/agents re-probes instead of serving stale data.
  onConfigChanged: () => runManager.invalidateAgentCache(),
}));
app.route('/api/skills', skillsRoutes(db, runManager));
app.route('/api/conversations', conversationRoutes(db, runManager, conversationService));
app.route('/api/projects', projectRoutes(db));
// H3：树请求 = vault 被触碰 → 延后空闲时提前建图 + worker 布局预跑（切库关键路径先让给树与正文读取）
const graphWarmer = makeGraphWarmer(graphCache, (vaultId) => vaultWatcher.isReady(vaultId));
let graphWarmTimer: ReturnType<typeof setTimeout> | null = null;
app.route(
  '/api/knowledge',
  knowledgeRoutes(db, vaultWatcher, treeCache, (vaultId) => vaultWatcher.isReady(vaultId), (vault) => {
    if (graphWarmTimer) clearTimeout(graphWarmTimer);
    graphWarmTimer = setTimeout(() => {
      graphWarmTimer = null;
      void graphWarmer(vault, listExternalRoots(db, vault.id).map((r) => ({ label: r.label, target: r.target })));
    }, 1500);
    graphWarmTimer.unref?.();
  },
  // 切片② 逃生门＋切片③ 动态闸：MOLIO_VEC_DISABLED=1 时全链路回到纯字面（响应无
  // source 字段，行为与合并前逐字节一致）；用户 dismissed 同样即时生效（每请求求值，
  // 不再是接线时一次性的 ternary）。
  (vaultId, vaultPath) => isVecDisabled() ? undefined : createVecSide(db, vaultId, vaultPath, getSharedEmbedder())),
);
app.route('/api/publish', publishRoutes());
app.route('/api/proxy', proxyRoutes());
app.route('/api/graph', graphRoutes(db, graphCache, (vaultId) => vaultWatcher.isReady(vaultId)));
app.route('/api/weixin', weixinRoutes(weixinService));
app.route('/api/feishu', feishuRoutes(feishuService));
app.route('/api/preload', preloadRoutes(preloadManager));
app.route('/api/vec-preload', vecPreloadRoutes(db));
app.route('/api/maintenance', maintenanceRoutes(db));
app.route('/api/quiz', quizRoutes(db));
app.route('/api/auth', authRoutes(authClient));
app.route('/api/market', marketRoutes(db, authClient));
app.route('/api/diagnostics', diagnosticsRoutes(createDiagnosticsDeps({ db, runManager })));

// NOTE: service startup (weixin/feishu start, vaultWatcher.start, default-vault
// provisioning) deliberately does NOT live here anymore. Module-level side
// effects ran before `listen`, lengthening the cold-start path the desktop
// shell gates on ("listening on" line). index.ts now starts them in the listen
// callback / deferred chores — keep this module import-light and side-effect
// free (construction only).

// Static file serving (production / desktop mode)
const staticDir = process.env['MOLIO_STATIC_DIR'];

if (staticDir) {
  // Serve static files with custom middleware (see static-files.ts for the
  // cache policy: index.html is always revalidated via Cache-Control: no-cache)
  app.use('/*', createStaticFileMiddleware(staticDir));
}

// Graceful shutdown
function gracefulShutdown(): void {
  if (graphWarmTimer) {
    clearTimeout(graphWarmTimer);
    graphWarmTimer = null;
  }
  storage.stop();
  cleanupAllBridges();
  weixinService.stop();
  void vaultWatcher.stop();
  vaultIndexSweeper.stop();
  disposeVaultWorkers();
  runManager.cancelAll('shutdown:graceful');
  // Kill any in-progress preload subprocess trees so we don't orphan detached
  // pip/npm children (they'd keep downloading after the daemon is gone).
  preloadManager.stopAll();
  // Feishu stop() is async (WSClient teardown); chain DB close + exit AFTER
  // it resolves so we don't close the SQLite handle while a WS callback is
  // mid-write. WeixinService.stop() is still sync (polling-based, no async
  // teardown), so it's safe to call before the await.
  void feishuService.stop().finally(() => {
    closeDatabase();
    process.exit(0);
  });
}

process.on('SIGINT', gracefulShutdown);
process.on('SIGTERM', gracefulShutdown);
