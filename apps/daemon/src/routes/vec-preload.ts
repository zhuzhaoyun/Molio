/**
 * /api/vec-preload 路由——向量模型预载的状态观测与用户动作（切片③）。
 *
 * GET  /api/vec-preload/status?vaultId=<id> → 模型级状态＋该库索引态
 * POST /api/vec-preload/start               → 手动重试（failed/重入），disabled 时 409
 * POST /api/vec-preload/dismiss             → 跳过（持久化，跳过=纯字面）
 * POST /api/vec-preload/undismiss           → 重新开启（触发自启）
 *
 * 薄壳原则：全部行为在 core/vec-preload.ts（状态机单测钉行为，路由只钉形状）。
 */
import { Hono } from 'hono';
import type { SqliteDb } from '../core/db.js';
import { getVecPreload } from '../core/vec-preload.js';
import { getVecBuildProgress } from '../core/vault-vec.js';

/** 单库向量索引态：building（有在途构建）/done（有向量行）/pending（未建）。 */
function indexState(
  db: SqliteDb, vaultId: string,
): { state: 'building' | 'done' | 'pending'; processed?: number; indexed?: number; total?: number | null } {
  const p = getVecBuildProgress(db, vaultId);
  if (p?.active) {
    // 分母=层 1 已知文件数（vault_files_state，切片③ Ruling：计划误写 vault_files，
    // 真表无此名）；层 1 还没建过（count=0）→ total 置 null，UI 只显 N。
    const row = db.prepare('SELECT COUNT(*) AS n FROM vault_files_state WHERE vault_id = ?').get(vaultId) as { n: number };
    return { state: 'building', processed: p.processed, indexed: p.indexed, total: row.n > 0 ? row.n : null };
  }
  if (db.prepare('SELECT 1 FROM vault_files_vec WHERE vault_id = ? LIMIT 1').get(vaultId)) {
    return { state: 'done' };
  }
  return { state: 'pending' };
}

export function vecPreloadRoutes(db: SqliteDb): Hono {
  const app = new Hono();

  app.get('/status', (c) => {
    const vaultId = c.req.query('vaultId');
    const base = getVecPreload().status();
    return c.json({ ...base, index: vaultId ? indexState(db, vaultId) : undefined });
  });

  app.post('/start', (c) => {
    if (process.env.MOLIO_VEC_DISABLED === '1') {
      return c.json({ error: '向量层已被环境变量关闭（MOLIO_VEC_DISABLED=1）' }, 409);
    }
    getVecPreload().start();
    return c.json({ ok: true }, 202);
  });

  app.post('/dismiss', (c) => {
    getVecPreload().dismiss();
    return c.json({ ok: true });
  });

  app.post('/undismiss', (c) => {
    getVecPreload().undismiss();
    return c.json({ ok: true });
  });

  return app;
}
