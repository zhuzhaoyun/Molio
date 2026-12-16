import { useEffect, useState } from 'react';
import { CODEX_EFFORTS, getCodexPreset, type CodexModel, type CodexPresetId, type CodexSettings } from '@molio/contracts';
import { api } from '../../api/client';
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
      : id === 'custom' && same && !current.hasKey ? 'none' : 'apiKey',
  };
}

export function CodexProviderConfig() {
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

  if (!current) return failed
    ? <button className="rt-btn rt-btn--sm" onClick={() => setRevision(r => r + 1)}>{t('codex.retry')}</button>
    : null;
  const model = current.models.find(m => m.id === current.model)?.label ?? current.model;
  return (
    <div className="rt-codex" data-testid="codex-settings" onDoubleClick={e => e.stopPropagation()}>
      <div className="rt-codex-summary" data-testid="codex-summary">
        <strong>{model || t('codex.follow')}</strong>
        <span>{t('codex.provider.' + current.presetHint)}</span>
        <span>{t('codex.auth.' + current.auth)}</span>
      </div>
      {expanded
        ? <Editor current={current} close={() => setExpanded(false)} saved={setCurrent} />
        : <button className="rt-btn rt-btn--sm rt-btn--ghost rt-provider-toggle" data-testid="codex-expand"
            onClick={() => setExpanded(true)}><GearIcon size={13} />{t('codex.configure')}</button>}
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
  const [offline, setOffline] = useState(false);
  const [status, setStatus] = useState<'idle' | 'saving' | 'saved' | 'error'>('idle');
  const [manual, setManual] = useState(false);
  const preset = getCodexPreset(draft.id)!;
  const inherit = draft.id === 'inherit';
  const official = !!preset.isOfficial;
  const local = !!preset.local;
  const canRefresh = official || local;
  const native = official && draft.auth === 'native';
  const showKey = !inherit && !local && draft.auth === 'apiKey';
  const keepKey = current.hasKey && draft.id === current.presetHint &&
    (!preset.isCustom || draft.url.trim().replace(/\/+$/, '') === current.baseUrl);
  const modelId = draft.model || (native ? current.nativeModel : null);
  const selected = catalog.find(m => m.id === modelId);
  const efforts = selected?.efforts?.length ? selected.efforts : CODEX_EFFORTS;
  const invalidEffort = !!draft.effort && !efforts.includes(draft.effort);
  const missingLocal = local && !loading && (!selected || offline);
  const canSave = inherit || (!loading && !missingLocal && !invalidEffort &&
    ((native && !current.externalModel) || !!draft.model.trim()) && (!showKey || !!draft.key.trim() || keepKey) &&
    (!preset.isCustom || !!draft.url.trim()));
  function edit(changes: Partial<typeof draft>) {
    setDraft(old => ({ ...old, ...changes }));
    setStatus('idle');
  }

  useEffect(() => {
    if (!canRefresh) return;
    const ctrl = new AbortController();
    setLoading(true);
    setOffline(false);
    fetch(endpoint + '/models/' + draft.id, { signal: ctrl.signal })
      .then(async res => {
        if (!res.ok) throw new Error();
        const data: { models: CodexModel[] } = await res.json();
        if (!ctrl.signal.aborted) {
          setCatalog(data.models);
          if (revision && official) window.dispatchEvent(new Event(AGENTS_CHANGED_EVENT));
        }
      }).catch(() => {
        if (!ctrl.signal.aborted) { setOffline(true); setCatalog([]); }
      }).finally(() => { if (!ctrl.signal.aborted) setLoading(false); });
    return () => ctrl.abort();
  }, [canRefresh, draft.id, official, revision]);

  async function save() {
    if (!canSave || status === 'saving') return;
    setStatus('saving');
    try {
      await api.updateAgentProvider('codex', {
        presetId: draft.id, model: draft.model.trim(), effort: draft.effort, wireApi: 'responses',
        auth: local ? 'none' : draft.auth,
        ...(showKey && draft.key.trim() ? { apiKey: draft.key.trim() } : {}),
        ...(preset.isCustom ? { baseUrl: draft.url.trim() } : {}),
      });
      const updated = await api.getAgentProvider('codex') as unknown as CodexSettings;
      saved(updated);
      setDraft(draftFor(updated.presetHint, updated));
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
                setOffline(false);
                setLoading(!!getCodexPreset(id)?.local || id === 'official');
                setCatalog(getCodexPreset(id)!.models.map(m => ({ ...m, efforts: [] })));
              }}>
              {providers.map(id => <option key={id} value={id}>{t('codex.provider.' + id)}</option>)}
            </select>
          </label>
          {!inherit && <label className="rt-provider-form__field">
            <span className="rt-provider-form__label">{t('codex.auth')}</span>
            {official || preset.isCustom
              ? <select className="rt-provider-form__select" data-testid="codex-auth" value={draft.auth}
                  onChange={e => edit({ auth: e.target.value, key: '' })}>
                  {official ? <option value="native">{t('codex.auth.' + current.nativeAuth)}</option>
                    : <option value="none">{t('codex.auth.none')}</option>}
                  <option value="apiKey">{t('codex.useKey')}</option>
                </select>
              : <span className="rt-codex-fixed">{local ? t('codex.auth.none') : 'API Key'}</span>}
          </label>}
        </div>
        {preset.isCustom && <label className="rt-provider-form__field">
          <span className="rt-provider-form__label">{t('runtimes.baseUrl')} · Responses API</span>
          <input className="rt-provider-form__input" data-testid="codex-url" type="url" placeholder="https://example.com/v1"
            value={draft.url} onChange={e => edit({ url: e.target.value })} />
        </label>}
        {local && <p className="rt-provider-form__hint">{t('codex.local', { url: preset.baseUrl })}</p>}
        {showKey && <label className="rt-provider-form__field">
          <span className="rt-provider-form__label">API Key</span>
          <input className="rt-provider-form__input" data-testid="codex-key" type="password" autoComplete="new-password"
            placeholder="sk-…" value={draft.key} onChange={e => edit({ key: e.target.value })} />
          {keepKey && !draft.key && <span className="rt-provider-form__hint" data-testid="codex-key-saved-hint">{t('codex.keep')}</span>}
        </label>}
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
            <span role="status">{loading ? t('codex.loading') : offline ? t('codex.offline') :
              invalidEffort ? t('codex.invalidEffort') : local && !catalog.length ? t('codex.empty') :
              missingLocal && draft.model ? t('codex.missing') :
              official ? t('codex.cache', { n: catalog.length }) : local ? t('codex.count', { n: catalog.length }) :
              t('codex.responses')}</span>
            {(canRefresh || manual) && <button type="button" className="rt-btn rt-btn--sm rt-btn--ghost" data-testid="codex-refresh"
              disabled={loading} onClick={() => { setManual(false); setRevision(r => r + 1); }}>{t(manual ? 'codex.back' : 'codex.refresh')}</button>}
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
          {status === 'saved' && <span role="status" className="rt-provider-form__status rt-provider-form__status--ok">{t('codex.saved')}</span>}
          {status === 'error' && <span role="alert" className="rt-provider-form__status rt-provider-form__status--err">{t('codex.error')}</span>}
        </div>
      </fieldset>
    </section>
  );
}
