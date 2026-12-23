import { useEffect, useState } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';
import type { StoragePressure } from '@molio/contracts';
import { useI18n } from '../../i18n';
import { daemonFetch } from '../../api/http';

export function size(n: number) {
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  const i = Math.min(4, Math.floor(Math.log2(Math.max(1, n)) / 10));
  return `${Number((n / 1024 ** i).toFixed(2))} ${units[i]}`;
}

function severity(free: number) {
  if (free < 1024 ** 3) return 'critical';
  return free < 2 * 1024 ** 3 ? 'urgent' : 'low';
}

export function PressureMessage({ pressure }: { pressure: StoragePressure }) {
  const { t } = useI18n();
  return (
    <div>
      <strong>{t('storage.' + severity(pressure.free))}</strong>
      <small>
        {pressure.path} · {t('storage.free', { size: size(pressure.free) })}
      </small>
    </div>
  );
}

export function StorageNotice() {
  const { t } = useI18n();
  const navigate = useNavigate();
  const { pathname, search } = useLocation();
  const [pressure, setPressure] = useState<StoragePressure | null>(null);
  const inPanel = pathname === '/settings' && new URLSearchParams(search).get('tab') === 'storage';
  useEffect(() => {
    if (inPanel) {
      setPressure(null);
      return;
    }
    const controller = new AbortController();
    let pending = false;
    async function check() {
      if (pending) return;
      pending = true;
      try {
        const res = await daemonFetch('/api/storage/pressure', { signal: controller.signal });
        if (!res.ok) return;
        const disk: StoragePressure | null = await res.json();
        if (controller.signal.aborted) return;
        const mutedUntil = Number(sessionStorage.getItem('molio.storage.snooze.' + severity(disk?.free ?? 0)));
        setPressure(disk && disk.free < 5 * 1024 ** 3 && mutedUntil <= Date.now() ? disk : null);
      } catch {
        /* Other screens remain usable when the daemon is restarting. */
      } finally {
        pending = false;
      }
    }
    void check();
    const timer = setInterval(check, 15 * 60_000);
    return () => {
      clearInterval(timer);
      controller.abort();
    };
  }, [inPanel]);
  if (!pressure || inPanel) return null;
  const level = severity(pressure.free);
  function dismiss() {
    setPressure(null);
    sessionStorage.setItem(
      'molio.storage.snooze.' + level,
      String(Date.now() + (level === 'low' ? 24 : 1) * 3600000),
    );
  }
  return (
    <aside
      data-testid="storage-notice"
      className="storage-notice"
      data-level={level}
      role={level === 'low' ? 'status' : 'alert'}
    >
      <PressureMessage pressure={pressure} />
      <div className="storage-actions">
        <button className="rt-btn primary" onClick={() => navigate('/settings?tab=storage')}>
          {t('storage.manage')}
        </button>
        <button className="rt-btn" onClick={dismiss}>
          {t('storage.later')}
        </button>
      </div>
    </aside>
  );
}
