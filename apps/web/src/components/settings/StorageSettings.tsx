import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import type { LegacyScan, StorageReport, StorageScope, StorageReceipt, VaultStorage } from '@molio/contracts';
import { useI18n } from '../../i18n';
import { daemonFetch } from '../../api/http';
import { RefreshIcon } from '../icons';
import { PressureMessage, size } from './StorageNotice';

type Scope = StorageScope | 'cache' | 'legacy' | VaultStorage;
type Action = Scope | 'refresh' | 'auto' | 'move' | 'scan' | 'history';

type Receipt = Omit<StorageReceipt, 'total'>;
const labels = {
  wiki: 'wikiFiles',
  logs: 'logs',
  downloads: 'downloads',
  cache: 'cache',
  database: 'database',
  legacy: 'oldCopies',
} as const;

// Native cache bytes are measured by Electron. Keep the combined receipt on
// this device, keyed by the service operation so refresh never counts it twice.
function receipts(data: StorageReport, native?: Receipt) {
  const key = 'molio.storage.receipts:' + data.dataDir;
  const recent = new Map<string, Receipt>(data.history.map((row) => [row.id, row]));
  try {
    const stored: Receipt[] = JSON.parse(localStorage.getItem(key) ?? '[]');
    for (const row of stored)
      if (row?.id && row.details && Number.isSafeInteger(row.bytes)) recent.set(row.id, row);
    if (native) localStorage.setItem(key, JSON.stringify([native, ...stored].slice(0, 10)));
  } catch {
    /* Storage can be unavailable on a full disk. */
  }
  if (native) recent.set(native.id, native);
  return [...recent.values()].sort((a, b) => b.at - a.at).slice(0, 10);
}

function errorMessage(error: unknown) {
  if (error instanceof Error && error.message.includes('STORAGE_AUDIT_UNAVAILABLE'))
    return 'storage.auditError';
  return error instanceof Error && error.message === 'stale' ? 'storage.stale' : 'storage.error';
}

async function request<T>(url: string, options?: RequestInit): Promise<T> {
  const res = await daemonFetch('/api/storage' + url, options);
  if (res.status === 409) throw Error('stale');
  if (res.status === 507) throw Error('STORAGE_AUDIT_UNAVAILABLE');
  if (!res.ok) throw Error('Storage request failed');
  return res.json();
}

export function StorageSettings() {
  const { t, locale } = useI18n();
  const [report, setReport] = useState<StorageReport>();
  const [cache, setCache] = useState(0);
  const [working, setWorking] = useState(true);
  const [error, setError] = useState('');
  const [freed, setFreed] = useState<Receipt>();
  const [history, setHistory] = useState<Receipt[]>([]);
  const [confirm, setConfirm] = useState<Scope>();
  const [legacy, setLegacy] = useState<LegacyScan>();
  const [selected, setSelected] = useState<string[]>([]);
  const [models, setModels] = useState(false);
  const desktop = window.__electron__?.storage;
  const migrate = window.__electron__?.moveDatabase;

  async function update(action: Action, signal?: AbortSignal) {
    setWorking(true);
    setError('');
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
      const cleaning = action !== 'refresh' && action !== 'cache' && (action !== 'all' || !!report?.eligible);
      const query = typeof action === 'object' ? 'vault&vaultId=' + encodeURIComponent(action.id) : action;
      setLegacy(undefined);
      setSelected([]);
      const data = cleaning
        ? await request<StorageReport>(action === 'legacy' ? '/legacy' : '/clean?scope=' + query, {
            method: 'POST',
            headers: {
              'X-Molio-Storage': action === 'legacy' ? 'legacy' : 'clean',
              'X-Molio-Preview': report?.preview ?? '',
              'Content-Type': 'application/json',
            },
            body: action === 'legacy' ? JSON.stringify({ tokens: selected }) : undefined,
          })
        : await request<StorageReport>('', { signal });
      let result: Receipt | undefined = cleaning ? (data.last ?? undefined) : undefined;
      let native: Receipt | undefined;
      if (desktop && cache > 0 && (action === 'cache' || action === 'all')) {
        try {
          const receiptId = result?.id ?? crypto.randomUUID();
          const released = await desktop.clearCache(receiptId);
          native = {
            ...result,
            id: receiptId,
            at: result?.at ?? Date.now(),
            manual: true,
            bytes: (result?.bytes ?? 0) + released,
            failed: result?.failed ?? 0,
            details: { ...result?.details, cache: released },
          };
          result = native;
        } catch (e) {
          setError(errorMessage(e));
        }
      }
      let httpBytes = 0;
      if (desktop) {
        try {
          httpBytes = await desktop.cacheSize();
        } catch {
          if (!signal?.aborted) setError('storage.error');
        }
      }
      if (signal?.aborted) return;
      setCache(httpBytes);
      setReport(data);
      setHistory(receipts(data, native));
      setFreed(result);
    } catch (e) {
      if (action === 'auto') setReport(report);
      if (!signal?.aborted) setError(errorMessage(e));
    } finally {
      if (!signal?.aborted) setWorking(false);
    }
  }

  useEffect(() => {
    const controller = new AbortController();
    void update('refresh', controller.signal);
    return () => controller.abort();
  }, []);

  const describe = (details: Receipt['details']) =>
    (Object.keys(labels) as (keyof typeof labels)[])
      .filter((key) => details[key])
      .map((key) => t('storage.' + labels[key]) + ' ' + size(details[key]!))
      .join(' · ');
  const free = (n: number | null) =>
    n === null ? t('storage.unknown') : t('storage.free', { size: size(n) });
  const skipped = (receipt: Receipt) => (
    <>
      {receipt.deferred?.map(({ name, reason }, index) => (
        <small key={index}>{t('storage.deferred', { name, reason: t('storage.reason.' + reason) })}</small>
      ))}
      {!!receipt.failed && <small>{t('storage.skipped')}</small>}
    </>
  );
  const header = (
    <div className="storage-line">
      <h2 className="rt-section-title">{t('storage.overview')}</h2>
      <button className="rt-btn" disabled={working} onClick={() => update('refresh')}>
        <RefreshIcon size={15} />
        {t('storage.refresh')}
      </button>
    </div>
  );
  const status = (
    <>
      {working && <p role="status">{t('storage.working')}</p>}
      {!error && report?.auditWarning && (
        <p role="alert" data-testid="storage-audit-warning">
          {t('storage.auditWarning')}
        </p>
      )}
      {error && (
        <p role="alert" data-testid="storage-error">
          {t(error)}
        </p>
      )}
      {freed !== undefined && (
        <p role="status" className="storage-result" data-testid="storage-freed">
          {freed.vault && !freed.deferred?.length && <>{freed.vault} · </>}
          {t(freed.bytes ? 'storage.done' : 'storage.noChange', { size: size(freed.bytes) })}
          {freed.bytes > 0 && <small>{describe(freed.details)}</small>}
          {skipped(freed)}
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
  const stale = error === 'storage.stale' || error === 'storage.auditError';
  const eligibleBytes = data.eligible + cache;
  const wiki = data.vaults.reduce((total, v) => total + (v.bytes ?? 0), 0);
  const unavailable = data.vaults.filter((v) => v.bytes === null).length;
  const affected = data.vaults.filter((v) => v.eligible > 0);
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
    { key: 'cache', bytes: data.cache + cache, color: '#6995c9', scope: 'cache', eligible: cache },
    { key: 'database', bytes: data.database, color: 'var(--accent)' },
    { key: 'models', bytes: data.models, color: '#9274b2' },
    { key: 'runtimes', bytes: data.runtimes, color: '#b87786' },
    { key: 'recovery', bytes: data.recovery, color: '#7a8c9e' },
  ];
  rows.sort((a, b) => b.bytes - a.bytes);
  const visible = rows.filter((row) => row.bytes || row.eligible);
  const empty = rows.filter(
    (row) =>
      !row.bytes &&
      !row.eligible &&
      !(row.key === 'wikiFiles' && unavailable) &&
      !['downloads', 'recovery'].includes(row.key) &&
      (row.key !== 'cache' || desktop),
  );
  const total = rows.reduce((n, row) => n + row.bytes, 0);
  const reviewBytes =
    legacy?.items.reduce((n, item) => (selected.includes(item.token) ? n + item.bytes : n), 0) ?? 0;
  function confirmation(scope: Scope) {
    if (confirm !== scope) return null;
    const row = rows.find((r) => r.scope === scope);
    let message: string;
    if (typeof scope === 'object')
      message = t('storage.vaultConfirm', { name: scope.name, size: size(scope.eligible) });
    else if (scope === 'wiki') message = t('storage.wikiConfirm', { size: size(data.breakdown.wiki) });
    else if (scope === 'legacy')
      message = t('storage.reviewConfirm', { count: selected.length, size: size(reviewBytes) });
    else if (scope === 'all') message = t('storage.confirm', { size: size(eligibleBytes) });
    else if (scope === 'database') message = t('storage.organizeConfirm');
    else
      message = t('storage.categoryConfirm', {
        name: t('storage.' + row?.key),
        size: size(row?.eligible ?? 0),
      });
    return (
      <div className="storage-confirm" data-testid="storage-confirmation">
        <p>{message}</p>
        {scope === 'all' && <p>{describe({ ...data.breakdown, cache })}</p>}
        {(scope === 'all' || scope === 'wiki') && affected.length > 0 && (
          <div className="storage-targets">
            {affected.map((v) => (
              <div key={v.id} className="storage-line">
                <span>
                  {v.name} · {v.path}
                </span>
                <b>{size(v.eligible)}</b>
              </div>
            ))}
          </div>
        )}
        <div className="storage-actions">
          <button
            className="rt-btn primary"
            data-testid="storage-confirm"
            disabled={working}
            onClick={() => update(scope)}
          >
            {t(scope === 'database' ? 'storage.organizeYes' : 'storage.yes')}
          </button>
          <button className="rt-btn" data-testid="storage-cancel" onClick={() => setConfirm(undefined)}>
            {t('storage.cancel')}
          </button>
        </div>
      </div>
    );
  }

  function renderRow({ key, bytes, color, scope, eligible }: (typeof rows)[number]) {
    return (
      <div
        className="storage-category"
        key={key}
        data-testid={bytes ? 'storage-used-row' : 'storage-empty-row'}
      >
        <div className="storage-row">
          <i style={{ background: color }} />
          <span>
            {t('storage.' + key)}
            <small>
              {t('storage.' + key + 'Hint')}
              {!!eligible && ' · ' + t('storage.eligible', { size: size(eligible) })}
            </small>
          </span>
          <b>{size(bytes)}</b>
          <div>
            {scope && !!eligible && (
              <button
                className="rt-btn"
                data-testid={'storage-clean-' + scope}
                disabled={working || stale}
                onClick={() => setConfirm(scope)}
              >
                {t('storage.remove')}
              </button>
            )}
            {key === 'runtimes' && (
              <Link className="rt-btn" data-testid="storage-manage-tools" to="/settings#offline-resources">
                {t('storage.modelManage')}
              </Link>
            )}
            {key === 'models' && (
              <button
                className="rt-btn"
                aria-expanded={models}
                data-testid="storage-manage-models"
                onClick={() => setModels(!models)}
              >
                {t('storage.modelManage')}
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
        {key === 'models' && models && (
          <div className="storage-models">
            <div className="storage-line" data-testid="storage-search-model">
              <span>{t('storage.searchModel')}</span>
              <b>{size(data.searchModel)}</b>
            </div>
            <div className="storage-line">
              <span>{t('storage.voice')}</span>
              <b>{size(data.voiceModel)}</b>
            </div>
            {data.models > data.voiceModel + data.searchModel && (
              <div className="storage-line">
                <span>{t('storage.otherModels')}</span>
                <b>{size(data.models - data.voiceModel - data.searchModel)}</b>
              </div>
            )}
            <Link className="rt-btn" data-testid="storage-offline-link" to="/settings#offline-resources">
              {t('offline.title')}
            </Link>
          </div>
        )}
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
            <strong data-testid="storage-eligible">{size(eligibleBytes)}</strong>
          </div>
          <button
            className="rt-btn primary"
            data-testid="storage-clean"
            disabled={working || stale || !eligibleBytes}
            onClick={() => setConfirm('all')}
          >
            {t('storage.clean')}
          </button>
        </div>
        <div className="storage-bar" aria-hidden="true">
          {rows.map(
            (row) =>
              row.bytes > 0 && (
                <span
                  key={row.key}
                  style={{ width: (100 * row.bytes) / total + '%', background: row.color }}
                />
              ),
          )}
        </div>
        <p className="storage-protection">
          {!eligibleBytes &&
            !working &&
            !error &&
            !data.skipped &&
            !data.busy &&
            !data.vaults.some((v) => v.reason) && (
              <strong data-testid="storage-idle">{t('storage.idle')} </strong>
            )}
          {t('storage.global')} {t('storage.protected')}
          {!!unavailable && (
            <span className="storage-excluded">{t('storage.excluded', { count: unavailable })}</span>
          )}
        </p>
        {confirmation('all')}
        {status}
        <label className="storage-line storage-auto">
          <span>
            {t('storage.auto')}
            <small>{t('storage.policy')}</small>
          </span>
          <input
            type="checkbox"
            data-testid="storage-auto"
            checked={data.enabled}
            disabled={working}
            onChange={() => update('auto')}
          />
        </label>
        {data.busy && <p>{t('storage.busy')}</p>}
        {data.skipped > 0 && <p role="alert">{t('storage.skipped')}</p>}
        {data.pending > 0 && <p>{t('storage.pending', { count: data.pending })}</p>}
      </div>
      {data.vaults.length > 0 && (
        <>
          <h3>
            {t('storage.wiki')} <span className="preferences-count">{data.vaults.length}</span>
          </h3>
          <div className="settings-choice-card storage-vaults">
            {data.vaults.map((v) => (
              <div className="storage-category" key={v.id} data-testid={'storage-vault-' + v.id}>
                <div className="storage-row">
                  <i aria-hidden="true" />
                  <span>
                    {v.name}
                    <small>
                      {v.path}
                      {v.bytes !== null && ' · ' + free(v.free)}
                    </small>
                    {v.reason && <small className="storage-reason">{t('storage.reason.' + v.reason)}</small>}
                    {v.eligible > 0 && (
                      <small className="storage-available">
                        {t('storage.eligible', { size: size(v.eligible) })}
                      </small>
                    )}
                  </span>
                  <b>{v.bytes === null ? '—' : size(v.bytes)}</b>
                  <div>
                    {v.eligible > 0 && (
                      <button className="rt-btn" disabled={working || stale} onClick={() => setConfirm(v)}>
                        {t('storage.cleanVault')}
                      </button>
                    )}
                  </div>
                </div>
                {confirmation(v)}
              </div>
            ))}
          </div>
        </>
      )}
      <h3>{t('storage.app')}</h3>
      <div className="settings-choice-card">
        {visible.map(renderRow)}
        {empty.length > 0 && (
          <details className="storage-empty">
            <summary data-testid="storage-empty">
              {t('storage.zero')} <span className="preferences-count">{empty.length}</span>
            </summary>
            {empty.map(renderRow)}
          </details>
        )}
      </div>
      {data.doclingShared !== undefined && (
        <div className="storage-line storage-shared" data-testid="storage-shared">
          <span>
            {t('offline.shared')}
            <small>{t('storage.sharedHint')}</small>
          </span>
          <b>{data.doclingShared === null ? t('storage.unknown') : size(data.doclingShared)}</b>
        </div>
      )}
      <details
        className="storage-advanced"
        onToggle={(e) => {
          if (!e.currentTarget.open) {
            setConfirm(undefined);
            setSelected([]);
          }
        }}
      >
        <summary data-testid="storage-advanced">{t('storage.advanced')}</summary>
        <details className="settings-choice-card storage-records">
          <summary data-testid="storage-records">{t('storage.records')}</summary>
          {data.auditDir && (
            <div className="storage-line" data-testid="storage-audit">
              <span>
                {t('storage.auditHint')}
                <small>{data.auditDir}</small>
              </span>
            </div>
          )}
          {!history.length && <p className="settings-choice-hint">{t('storage.empty')}</p>}
          {history.map((row) => (
            <div key={row.id} className="storage-line" data-testid="storage-receipt">
              <span>
                {t(row.manual ? 'storage.manual' : 'storage.auto')} ·{' '}
                {new Date(row.at).toLocaleString(locale)}
                {row.vault && ' · ' + row.vault}
                <small>{describe(row.details) || t('storage.noChange')}</small>
                <small>
                  {t('storage.receiptId')} {row.id}
                </small>
                {skipped(row)}
              </span>
              <b>{size(row.bytes)}</b>
            </div>
          ))}
        </details>
        <h3>{t('storage.location')}</h3>
        <div className="settings-choice-card">
          {data.reusable > 0 && (
            <>
              <div className="storage-line">
                <span>
                  {t('storage.reuse', { size: size(data.reusable) })}
                  <small>{t('storage.reusable')}</small>
                </span>
                <button
                  className="rt-btn"
                  data-testid="storage-clean-database"
                  disabled={working || stale || data.busy}
                  onClick={() => setConfirm('database')}
                >
                  {t('storage.organize')}
                </button>
              </div>
              {confirmation('database')}
            </>
          )}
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
          <h3>{t('storage.oldCopies')}</h3>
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
      </details>
    </section>
  );
}
