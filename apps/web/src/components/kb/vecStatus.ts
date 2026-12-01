/**
 * 向量预载状态 → UI 形态的纯映射（切片③）。组件只轮询与渲染，逻辑在此可单测。
 * 文案红线：全「向量」词族——续篇发布前任何位置不出现「语义」二字（拍板 2026-12-01）。
 */

export interface VecIndexState {
  state: 'building' | 'done' | 'pending';
  processed?: number;
  indexed?: number;
  total?: number | null;
}

export interface VecPreloadStatusResponse {
  state: 'disabled' | 'dismissed' | 'idle' | 'downloading' | 'failed' | 'ready';
  progress?: number;
  message?: string;
  error?: string;
  index?: VecIndexState;
}

export interface VecStatusView {
  kind: 'hidden' | 'download' | 'index' | 'ready' | 'failed';
  label: string;
  /** 0–100，仅 download 态 */
  pct?: number;
  /** 次要说明（下载文件名 / 失败原因） */
  detail?: string;
}

export function vecStatusView(s: VecPreloadStatusResponse): VecStatusView {
  // disabled（E2E/逃生门）、dismissed（用户跳过）、idle（自启前的瞬时态）一律
  // 不渲染——idle 渲染会在每次自启前闪一下，没有信息量。
  if (s.state === 'disabled' || s.state === 'dismissed' || s.state === 'idle') {
    return { kind: 'hidden', label: '' };
  }
  if (s.state === 'downloading') {
    return {
      kind: 'download',
      label: '向量模型下载中',
      pct: s.progress !== undefined ? Math.round(s.progress) : undefined,
      detail: s.message,
    };
  }
  if (s.state === 'failed') {
    return { kind: 'failed', label: '向量模型下载失败', detail: s.error };
  }
  // ready：建索引进度中 → index；否则静默小标
  if (s.index?.state === 'building') {
    const n = s.index.processed ?? 0;
    const label = s.index.total != null ? `建向量索引中 ${n}/${s.index.total}` : `建向量索引中 ${n}`;
    return { kind: 'index', label };
  }
  return { kind: 'ready', label: '向量检索就绪' };
}
