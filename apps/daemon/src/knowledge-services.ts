import type Database from 'better-sqlite3';
import { VaultWatcher, VAULT_TREE_CHANGED_EVENT, VAULT_WATCH_STATE_CHANGED_EVENT } from './core/vault-watcher.js';
import { VaultIndexSweeper, wireVaultSweeper } from './core/vault-search.js';
import { ensureVecIndexed, getSharedEmbedder, queueVaultVecBuild, type Embedder } from './core/vault-vec.js';
import { isVecDisabled } from './core/vec-preload.js';
import { GraphCache } from './core/graph-cache.js';
import { TreeCache } from './core/tree-cache.js';

/**
 * sweeper 的向量保鲜适配（切片③ 提为可测工厂）：每次调用动态查闸——
 * MOLIO_VEC_DISABLED（E2E/逃生门）或用户 dismissed 都即时生效（原先只在接线时
 * 求值一次，dismiss 后 sweeper 仍会继续嵌入）；构建过串行队列，与搜索侧
 * bootstrap、预载链互不并发（onnxruntime CPU 线程不让多库抢）。
 */
export function makeVecWarmupAdapter(
  db: Database.Database,
  deps: { getEmbedder?: () => Embedder } = {},
): (vaultId: string, vaultPath: string, shouldStop: () => boolean) => Promise<void> {
  const getEmbedder = deps.getEmbedder ?? getSharedEmbedder;
  return (vaultId, vaultPath, shouldStop) => {
    if (isVecDisabled()) return Promise.resolve();
    return queueVaultVecBuild(db, vaultId, () => ensureVecIndexed(db, vaultId, vaultPath, getEmbedder(), { shouldStop }));
  };
}

export function createKnowledgeServices(db: Database.Database) {
  const vaultWatcher = new VaultWatcher(db);
  // 检索 P0 层1：vault 文件索引新鲜度巡检。tree-changed（agent/外部落盘）防抖增量
  // 重建；启动时对已挂载 vault 各排一次，补齐停机期间的外部改动。
  // 切片②：对「已语义化」的库随 sweep 保鲜重嵌（fire-and-forget，见 sweeper 注释）；
  // 闸在 adapter 内动态求值（切片③）：MOLIO_VEC_DISABLED=1 与 dismissed 都即时生效。
  const vaultIndexSweeper = new VaultIndexSweeper(db, { vecWarmup: makeVecWarmupAdapter(db) });
  // 两路事件（tree-changed ＋ 监听重臂）都排防抖 sweep，接线收敛进 wireVaultSweeper 以便单测。
  wireVaultSweeper(vaultWatcher, vaultIndexSweeper);
  vaultIndexSweeper.scheduleAll();
  // 图谱全量结果按 vault 缓存：buildGraph 是同步整库扫描（实测移动盘大库 5.2s，
  // 期间阻塞整个 daemon），而打开图谱 / 每次切 scope 都在调它。
  // 失效同样挂在 tree-changed 上——与上面的 FTS 巡检共用「库内容变了」这一个信号。
  const graphCache = new GraphCache();
  vaultWatcher.on(VAULT_TREE_CHANGED_EVENT, (vaultId: string) => graphCache.invalidate(vaultId));
  // 监听就绪/失活也要清：watch() 是 fire-and-forget，扫描完成前（以及监听失败后）
  // 落盘的变化根本没有事件——那个空窗里算出来的图不能留在缓存里当真相。
  vaultWatcher.on(VAULT_WATCH_STATE_CHANGED_EVENT, (vaultId: string) => graphCache.invalidate(vaultId));
  // 文件树同病同药：GET /vaults/:id/tree 每次同步重扫整棵目录树（移动盘大库几秒），
  // 打开知识库 / 切库 / 聚焦都在调它。失效与图谱缓存完全同构——tree-changed +
  // 就绪态翻转；API 写路径的就地失效在 routes/knowledge.ts 的各写 handler 里。
  const treeCache = new TreeCache();
  vaultWatcher.on(VAULT_TREE_CHANGED_EVENT, (vaultId: string) => treeCache.invalidate(vaultId));
  vaultWatcher.on(VAULT_WATCH_STATE_CHANGED_EVENT, (vaultId: string) => treeCache.invalidate(vaultId));
  return { vaultWatcher, vaultIndexSweeper, graphCache, treeCache };
}
