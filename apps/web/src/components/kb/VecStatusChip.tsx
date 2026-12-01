/**
 * VecStatusChip — KB 头部轻状态条（切片③）：向量模型 下载中/建索引中/就绪 三态
 * ＋失败重试/跳过。hidden 态不渲染任何 DOM（E2E 在 MOLIO_VEC_DISABLED=1 下零暴露）。
 * 轮询策略：download/index 活动态 2s；ready/failed 终态停轮询（failed 靠按钮）。
 */
import { useEffect, useState } from 'react';
import { api } from '../../api/client';
import { vecStatusView, type VecPreloadStatusResponse } from './vecStatus';

export function VecStatusChip({ vaultId }: { vaultId: string | null }) {
  const [status, setStatus] = useState<VecPreloadStatusResponse | null>(null);

  useEffect(() => {
    let alive = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const poll = async (): Promise<void> => {
      try {
        const s = await api.getVecPreloadStatus(vaultId ?? undefined);
        if (alive) setStatus(s);
        const kind = vecStatusView(s).kind;
        // 活动态继续轮询；终态（ready/failed/hidden）停——failed 靠重试按钮重启
        if (kind === 'download' || kind === 'index') timer = setTimeout(poll, 2000);
      } catch {
        // daemon 短暂不可达（重启/网络）：静默但保持 2s 重试——否则会冻结在
        // 旧态直到重挂载。不弹错：状态条是锦上添花，不能变成噪音源。
        timer = setTimeout(poll, 2000);
      }
    };
    void poll();
    return () => {
      alive = false;
      if (timer) clearTimeout(timer);
    };
  }, [vaultId]);

  const view = status ? vecStatusView(status) : null;
  if (!view || view.kind === 'hidden') return null;

  const dismiss = (): void => {
    void api.dismissVecPreload().then(() => setStatus({ state: 'dismissed' }));
  };
  const retry = (): void => {
    void api.startVecPreload().then(() => setStatus({ state: 'downloading', progress: 0 }));
  };

  return (
    <div className="vec-status-chip" data-testid="vec-status-chip" data-kind={view.kind}>
      {view.kind === 'download' && view.pct !== undefined && (
        <span className="vec-status-bar" aria-hidden="true">
          <span className="vec-status-bar-fill" style={{ width: `${view.pct}%` }} />
        </span>
      )}
      <span className="vec-status-label" title={view.detail}>
        {view.kind === 'ready' && <span className="vec-status-dot" aria-hidden="true" />}
        {view.label}
      </span>
      {(view.kind === 'download' || view.kind === 'failed') && (
        <button
          type="button"
          className="vec-status-btn"
          data-testid="vec-status-dismiss"
          onClick={dismiss}
        >
          跳过
        </button>
      )}
      {view.kind === 'failed' && (
        <button
          type="button"
          className="vec-status-btn"
          data-testid="vec-status-retry"
          onClick={retry}
        >
          重试
        </button>
      )}
    </div>
  );
}
