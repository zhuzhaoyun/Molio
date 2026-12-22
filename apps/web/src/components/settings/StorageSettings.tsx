import { useEffect, useState } from 'react';
import type { LegacyScan, StorageReport, StorageScope } from '@molio/contracts';
import { useI18n } from '../../i18n';
import { VoiceModelSettings } from '../VoiceModelPanel';
import { PressureMessage, size } from './StorageNotice';

type Scope = StorageScope | 'cache' | 'legacy';
type Action = Scope | 'refresh' | 'auto' | 'move' | 'scan' | 'history';

async function request<T>(url: string, options?: RequestInit): Promise<T> {
  const res = await fetch('/api/storage' + url, options);
  if (!res.ok) throw Error('Storage request failed');
  return res.json();
}

export function StorageSettings() {
  const { t, locale } = useI18n();
  const [report, setReport] = useState<StorageReport>();
  const [cache, setCache] = useState(0);
  const [working, setWorking] = useState(true);
  const [error, setError] = useState(false);
  const [freed, setFreed] = useState<number>();
  const [confirm, setConfirm] = useState<Scope>();
  const [legacy, setLegacy] = useState<LegacyScan>();
  const [selected, setSelected] = useState<string[]>([]);
  const [models, setModels] = useState(false);
  const desktop = window.__electron__?.storage;
  const migrate = window.__electron__?.moveDatabase;

  async function update(action: Action, signal?: AbortSignal) {
    setWorking(true);
    setError(false);
    setFreed(undefined);
    setConfirm(undefined);
    try {
      if (action === 'move') return await migrate?.();
      if (action === 'history') return await desktop?.showHistory();
      if (action === 'auto') {
        if (!report) return;
        setReport({ ...report, enabled: !report.enabled });
        const { enabled } = await request<{ enabled: boolean }>('/auto', {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ enabled: !report.enabled }),
        });
        setReport({ ...report, enabled });
        return;
      }
      if (action === 'scan') {
        setSelected([]);
        setLegacy(undefined);
        setLegacy(await request<LegacyScan>('/legacy'));
        return;
      }
      const cleaning = action !== 'refresh' && action !== 'cache';
      setLegacy(undefined);
      setSelected([]);
      let released = 0;
      if (desktop && (action === 'cache' || action === 'all')) {
        try {
          released = await desktop.clearCache();
        } catch {
          setError(true);
        }
      }
      const data = cleaning
        ? await request<StorageReport>(
            action === 'legacy' ? '/legacy' : action === 'all' ? '/clean' : '/clean?scope=' + action,
            {
              method: 'POST',
              headers: {
                'X-Molio-Storage': action === 'legacy' ? 'legacy' : 'clean',
                'Content-Type': 'application/json',
              },
              body: action === 'legacy' ? JSON.stringify({ tokens: selected }) : undefined,
            },
          )
        : await request<StorageReport>('', { signal });
      let httpBytes = 0;
      if (desktop) {
        try {
          httpBytes = await desktop.cacheSize();
        } catch {
          if (!signal?.aborted) setError(true);
        }
      }
      if (signal?.aborted) return;
      setCache(httpBytes);
      setReport(data);
      if (action !== 'refresh') setFreed(released + (cleaning ? (data.last?.bytes ?? 0) : 0));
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

  const free = (n: number | null) => (n === null ? t('storage.unknown') : t('storage.free', { size: size(n) }));
  const header = (
    <div className="storage-line">
      <h2 className="rt-section-title">{t('storage.title')}</h2>
      <button className="rt-btn" disabled={working} onClick={() => update('refresh')}>
        {t('storage.refresh')}
      </button>
    </div>
  );
  const status = (
    <>
      {working && <p role="status">{t('storage.working')}</p>}
      {error && (
        <p role="alert" data-testid="storage-error">
          {t('storage.error')}
        </p>
      )}
      {freed !== undefined && (
        <p role="status" data-testid="storage-freed">
          {t('storage.done', { size: size(freed) })}
        </p>
      )}
    </>
  );
  if (!report)
    return (
      <section className="settings-section storage" data-testid="storage-panel">
        {header}
        {status}
      </section>
    );
  const data = report;
  const wiki = data.vaults.reduce((total, v) => total + v.bytes, 0);
  const rows: { key: string; bytes: number; color: string; scope?: Scope; eligible?: number }[] = [
    { key: 'wikiFiles', bytes: wiki, color: '#548d80', scope: 'wiki', eligible: data.breakdown.wiki },
    { key: 'logs', bytes: data.logs, color: '#d5993e', scope: 'logs', eligible: data.breakdown.logs },
    {
      key: 'downloads',
      bytes: data.breakdown.downloads,
      color: '#8f9d50',
      scope: 'downloads',
      eligible: data.breakdown.downloads,
    },
    { key: 'cache', bytes: cache, color: '#6995c9', scope: 'cache', eligible: cache },
    { key: 'database', bytes: data.database, color: 'var(--accent)', scope: 'database' },
    { key: 'models', bytes: data.models, color: '#9274b2' },
    { key: 'runtimes', bytes: data.runtimes, color: '#b87786' },
    { key: 'recovery', bytes: data.recovery, color: '#7a8c9e' },
    { key: 'other', bytes: data.cache, color: '#98836c' },
  ];
  const total = rows.reduce((n, row) => n + row.bytes, 0);
  const reviewBytes =
    legacy?.items.reduce((n, item) => (selected.includes(item.token) ? n + item.bytes : n), 0) ?? 0;
  function confirmation(scope: Scope) {
    if (confirm !== scope) return null;
    const row = rows.find((r) => r.scope === scope);
    const message =
      scope === 'legacy'
        ? t('storage.reviewConfirm', { count: selected.length, size: size(reviewBytes) })
        : scope === 'all'
          ? t('storage.confirm')
          : scope === 'database'
            ? t('storage.organizeConfirm')
            : t('storage.categoryConfirm', { name: t('storage.' + row?.key), size: size(row?.eligible ?? 0) });
    return (
      <div className="storage-confirm">
        <p>{message}</p>
        <div className="storage-actions">
          <button
            className="rt-btn primary"
            data-testid="storage-confirm"
            disabled={working}
            onClick={() => update(scope)}
          >
            {t('storage.yes')}
          </button>
          <button className="rt-btn" onClick={() => setConfirm(undefined)}>
            {t('storage.cancel')}
          </button>
        </div>
      </div>
    );
  }

  return (
    <section className="settings-section storage" data-testid="storage-panel" aria-busy={working}>
      {header}
      {data.pressure && (
        <div className="storage-pressure" role="alert">
          <PressureMessage pressure={data.pressure} />
        </div>
      )}
      <div className="settings-choice-card">
        <div className="storage-line storage-summary">
          <div>
            <small>{t('storage.total')}</small>
            <strong data-testid="storage-total">{size(total)}</strong>
          </div>
          <div>
            <small>{t('storage.removable')}</small>
            <strong data-testid="storage-eligible">{size(data.eligible + cache)}</strong>
          </div>
          <button
            className="rt-btn primary"
            data-testid="storage-clean"
            disabled={working}
            onClick={() => setConfirm('all')}
          >
            {t('storage.clean')}
          </button>
        </div>
        <div className="storage-bar" aria-hidden="true">
          {rows.map(
            (row) =>
              row.bytes > 0 && (
                <span key={row.key} style={{ width: (100 * row.bytes) / total + '%', background: row.color }} />
              ),
          )}
        </div>
        {confirmation('all')}
        {status}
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
            {t('storage.last', {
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
        {rows.map(({ key, bytes, color, scope, eligible }) => {
          if ((key === 'cache' && !desktop) || (!bytes && ['downloads', 'other', 'recovery'].includes(key)))
            return null;
          return (
            <div className="storage-category" key={key}>
              <div className="storage-row">
                <i style={{ background: color }} />
                <span>
                  {t('storage.' + key)}
                  {eligible !== undefined && <small>{t('storage.eligible', { size: size(eligible) })}</small>}
                  {key === 'database' && <small>{t('storage.reuse', { size: size(data.reusable) })}</small>}
                </span>
                <b>{size(bytes)}</b>
                <div>
                  {scope && (
                    <button
                      className="rt-btn"
                      data-testid={'storage-clean-' + scope}
                      disabled={working || (scope === 'database' ? data.busy : !eligible)}
                      onClick={() => setConfirm(scope)}
                    >
                      {t(scope === 'database' ? 'storage.organize' : 'storage.remove')}
                    </button>
                  )}
                  {key === 'models' && window.__electron__?.voice && (
                    <button className="rt-btn" onClick={() => setModels(!models)}>
                      {t('storage.voice')}
                    </button>
                  )}
                  {key === 'recovery' && desktop && (
                    <button className="rt-btn" disabled={working} onClick={() => update('history')}>
                      {t('storage.view')}
                    </button>
                  )}
                </div>
              </div>
              {scope && confirmation(scope)}
              {key === 'models' && models && <VoiceModelSettings />}
            </div>
          );
        })}
        <p className="settings-choice-hint">{t('storage.reusable')}</p>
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
      <div className="storage-line storage-heading">
        <h3>{t('storage.wiki')}</h3>
        <button
          className="rt-btn"
          data-testid="storage-scan"
          disabled={working || data.busy}
          onClick={() => update('scan')}
        >
          {t('storage.scan')}
        </button>
      </div>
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
        {legacy && (
          <div data-testid="storage-review">
            <p>{t('storage.review', { count: legacy.items.length, size: size(legacy.retained) })}</p>
            {!!legacy.blocked && <p>{t('storage.blocked', { count: legacy.blocked })}</p>}
            {!!legacy.failed && <p role="alert">{t('storage.skipped')}</p>}
            <div className="storage-list">
              {legacy.items.map((item) => (
                <label key={item.token} className="storage-row">
                  <input
                    type="checkbox"
                    checked={selected.includes(item.token)}
                    disabled={working || (!selected.includes(item.token) && selected.length >= 1000)}
                    onChange={(e) => {
                      setConfirm(undefined);
                      setSelected(
                        e.target.checked
                          ? [...selected, item.token]
                          : selected.filter((id) => id !== item.token),
                      );
                    }}
                  />
                  <span>
                    {item.vault} · {item.file}
                    <small>{t('storage.kept', { path: item.copy })}</small>
                  </span>
                  <b>{size(item.bytes)}</b>
                </label>
              ))}
            </div>
            {!!legacy.items.length && (
              <button
                className="rt-btn"
                data-testid="storage-clean-legacy"
                disabled={!selected.length || working}
                onClick={() => setConfirm('legacy')}
              >
                {t('storage.selected', { size: size(reviewBytes) })}
              </button>
            )}
            {confirmation('legacy')}
          </div>
        )}
      </div>
    </section>
  );
}
