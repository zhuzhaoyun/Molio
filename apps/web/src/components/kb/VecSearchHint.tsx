/**
 * VecSearchHint — 搜索空结果时的向量语境提示（切片③ 定稿）。只在「这次空结果
 * 能被向量未生效解释」时渲染一行（准备中 x% / 建立索引 N/M / 下载失败→重试 /
 * 未启用→开启）；就绪或真没结果时零渲染。progress 态 2s 轮询到收敛，action 态
 * 点按钮后刷新并恢复轮询。E2E（MOLIO_VEC_DISABLED=1）恒零渲染。
 */
import { useEffect, useState } from 'react';
import { api } from '../../api/client';
import { vecHintView, type VecPreloadStatusResponse } from './vecStatus';

export function VecSearchHint({ vaultId }: { vaultId: string | null }) {
  const [status, setStatus] = useState<VecPreloadStatusResponse | null>(null);
  const [nonce, setNonce] = useState(0);

  useEffect(() => {
    let alive = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const poll = async (): Promise<void> => {
      try {
        const s = await api.getVecPreloadStatus(vaultId ?? undefined);
        // 排程前查 alive：卸载后落地的 fetch 不得再排下一轮（游离轮询环）
        if (!alive) return;
        setStatus(s);
        // progress 态（下载/建索引）轮询到收敛；action/none 态停（按钮重启）
        if (vecHintView(s).kind === 'progress') timer = setTimeout(poll, 2000);
      } catch {
        if (!alive) return;
        // daemon 短暂不可达：静默 2s 重试，不弹错（提示是锦上添花）
        timer = setTimeout(poll, 2000);
      }
    };
    void poll();
    return () => {
      alive = false;
      if (timer) clearTimeout(timer);
    };
  }, [vaultId, nonce]);

  const view = status ? vecHintView(status) : null;
  if (!view || view.kind === 'none') return null;

  const act = (): void => {
    const call = view.action === 'retry' ? api.startVecPreload() : api.undismissVecPreload();
    void call.catch(() => {}).then(() => setNonce((n) => n + 1));
  };

  return (
    <p className="kb-search-vec-hint">
      {view.text}
      {view.kind === 'action' && view.action && (
        <>
          {'　'}
          <button
            type="button"
            className="kb-search-vec-btn"
            data-testid={`vec-hint-${view.action}`}
            onClick={act}
          >
            {view.action === 'retry' ? '重试' : view.action === 'skip' ? '跳过' : '开启'}
          </button>
        </>
      )}
    </p>
  );
}
