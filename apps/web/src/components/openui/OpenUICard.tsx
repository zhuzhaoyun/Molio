import { useLayoutEffect, useMemo, useState, useSyncExternalStore } from 'react';
import { Renderer } from '@openuidev/react-lang';
import { ThemeProvider } from '@openuidev/intelligent-ui-library';
import { useI18n } from '../../i18n';
import { useTrialMemory } from '../trialMemory';
import { encodeTrialMarker } from '../../utils/sandboxSnapshot';
import { resolveTheme } from '../graph/types';
import { SaveTrial, plain } from '../SaveSandbox';
import { SandboxSources } from '../SandboxSources';
import { notePrefix, Unsupported, type BlockProps } from './OpenUIBlock';
import { CalculationSlot, fieldValues, inspectProgram, library, safeText, type Profile, type Values } from './profile';

function subscribeTheme(update: () => void) {
  const observer = new MutationObserver(update);
  observer.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });
  const media = window.matchMedia('(prefers-color-scheme: dark)');
  media.addEventListener('change', update);
  return () => { observer.disconnect(); media.removeEventListener('change', update); };
}

export default function OpenUICard(props: BlockProps) {
  const { t } = useI18n();
  const { code, complete, streaming, replay } = props;
  const partial = !!streaming && !complete;
  const group = props.binding?.group;
  const profile = useMemo(() => inspectProgram(code, partial, group), [code, partial, group]);
  // A later declaration may be split across frames. Keep the last valid
  // prefix mounted so OpenUI's native dirty-field tracking survives the gap.
  const [previous, setPrevious] = useState<{ code: string; profile: Profile }>();
  useLayoutEffect(() => {
    if (!partial) setPrevious(undefined);
    else if (profile) setPrevious({ code, profile });
  }, [partial, profile, code]);
  if (streaming && (profile ?? previous?.profile)?.calculation) {
    return <div data-testid="openui-generating">{t('sandbox.generating')}</div>;
  }
  if (partial && !profile && previous && code.startsWith(previous.code)) {
    return <Card {...props} {...previous} />;
  }
  const saved = profile && replay ? fieldValues(profile.fields, replay.values) : undefined;
  const binding = props.binding;
  // The fast fence check may find "Calculation()" inside a quoted label.
  // The upstream AST is authoritative. Leave unrelated cards independent.
  if (binding && profile && !profile.calculation && !replay) {
    const standalone = props.memory && { ...props.memory, slot: 0 };
    return <>{binding.render()}<Card {...props} memory={standalone} binding={undefined} profile={profile} /></>;
  }
  const mismatch = profile && (profile.calculation !== !!binding ||
    (binding && (binding.sources.some(s => !profile.sources.some(p => p.path === s.path)) ||
      profile.sources.some(p => !binding.sources.some(s => s.path === p.path)))));
  const extraKeys = replay && saved && Object.keys(saved).length !== Object.keys(replay.values as object).length;
  if (!profile || saved === null || extraKeys || mismatch) {
    return partial ? <div data-testid="openui-generating">{t('sandbox.generating')}</div> : <Unsupported {...props} />;
  }
  return <Card {...props} profile={profile} saved={saved} />;
}

function Card({ code, complete, streaming, replay, memory: slot, onAsk, profile, saved, binding }:
  BlockProps & { profile: Profile; saved?: Values }) {
  const { t } = useI18n();
  const mode = useSyncExternalStore(subscribeTheme, () => resolveTheme('system'));
  const { title, sources, fields, initial } = profile;
  const trial = useTrialMemory(slot);
  const [start] = useState(() => {
    const cached = trial.fields;
    return saved ?? (cached?.code === code ? cached.values : undefined);
  });
  const [changes, setChanges] = useState<Values | undefined>(start);
  const [revision, reset] = useState(0);
  const [seed, setSeed] = useState(start);
  const resetFields = (restore = false) => {
    const next = restore ? saved : undefined;
    setChanges(next);
    setSeed(next);
    reset(n => n + 1);
  };
  const values = useMemo(() => fieldValues(fields, { ...initial, ...changes }) ?? initial, [fields, initial, changes]);
  const changed = fields.some(f => values[f.key] !== (saved ?? initial)[f.key]);
  useLayoutEffect(() => {
    if (!replay && !streaming && complete) trial.fields = { code, values };
  }, [trial, code, values, complete, streaming, replay]);

  const summary = fields.map(({ label, key, indexLabels }) => {
    const value = values[key];
    if (indexLabels && typeof value === 'number') return indexLabels[value];
    if (typeof value === 'boolean') return (value ? '☑ ' : '☐ ') + label;
    return label ? label + ' ' + value : String(value);
  }).join(' · ');
  const question = t('openui.question', { title, summary });
  const controls = (result?: string, inputs?: Record<string, number>) => <div data-testid="openui-live" onClickCapture={e => {
      // Inline Markdown in some library primitives may produce anchors. Only
      // Molio's source controls below are allowed to navigate.
      if ((e.target as Element).closest('a')) { e.preventDefault(); e.stopPropagation(); }
    }}>
      <ThemeProvider mode={mode}>
        <Renderer key={revision} response={code} library={library} isStreaming={!complete}
          initialState={result === undefined ? seed : { ...values,
            ...Object.fromEntries((profile.inputKeys ?? []).map(key => [key, inputs?.[key.slice(1)] ?? 0])),
            $result: safeText(result) ? result : t('sandbox.unavailable') }}
          publishObservability={false}
          onStateUpdate={state => {
            const next = fieldValues(fields, state);
            if (next) setChanges(next);
          }} />
      </ThemeProvider>
    </div>;
  if (binding) return binding.render({
    code, values, summary, changed: fields.some(f => values[f.key] !== initial[f.key]), reset: resetFields,
    render: (calculation, result, inputs) => <CalculationSlot.Provider value={calculation}>
      <div className="openui-card" data-testid="openui-shared">{controls(result, inputs)}</div>
    </CalculationSlot.Provider>,
  });
  return <section data-chat-local="" className="sandbox-card openui-card" data-testid="openui-card">
    {controls()}
    {complete && !streaming && <div className="sandbox-footer">
      <SandboxSources sources={sources} evidence={slot ?? null} collapsibleQuotes />
      {!!fields.length && <button type="button" className="sandbox-ask" data-testid="openui-reset"
        disabled={!changed} onClick={() => resetFields(true)}>
        {t(replay ? 'sandbox.trialRestore' : 'sandbox.reset')}
      </button>}
      {!replay && <SaveTrial trial={trial} name={title} inputs={[code, values]} ready build={() => ({
        marker: encodeTrialMarker(notePrefix, { code, values }), sources,
        lines: [summary ? plain(summary) : t('openui.review')],
      })} />}
      {onAsk && !!fields.length && <button type="button" className="sandbox-ask" data-testid="openui-ask"
        title={question} onClick={() => onAsk(question)}>{t('openui.ask')}</button>}
    </div>}
  </section>;
}
