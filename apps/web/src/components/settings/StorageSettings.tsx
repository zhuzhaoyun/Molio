import { useEffect, useState } from 'react';
import type { StorageReport } from '@molio/contracts';
import { useI18n } from '../../i18n';

function size(n: number) {
  const units = ['B', 'KiB', 'MiB', 'GiB', 'TiB'];
  const i = Math.min(4, Math.floor(Math.log2(Math.max(1, n)) / 10));
  return `${Number((n / 1024 ** i).toFixed(2))} ${units[i]}`;
}

export function StorageSettings() {
  const { t, locale } = useI18n();
  const [report, setReport] = useState<StorageReport>();
  const [working, setWorking] = useState(true);
  const [error, setError] = useState(false);
  const [cleaned, setCleaned] = useState(false);
  const [confirm, setConfirm] = useState(false);
  const migrate = window.__electron__?.moveDatabase;

  async function update(action: 'refresh' | 'clean' | 'auto' | 'move', signal?: AbortSignal) {
    setWorking(true);
    setError(false);
    setCleaned(false);
    setConfirm(false);
    try {
      if (action === 'move') {
        await migrate?.();
        return;
      }
      if (action === 'auto' && report) {
        setReport({ ...report, enabled: !report.enabled });
        const res = await fetch('/api/storage/auto', {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ enabled: !report?.enabled }),
        });
        if (!res.ok) throw Error();
        const { enabled } = await res.json();
        setReport((prev) => prev && { ...prev, enabled });
        return;
      }
      const res =
        action === 'clean'
          ? await fetch('/api/storage/clean', { method: 'POST', headers: { 'X-Molio-Storage': 'clean' } })
          : await fetch('/api/storage', { signal });
      if (!res.ok) throw Error();
      setReport(await res.json());
      setCleaned(action === 'clean');
    } catch {
      if (action === 'auto') setReport(report);
      if (!signal?.aborted) setError(true);
    } finally {
      if (!signal?.aborted) setWorking(false);
    }
  }

  useEffect(() => {
    const controller = new AbortController();
    void update('refresh', controller.signal);
    return () => controller.abort();
  }, []);

  const data = report;
  const keys = ['database', 'logs', 'models', 'runtimes', 'recovery', 'cache'] as const;
  const free = (n: number | null) => (n === null ? t('storage.unknown') : t('storage.free', { size: size(n) }));
  const low =
    data && [data.free, ...data.vaults.map((v) => v.free)].some((n) => n !== null && n < 5 * 1024 ** 3);
  return (
    <section className="settings-section storage" data-testid="storage-panel" aria-busy={working}>
      <div className="storage-line">
        <h2 className="rt-section-title">{t('storage.title')}</h2>
        <button className="rt-btn" disabled={working} onClick={() => update('refresh')}>
          {t('storage.refresh')}
        </button>
      </div>
      {working && <p role="status">{t('storage.working')}</p>}
      {error && <p role="alert">{t('storage.error')}</p>}
      {data && (
        <>
          {low && <p role="alert">{t('storage.low')}</p>}
          <div className="settings-choice-card">
            <div className="storage-line">
              <strong>{t('storage.eligible', { size: size(data.eligible) })}</strong>
              <button
                className="rt-btn primary"
                data-testid="storage-clean"
                disabled={working}
                onClick={() => setConfirm(true)}
              >
                {t('storage.clean')}
              </button>
            </div>
            {confirm && (
              <div className="storage-confirm">
                <p>{t('storage.confirm')}</p>
                <button
                  className="rt-btn primary"
                  data-testid="storage-confirm"
                  onClick={() => update('clean')}
                >
                  {t('storage.yes')}
                </button>
                <button className="rt-btn" onClick={() => setConfirm(false)}>
                  {t('storage.cancel')}
                </button>
              </div>
            )}
            <label className="storage-line">
              {t('storage.auto')}
              <input
                type="checkbox"
                data-testid="storage-auto"
                checked={data.enabled}
                disabled={working}
                onChange={() => update('auto')}
              />
            </label>
            <p className="settings-choice-hint">{t('storage.policy')}</p>
            {data.last && (
              <p className="settings-choice-hint" role="status" data-testid="storage-last">
                {t(cleaned ? 'storage.done' : 'storage.last', {
                  date: new Date(data.last.at).toLocaleString(locale),
                  size: size(data.last.bytes),
                  total: size(data.last.total),
                })}
              </p>
            )}
            {data.busy && <p>{t('storage.busy')}</p>}
            {(data.skipped > 0 || !!data.last?.failed) && <p role="alert">{t('storage.skipped')}</p>}
            {data.pending > 0 && <p>{t('storage.pending', { count: data.pending })}</p>}
          </div>
          <h3>{t('storage.app')}</h3>
          <div className="settings-choice-card">
            {keys.map((k) => (
              <div key={k} className="storage-line">
                <span>{t('storage.' + k)}</span>
                <b>{size(data[k])}</b>
              </div>
            ))}
            <p className="settings-choice-hint">{t('storage.reusable', { size: size(data.reusable) })}</p>
            <div className="storage-line">
              <span>
                {data.dataDir} · {free(data.free)}
              </span>
              {migrate && (
                <button className="rt-btn" disabled={working || data.busy} onClick={() => update('move')}>
                  {t('storage.move')}
                </button>
              )}
            </div>
          </div>
          <h3>{t('storage.wiki')}</h3>
          <div className="settings-choice-card">
            {data.vaults.map((v) => (
              <div className="storage-line" key={v.id}>
                <span>
                  {v.name}
                  <small>
                    {v.path} · {free(v.free)}
                  </small>
                </span>
                <b>{size(v.bytes)}</b>
              </div>
            ))}
            <p className="settings-choice-hint">{t('storage.legacy')}</p>
          </div>
        </>
      )}
    </section>
  );
}
