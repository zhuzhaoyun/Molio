/**
 * 向量状态 → 搜索空结果提示的纯映射（切片③ 定稿：状态进体检面板，搜索空态
 * 给一句语境提示，KB 头部零常驻）。组件只轮询与渲染，逻辑在此可单测。
 * 文案红线：全「向量」词族——任何文案不出现「语义」二字（续篇发布前）。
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

export interface VecHintView {
  kind: 'none' | 'progress' | 'action';
  text: string;
  /** retry=重试下载；enable=重新开启；skip=跳过（下载中语境里提供） */
  action?: 'retry' | 'enable' | 'skip';
}

/**
 * 空结果时的语境提示映射。原则：只在「向量未生效能解释这次空结果」时出现——
 * 就绪/关闸/idle（自启前瞬态）一律不打扰；这行字回答的是用户此刻的问题：
 * 「为什么搜不到」。
 */
export function vecHintView(s: VecPreloadStatusResponse): VecHintView {
  if (s.state === 'downloading') {
    const pct = s.progress !== undefined ? `（${Math.round(s.progress)}%）` : '';
    return { kind: 'progress', text: `向量检索准备中${pct}，完成后可按意思匹配`, action: 'skip' };
  }
  if (s.state === 'failed') {
    return { kind: 'action', text: '向量模型下载失败', action: 'retry' };
  }
  if (s.state === 'dismissed') {
    return { kind: 'action', text: '向量检索未启用（当前仅字面匹配）', action: 'enable' };
  }
  if (s.state === 'ready' && s.index?.state === 'building') {
    const n = s.index.processed ?? 0;
    const total = s.index.total != null ? `/${s.index.total}` : '';
    return { kind: 'progress', text: `向量索引建立中 ${n}${total}，稍后再试` };
  }
  // ready+done / disabled / idle：真没有结果，或还没到该说话的时机
  return { kind: 'none', text: '' };
}
