/**
 * vec-smoke 纯逻辑（切片④）：daemon /api/vec-preload/status JSON → 冒烟阶段判定。
 * IO 编排在 scripts/vec-smoke.mjs；这里只做映射，可单测（test/vec-smoke-lib.test.js）。
 *
 * 文案红线：全「向量」词族，不出现「语义」二字（续篇发布前）。
 */

/**
 * @param {{state?: string, progress?: number, error?: string,
 *          index?: {state?: string, processed?: number, total?: number | null}}} status
 * @returns {{phase: 'failed'|'disabled'|'dismissed'|'waiting'|'downloading'|'index-pending'|'indexing'|'index-empty'|'ready',
 *            detail?: string}}
 */
export function vecSmokeVerdict(status) {
  if (!status || typeof status !== 'object') return { phase: 'waiting' };
  switch (status.state) {
    case 'failed':
      return { phase: 'failed', detail: status.error };
    case 'disabled':
      return { phase: 'disabled' };
    case 'dismissed':
      return { phase: 'dismissed' };
    case 'idle':
      return { phase: 'waiting' };
    case 'downloading':
      return status.progress !== undefined
        ? { phase: 'downloading', detail: `${Math.round(status.progress)}%` }
        : { phase: 'downloading' };
    case 'ready': {
      const idx = status.index;
      if (!idx || idx.state === 'pending') return { phase: 'index-pending' };
      if (idx.state === 'building') {
        const total = idx.total !== undefined && idx.total !== null ? String(idx.total) : '?';
        return { phase: 'indexing', detail: `${idx.processed ?? 0}/${total}` };
      }
      // done
      return (idx.processed ?? 0) >= 1
        ? { phase: 'ready' }
        : { phase: 'index-empty' };
    }
    default:
      return { phase: 'waiting' };
  }
}

/** 模型就绪谓词（下载/校验完成） */
export function sleepReady(status) {
  return !!status && status.state === 'ready';
}

/** 索引完成谓词：done 且至少 1 篇被索引（0 篇＝样例库没进来，不算通过） */
export function indexDone(status) {
  return (
    !!status &&
    status.state === 'ready' &&
    !!status.index &&
    status.index.state === 'done' &&
    (status.index.processed ?? 0) >= 1
  );
}
