import type { ProviderHeader } from './ProviderConfig';
import { type ReactNode, useEffect, useRef, useState } from 'react';
import { CODEX_EFFORTS, getCodexPreset, type CodexModel, type CodexPresetId, type CodexSettings } from '@molio/contracts';
import { api } from '../../api/client';
import { daemonFetch } from '../../api/http';
import { useI18n } from '../../i18n';
import { AGENTS_CHANGED_EVENT } from '../../hooks/useAgents';
import { GearIcon } from '../icons';

const providers: CodexPresetId[] = ['official', 'deepseek', 'dashscope', 'ollama', 'lmstudio', 'custom', 'inherit'];
const endpoint = '/api/agents/codex';

function draftFor(id: CodexPresetId, current: CodexSettings) {
  const same = id === current.presetHint;
  const provider = getCodexPreset(id)!;
  return {
    id, model: same ? current.modelOverride ?? '' : '',
    effort: same ? current.effort ?? '' : '',
    url: same ? current.baseUrl ?? '' : provider.baseUrl,
    key: '', auth: id === 'official' && !(same && current.hasKey) ? 'native'
      : (provider.local && !(same && current.hasKey)) || (provider.isCustom && same && !current.hasKey) ? 'none' : 'apiKey',
  };
}

function Probe({ body, label, disabled, render }: {
  render?: (button: ReactNode, feedback: ReactNode) => ReactNode;
  body?: Record<string, unknown>;
  label: string;
  disabled?: boolean;
}) {
  const { t } = useI18n();
  const [running, setRunning] = useState(false);
  const [result, setResult] = useState<{ ok: boolean; message: string }>();
  const controller = useRef<AbortController | null>(null);
  useEffect(() => () => controller.current?.abort(), []);

  async function test() {
    const ctrl = controller.current = new AbortController();
    setRunning(true);
    setResult(undefined);
    try {
      const res = await daemonFetch(endpoint + '/test', {
        method: 'POST', signal: ctrl.signal,
        ...(body ? { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) } : {}),
      });
      const data = await res.json();
      const ok = res.ok && data.ok === true;
      if (!ctrl.signal.aborted) setResult({
        ok, message: ok ? t('runtimes.testOk', { elapsed: String(data.elapsed) })
          : t('codex.' + (data.code || 'testFailed')),
      });
    } catch {
      if (!ctrl.signal.aborted) setResult({ ok: false, message: t('codex.offline') });
    } finally {
      if (!ctrl.signal.aborted) setRunning(false);
    }
  }

  const button = (
    <button type="button" className={render ? 'rt-btn rt-test-button' : 'rt-btn rt-btn--sm rt-btn--ghost'}
      data-testid="codex-test" disabled={disabled || running} onClick={test}>
      {running ? t('runtimes.testing') : body ? t('codex.infer') : t('runtimes.test')}
    </button>
  );
  const feedback = result && (
    <span className={'rt-provider-form__status rt-provider-form__status--' + (result.ok ? 'ok' : 'err')}
      role="status" data-testid="codex-test-result">{label} · {result.message}</span>
  );
  return render ? render(button, feedback) : <>{button}{feedback}</>;
}

export function CodexProviderConfig({ renderHeader }: { renderHeader?: ProviderHeader }) {
  const { t } = useI18n();
  const [current, setCurrent] = useState<CodexSettings>();
  const [expanded, setExpanded] = useState(false);
  const [failed, setFailed] = useState(false);
  const [revision, setRevision] = useState(0);
  useEffect(() => {
    let active = true;
    api.getAgentProvider('codex').then(data => {
      if (active) { setCurrent(data as unknown as CodexSettings); setFailed(false); }
    }).catch(() => { if (active) setFailed(true); });
    return () => { active = false; };
  }, [revision]);

  if (!current) {
    const retry = failed && <button className="rt-btn" onClick={() => setRevision(r => r + 1)}>{t('codex.retry')}</button>;
    return renderHeader ? renderHeader({ configure: retry }) : retry;
  }
  const model = current.models.find(m => m.id === current.model)?.label ?? current.model;
  const summary = (
    <span className="rt-codex-summary" data-testid="codex-summary">
      <span>{t('codex.provider.' + current.presetHint)}</span>
      <span>{model || t('codex.follow')}</span>
      <span>{t('codex.auth.' + current.auth)}</span>
    </span>
  );
  const configure = (
    <button className="rt-btn rt-btn--ghost rt-provider-toggle" data-testid="codex-expand"
      onClick={() => setExpanded(true)}>
      <GearIcon size={15} />{t(renderHeader ? 'settings.configure' : 'codex.configure')}
    </button>
  );
  const label = [t('codex.provider.' + current.presetHint), model].filter(Boolean).join(' · ');
  return (
    <div className="rt-codex" data-testid="codex-settings" onDoubleClick={renderHeader ? undefined : e => e.stopPropagation()}>
      {expanded ? (
        <>
          {renderHeader ? renderHeader({ summary, expanded }) : summary}
          <Editor current={current} close={() => setExpanded(false)} saved={setCurrent} />
        </>
      ) : renderHeader ? (
        <Probe label={label} render={(test, result) => renderHeader({ summary, configure, test, result })} />
      ) : <>{summary}{configure}<Probe label={label} /></>}
    </div>
  );
}

function Editor({ current, close, saved }: {
  current: CodexSettings;
  close: () => void;
  saved: (state: CodexSettings) => void;
}) {
  const { t } = useI18n();
  const [draft, setDraft] = useState(() => draftFor(current.presetHint, current));
  const [catalog, setCatalog] = useState<CodexModel[]>(current.models);
  const [revision, setRevision] = useState(0);
  const [loading, setLoading] = useState(false);
  const [catalogError, setCatalogError] = useState('');
  const [status, setStatus] = useState<'idle' | 'saving' | 'saved' | 'error'>('idle');
  const [manual, setManual] = useState(false);
  const [probeRevision, setProbeRevision] = useState(0);
  const preset = getCodexPreset(draft.id)!;
  const inherit = draft.id === 'inherit';
  const official = !!preset.isOfficial;
  const local = !!preset.local;
  const editableUrl = local || preset.isCustom || draft.id === 'dashscope';
  const canRefresh = official || local;
  const native = official && draft.auth === 'native';
  const showKey = !inherit && draft.auth === 'apiKey';
  const keepKey = current.hasKey && draft.id === current.presetHint &&
    (!editableUrl || draft.url.trim().replace(/\/+$/, '') === current.baseUrl);
  const modelId = draft.model || (native || inherit ? current.nativeModel : null);
  const selected = catalog.find(m => m.id === modelId);
  const efforts = selected?.efforts?.length ? selected.efforts
    : draft.id === 'deepseek' ? ['low', 'medium', 'high', 'xhigh', 'ultra', 'max']
    : draft.id === 'dashscope' ? ['low', 'medium', 'high', 'xhigh'] : CODEX_EFFORTS;
  const invalidEffort = !!draft.effort && !efforts.includes(draft.effort);
  const missingLocal = local && !loading && (!selected || !!catalogError);
  const credentialsReady = (!showKey || !!draft.key.trim() || keepKey) && (!editableUrl || !!draft.url.trim());
  const canSave = inherit || (!loading && !missingLocal && !invalidEffort &&
    ((native && !current.externalModel) || !!draft.model.trim()) && credentialsReady);
  const payload = {
    presetId: draft.id, model: draft.model.trim(), effort: draft.effort, wireApi: 'responses', auth: draft.auth,
    ...(showKey && draft.key.trim() ? { apiKey: draft.key.trim() } : {}),
    ...(editableUrl ? { baseUrl: draft.url.trim() } : {}),
  };
  const [fetchOnEdit, setFetchOnEdit] = useState(true);
  const [connectionCheck, setConnectionCheck] = useState(false);

  // The authenticated models endpoint checks reachability without sending a prompt.
  // An empty catalog is a valid connection, but cannot enable inference.
  function requestCatalog(checkConnection: boolean) {
    setConnectionCheck(checkConnection);
    setLoading(canRefresh);
    setProbeRevision(r => r + 1);
    setFetchOnEdit(true);
    setRevision(r => r + 1);
  }

  function edit(changes: Partial<typeof draft>) {
    setProbeRevision(r => r + 1);
    setDraft(old => ({ ...old, ...changes }));
    setStatus('idle');
    if (changes.id || 'url' in changes || 'auth' in changes || 'key' in changes) {
      setConnectionCheck(false);
    }
    if (changes.id) {
      setFetchOnEdit(true);
    } else if (local && ('url' in changes || 'auth' in changes || 'key' in changes)) {
      // Never send credentials on a keystroke or show a previous server's models.
      setFetchOnEdit(false);
      setCatalog([]);
      setLoading(false);
      setCatalogError('refreshNeeded');
    }
  }

  const catalogBody = local ? JSON.stringify({
    baseUrl: draft.url.trim(), auth: draft.auth, apiKey: draft.key.trim(),
  }) : undefined;

  useEffect(() => {
    if (!canRefresh || !fetchOnEdit) return;
    const ctrl = new AbortController();
    setLoading(true);
    setCatalogError('');
    const target = endpoint + '/models/' + draft.id;
    daemonFetch(target, {
      signal: ctrl.signal,
      ...(catalogBody ? { method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: catalogBody } : {}),
    }).then(async res => {
      if (!res.ok) throw new Error(res.status === 401 ? 'authError' : res.status === 400 ? 'invalid' : 'offline');
      const data: { models: CodexModel[] } = await res.json();
      if (!ctrl.signal.aborted) {
        setCatalog(data.models);
        if (revision && official) window.dispatchEvent(new Event(AGENTS_CHANGED_EVENT));
      }
    }).catch((err: Error) => {
      if (!ctrl.signal.aborted) {
        setCatalogError(['authError', 'invalid'].includes(err.message) ? err.message : 'offline');
        setCatalog([]);
      }
    }).finally(() => { if (!ctrl.signal.aborted) setLoading(false); });
    return () => ctrl.abort();
  }, [canRefresh, draft.id, catalogBody, fetchOnEdit, official, revision]);

  async function save() {
    if (!canSave || status === 'saving') return;
    setStatus('saving');
    try {
      await api.updateAgentProvider('codex', payload);
      const updated = await api.getAgentProvider('codex') as unknown as CodexSettings;
      saved(updated);
      setDraft(draftFor(updated.presetHint, updated));
      setProbeRevision(r => r + 1);
      setFetchOnEdit(true);
      setStatus('saved');
      window.dispatchEvent(new Event(AGENTS_CHANGED_EVENT));
    } catch { setStatus('error'); }
  }

  return (
    <section className="rt-provider-config" data-testid="codex-editor">
      <div className="rt-provider-config__header">
        <strong>{t('codex.configure')}</strong>
        <button type="button" className="rt-btn rt-btn--sm rt-btn--ghost" aria-label={t('codex.close')}
          disabled={status === 'saving'} onClick={close}>✕</button>
      </div>
      <fieldset className="rt-provider-form" disabled={status === 'saving'}>
        <div className="rt-codex-grid">
          <label className="rt-provider-form__field">
            <span className="rt-provider-form__label">{t('runtimes.provider')}</span>
            <select className="rt-provider-form__select" data-testid="codex-provider" value={draft.id}
              onChange={e => {
                const id = e.target.value as CodexPresetId;
                edit(draftFor(id, current));
                setManual(false);
                setCatalogError('');
                setLoading(!!getCodexPreset(id)?.local || id === 'official');
                setCatalog(getCodexPreset(id)!.models.map(m => ({ ...m, efforts: [] })));
              }}>
              {providers.map(id => <option key={id} value={id}>{t('codex.provider.' + id)}</option>)}
            </select>
          </label>
          {!inherit && <label className="rt-provider-form__field">
            <span className="rt-provider-form__label">{t('codex.auth')}</span>
            {official || preset.isCustom || local
              ? <select className="rt-provider-form__select" data-testid="codex-auth" value={draft.auth}
                  onChange={e => edit({ auth: e.target.value, key: '' })}>
                  {official ? <option value="native">{t('codex.auth.' + current.nativeAuth)}</option>
                    : <option value="none">{t('codex.auth.none')}</option>}
                  <option value="apiKey">{t('codex.useKey')}</option>
                </select>
              : <span className="rt-codex-fixed">{local ? t('codex.auth.none') : 'API Key'}</span>}
          </label>}
        </div>
        {editableUrl && <label className="rt-provider-form__field">
          <span className="rt-provider-form__label">{t('runtimes.baseUrl')} · Responses API</span>
          <input className="rt-provider-form__input" data-testid="codex-url" type="url" placeholder="https://example.com/v1"
            value={draft.url} onChange={e => edit({ url: e.target.value, key: '', ...(local ? { model: '' } : {}) })} />
        </label>}
        {draft.id === 'dashscope' && <p className="rt-provider-form__hint">{t('codex.dashscope')}</p>}
        {showKey && <label className="rt-provider-form__field">
          <span className="rt-provider-form__label">API Key</span>
          <input className="rt-provider-form__input" data-testid="codex-key" type="password" autoComplete="new-password"
            placeholder="sk-…" value={draft.key} onChange={e => edit({ key: e.target.value })} />
          {keepKey && !draft.key && <span className="rt-provider-form__hint" data-testid="codex-key-saved-hint">{t('codex.keep')}</span>}
        </label>}
        {local && <div className="rt-codex-catalog">
          <button type="button" data-testid="codex-connect" className="rt-btn rt-btn--sm"
            disabled={!credentialsReady || (loading && connectionCheck)} onClick={() => requestCatalog(true)}>
            {t(loading && connectionCheck ? 'codex.connecting' : 'codex.connect')}
          </button>
          {connectionCheck && !loading
            ? <span role="status" data-testid="codex-connection-result"
                className={'rt-provider-form__status rt-provider-form__status--' + (catalogError ? 'err' : 'ok')}>
                {t('codex.provider.' + draft.id)} · {t('codex.' + (catalogError || 'connected'))}
              </span>
            : <span>{t('codex.local')}</span>}
        </div>}
        {!inherit && <>
          <div className="rt-codex-grid">
            <label className="rt-provider-form__field">
              <span className="rt-provider-form__label">{t('codex.model')}</span>
              {manual || preset.isCustom || (!local && !catalog.length && !loading)
                ? <input className="rt-provider-form__input" data-testid="codex-model-field" value={draft.model}
                    placeholder={native && !current.externalModel ? current.nativeModel || t('codex.follow') : t('codex.modelId')}
                    onChange={e => edit({ model: e.target.value })} />
                : <select className="rt-provider-form__select" data-testid="codex-model-field"
                    value={draft.model} disabled={loading} onChange={e => {
                      if (e.target.value === '__manual') { setManual(true); edit({ model: '' }); }
                      else edit({ model: e.target.value });
                    }}>
                    <option value="">{loading ? t('codex.loading') : native && !current.externalModel ? t('codex.follow') +
                      (current.nativeModel ? ' · ' + current.nativeModel : '') : t('codex.choose')}</option>
                    {draft.model && !selected && <option value={draft.model}>{draft.model} · {t('codex.unlisted')}</option>}
                    {catalog.map(m => <option key={m.id} value={m.id}>{m.label}</option>)}
                    {!local && <option value="__manual">{t('codex.modelId')}</option>}
                  </select>}
            </label>
            <label className="rt-provider-form__field">
              <span className="rt-provider-form__label">{t('codex.effort')}</span>
              <select className="rt-provider-form__select" data-testid="codex-effort" value={draft.effort}
                onChange={e => edit({ effort: e.target.value })}>
                <option value="">{t('codex.auto')}{native && current.inheritedEffort ? ' · ' + current.inheritedEffort : ''}</option>
                {invalidEffort && <option value={draft.effort} disabled>{draft.effort} · {t('codex.unlisted')}</option>}
                {efforts.map(value => <option key={value} value={value}>{value}</option>)}
              </select>
            </label>
          </div>
          <div className="rt-codex-catalog">
            <span role="status">{loading ? t('codex.loading') : catalogError ? (connectionCheck ? null : t('codex.' + catalogError)) :
              invalidEffort ? t('codex.invalidEffort') : local && !catalog.length ? t('codex.empty') :
              missingLocal && draft.model ? t('codex.missing') :
              official ? t('codex.cache', { n: catalog.length }) : local ? t('codex.count', { n: catalog.length }) :
              t('codex.responses')}</span>
            {(canRefresh || manual) && <button type="button" className="rt-btn rt-btn--sm rt-btn--ghost" data-testid="codex-refresh"
              disabled={loading || (local && !credentialsReady)} onClick={() => {
                setManual(false);
                requestCatalog(false);
              }}>{t(manual ? 'codex.back' : 'codex.refresh')}</button>}
          </div>
        </>}
        {current.hasKey && !inherit && (!keepKey || !showKey) && (
          <p role="status" className="rt-provider-form__hint" data-testid="codex-key-change">{t('codex.replace')}</p>
        )}
        <p className="rt-provider-form__hint">{t(inherit ? 'codex.inherit' : 'codex.isolation')}</p>
        <div className="rt-provider-form__actions">
          <button className="rt-btn rt-btn--sm" data-testid="codex-save" disabled={!canSave} onClick={save}>
            {t(status === 'saving' ? 'runtimes.saving' : 'runtimes.save')}
          </button>
          <Probe key={probeRevision} body={payload} disabled={!canSave}
            label={[t('codex.provider.' + draft.id), modelId].filter(Boolean).join(' · ')} />
          {status === 'saved' && <span role="status" className="rt-provider-form__status rt-provider-form__status--ok">{t('codex.saved')}</span>}
          {status === 'error' && <span role="alert" className="rt-provider-form__status rt-provider-form__status--err">{t('codex.error')}</span>}
        </div>
      </fieldset>
    </section>
  );
}
