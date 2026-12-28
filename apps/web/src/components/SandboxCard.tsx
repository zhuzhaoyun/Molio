import { useId, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useI18n } from '../i18n';
import { useWikiLinkClick } from '../hooks/useWikiLinkClick';
import { plainAlgebra } from '../utils/markdown';
import { disambiguateLabels } from '../utils/workSteps';
import type { ChatMessage } from '../hooks/useChatCore';
import { SaveSandbox } from './SaveSandbox';
import { SandboxScenarios } from './SandboxScenarios';
import { SandboxResults } from './SandboxResults';
import { calculate, displayAmount, parameterText } from '../utils/sandboxCalculation';
import { readAlternatives, readSnapshot, validInputs, type Scenario, type Snapshot } from '../utils/sandboxSnapshot';
import { SandboxPlane, describeFigure } from './SandboxPlane';
import { SandboxGraph } from './SandboxGraph';
import { coefficientControls, equation, landmark, type Polynomial } from '../utils/sandboxGeometry';
import { SandboxLayout, type Arrange } from './SandboxLayout';
import { CodeBlock } from './CodeBlock';
import {
  clampSandboxValue,
  sandboxKeyValue,
  snapSandboxValue,
  evaluateRuleSandbox,
  type ParseRuleSandboxResult,
  type SandboxSource,
  type SandboxFixed,
  type SandboxParam,
  type Sandbox,
  type InvalidSandboxVerdict,
} from '../utils/ruleSandbox';

// Both chat views share the same immutable message. Keep only local UI state
// for its lifetime, distinguishing identical fences by their position.
type Adjustment = Omit<Snapshot, 'sandbox'>;
const adjustments = new WeakMap<ChatMessage, Map<string, Adjustment>>();

interface Props {
  memory: { message: ChatMessage; slot: string };
  parsed: ParseRuleSandboxResult | undefined;
  /** 围栏内的原始 JSON 文本。 */
  raw: string;
  /** 围栏是否已闭合。 */
  complete: boolean;
  /** 该消息是否仍在流式输出。 */
  streaming?: boolean;
  onAsk?: (text: string) => void;
}

/** Local-only adjustments. Only an explicit follow-up sends the selected values. */
export function SandboxCard({ raw, complete, streaming, onAsk, memory, parsed }: Props) {
  const { t } = useI18n();

  // 流式中围栏还没闭合：显示占位，不解析半截 JSON。
  if (streaming && !complete) {
    return (
      <div className="sandbox-generating" data-testid="sandbox-generating">
        {t('sandbox.generating')}
      </div>
    );
  }

  // 围栏没闭合且流已结束：给一句可操作的提示，而不是把半截 JSON 糊在聊天里
  // （quiz 侧对应 quiz.incomplete）。
  if (!complete) {
    return (
      <div className="sandbox-generating" data-testid="sandbox-incomplete">
        {t('sandbox.incomplete')}
      </div>
    );
  }

  // 围栏闭合但内容不合协议：降级为代码块（模型输出不可信，不能吞掉）。
  if (!parsed?.ok) {
    return <CodeBlock lang="rule-sandbox" code={raw} streaming={false} />;
  }

  // 内容身份变了（同一位置被重新生成）就整体重挂载，滑杆回到新块的初值，
  // 不会把上一块的取值残留过来。
  return <SandboxBody key={raw} memory={memory} sandbox={parsed.sandbox} rawAlternatives={parsed.rawAlternatives}
    invalidVerdicts={parsed.invalidVerdicts} onAsk={onAsk} />;
}

function ParameterControl({ param, value, fixed = [], onChange }: {
  param: SandboxParam;
  value: number;
  fixed?: SandboxFixed[];
  onChange: (value: number) => void;
}) {
  const [draft, setDraft] = useState<string | null>(null);
  const axisRef = useRef<HTMLDivElement | null>(null);
  const draggingRef = useRef<number | null>(null);
  const step = param.step ?? (param.max - param.min) / 100;

  const percent = (v: number) => ((v - param.min) / (param.max - param.min)) * 100;

  const setValueClamped = (next: number) => {
    setDraft(null);
    onChange(snapSandboxValue(next, param));
  };

  const valueFromClientX = (clientX: number): number => {
    const axis = axisRef.current;
    if (!axis) return value;
    const rect = axis.getBoundingClientRect();
    if (rect.width === 0) return value;
    const ratio = (clientX - rect.left) / rect.width;
    return param.min + ratio * (param.max - param.min);
  };

  const onPointerDown = (event: React.PointerEvent<HTMLDivElement>) => {
    if (event.button !== 0 || !event.isPrimary) return;
    event.currentTarget.querySelector<HTMLElement>('[role="slider"]')?.focus({ preventScroll: true });
    draggingRef.current = event.pointerId;
    event.currentTarget.setPointerCapture(event.pointerId);
    if (event.target === event.currentTarget) setValueClamped(valueFromClientX(event.clientX));
  };

  const onPointerMove = (event: React.PointerEvent<HTMLDivElement>) => {
    if (event.pointerId !== draggingRef.current) return;
    setValueClamped(valueFromClientX(event.clientX));
  };

  const endDrag = (event: React.PointerEvent<HTMLDivElement>) => {
    if (draggingRef.current !== event.pointerId) return;
    draggingRef.current = null;
    if (event.currentTarget.hasPointerCapture(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId);
    }
  };

  // 窗口失焦 / 系统弹窗会让 pointerup 不送达 —— 捕获丢失时必须停止拖动，
  // 否则之后鼠标掠过卡片（不按键）也会一直改值。
  const onLostPointerCapture = (event: React.PointerEvent<HTMLDivElement>) => {
    if (draggingRef.current !== event.pointerId) return;
    draggingRef.current = null;
  };

  const onKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    const next = sandboxKeyValue(param, value, event.key);
    if (next === null) return;
    event.preventDefault();
    setDraft(null);
    onChange(next);
  };

  const formatValue = (v: number) => `${v}${param.unit ?? ''}`;
  return (
    <div className="sandbox-axis-wrap">
      <label className="sandbox-parameter">
        <span>{param.label}</span>
        <input type="number" min={param.min} max={param.max} step={step}
          data-testid="sandbox-input" value={draft ?? value}
          onChange={e => setDraft(e.target.value)}
          onBlur={() => {
            if (draft && Number.isFinite(Number(draft))) {
              // Allow exact typed thresholds even between the rail's pointer stops.
              onChange(clampSandboxValue(Number(draft), param.min, param.max));
            }
            setDraft(null);
          }}
          onKeyDown={e => {
            if (e.key === 'Enter') { e.preventDefault(); e.currentTarget.blur(); }
            if (e.key === 'Escape') { e.stopPropagation(); setDraft(null); }
          }} />
        {param.unit}
      </label>
      <div
        className="sandbox-axis"
        data-testid="sandbox-axis"
        ref={axisRef}
        style={{ '--position': percent(value) + '%' } as React.CSSProperties}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={endDrag}
        onPointerCancel={endDrag}
        onLostPointerCapture={onLostPointerCapture}
      >
        {fixed.map((marker) => (
          <div
            key={marker.id}
            className="sandbox-marker"
            data-testid="sandbox-marker"
            data-marker-id={marker.id}
            style={{ left: `${percent(marker.value)}%` }}
          />
        ))}
        <div
          className="sandbox-handle"
          data-testid="sandbox-handle"
          data-param-id={param.id}
          role="slider"
          tabIndex={0}
          aria-label={param.label}
          aria-valuemin={param.min}
          aria-valuemax={param.max}
          aria-valuenow={value}
          aria-valuetext={formatValue(value)}
          style={{ left: `${percent(value)}%` }}
          onKeyDown={onKeyDown}
        />
      </div>
      <div className="sandbox-axis-legend">
        <span className="sandbox-axis-endpoint">{formatValue(param.min)}</span>
        {fixed.map(marker => (
          <button key={marker.id} type="button" data-testid="sandbox-jump" onClick={() => onChange(marker.value)}>
            {marker.label} · {formatValue(marker.value)}
          </button>
        ))}
        <span className="sandbox-axis-endpoint">{formatValue(param.max)}</span>
      </div>
    </div>
  );
}

function coefficients(values: Record<string, number>): Polynomial {
  return [values.a, values.b, values.c];
}

function groupSources(sources: SandboxSource[]) {
  const byPath = new Map<string, Set<string>>();
  for (const { path, quote } of sources) {
    const quotes = byPath.get(path) ?? new Set<string>();
    if (quote) quotes.add(plainAlgebra(quote));
    byPath.set(path, quotes);
  }
  const rows = Array.from(byPath, ([path, quotes]) => ({
    path, label: path.split('/').pop() || path, quotes: [...quotes],
  }));
  disambiguateLabels(rows);
  return rows;
}

export function SandboxNote({ content }: { content: string }) {
  const replay = useMemo(() => readSnapshot(content), [content]);
  if (!replay) return null;
  return (
    <section data-testid="sandbox-replay">
      <SandboxBody key={content.split('\n', 1)[0]} sandbox={replay.sandbox} invalidVerdicts={[]} replay={replay} />
    </section>
  );
}

function SandboxBody({ sandbox, rawAlternatives, invalidVerdicts, onAsk, memory, replay }: {
  memory?: Props['memory'];
  replay?: Snapshot;
  rawAlternatives?: unknown;
  sandbox: Sandbox;
  invalidVerdicts: InvalidSandboxVerdict[];
  onAsk?: Props['onAsk'];
}) {
  const { t } = useI18n();
  const handleProseClick = useWikiLinkClick();
  const controlsId = useId();
  const graph = sandbox.template === 'geometry-2d' ? sandbox : null;
  const plane = sandbox.template === 'plane-geometry' ? sandbox : null;
  const params = 'params' in sandbox ? sandbox.params : [];
  const controls = useMemo(() => graph && coefficientControls(graph), [graph]);
  const all = controls?.all ?? params;
  const initial = useMemo(() => Object.fromEntries(all.map(p => [p.id, p.value])), [all]);
  const { message, slot } = memory ?? {};
  const saved = replay ?? (message && slot !== undefined ? adjustments.get(message)?.get(slot) : undefined);
  const [values, setValues] = useState(saved?.values ?? initial);
  const [points, setPoints] = useState(saved?.points ?? plane?.points);
  const [compare, setCompare] = useState(saved?.compare ?? false);
  const [expanded, setExpanded] = useState(saved?.expanded ?? false);
  const [proposals] = useState(() => readAlternatives(sandbox,
    { values: initial, points: plane?.points, expanded: false }, rawAlternatives));
  const [scenarios, setScenarios] = useState<Scenario[]>(saved?.scenarios ?? proposals ?? []);
  useLayoutEffect(() => {
    if (!message || slot === undefined) return;
    const blocks = adjustments.get(message) ?? new Map<string, Adjustment>();
    blocks.set(slot, { values, compare, expanded, points, scenarios });
    adjustments.set(message, blocks);
  }, [message, slot, values, compare, expanded, points, scenarios]);
  const changed = plane && points
    ? points.some(([x, y], i) => x !== plane.points[i][0] || y !== plane.points[i][1])
    : all.some(p => values[p.id] !== p.value);
  const extra = controls?.extra ?? [];
  const exploring = expanded || extra.some(p => {
    const linked = controls?.focused.find(f => f.targets.includes(p.id));
    return values[p.id] !== (linked ? values[linked.id] : p.value);
  });
  const graphControls = expanded ? controls?.all : controls?.focused;
  const visible = graphControls ?? params;
  const verdict = sandbox.template === 'threshold-axis' ? evaluateRuleSandbox(sandbox, values) : null;
  const model = sandbox.template === 'calculation' ? sandbox : null;
  const readings = model && calculate(model, values);
  const sources = 'sources' in sandbox ? sandbox.sources : verdict?.sources ?? [];
  const rows = useMemo(() => groupSources(sources), [sources]);
  const param = params[0];
  const current = graph && coefficients(values);
  const original = graph && coefficients(initial);
  const markersFor = (p: SandboxParam, index: number): SandboxFixed[] => {
    if (!graph) return sandbox.template === 'threshold-axis' ? sandbox.fixed : [];
    const mark = current && (expanded
      ? landmark({ a: 'a', b: 'b', c: 'c' }, current, p.id)
      : landmark(graph.vars, current, params[index].id));
    if (!mark || mark.value < p.min || mark.value > p.max) return [];
    if (mark.value !== 0 && Math.abs(mark.value) < 1e-8) return [];
    return [{ id: mark.key, label: t('sandbox.' + mark.key), value: mark.value }];
  };
  const describe = (state: Record<string, number>) => {
    const inputs = params.map(p => p.label + ' = ' + parameterText(p, state[p.id]));
    if (sandbox.template === 'threshold-axis') inputs.push(evaluateRuleSandbox(sandbox, state).title);
    if (model) {
      for (const r of calculate(model, state)) {
        const output = r.result ? displayAmount(r.result) + (r.step.unit ?? '') : t('sandbox.unavailable');
        inputs.push(r.step.label + ' = ' + output + (r.verdict ? ' (' + r.verdict + ')' : ''));
      }
    }
    return inputs.join(' · ');
  };
  const before = plane ? describeFigure(plane.shape, plane.points, t) : original ? equation(original) : describe(initial);
  const after = plane && points ? describeFigure(plane.shape, points, t) : current ? equation(current) : describe(values);
  const question = t('sandbox.question', { before, after });
  const inputs = { values, points, expanded };
  const valid = !invalidVerdicts.length && validInputs(sandbox, inputs);
  const initialVerdict = sandbox.template === 'threshold-axis' ? evaluateRuleSandbox(sandbox, initial) : null;
  // A pointer event can also blur a different numeric input. Merge both
  // edits into the latest state instead of replacing it with a rendered snapshot.
  const adjust = (targets: string[], input: number) => {
    const value = graph && Math.abs(input) < 1e-8 ? 0 : input;
    setValues(prev => {
      if (targets.every(key => prev[key] === value)) return prev;
      const next = { ...prev };
      for (const key of targets) next[key] = value;
      return next;
    });
  };
  const controlsView = (
    <div className="sandbox-controls">
      {extra.length > 0 && (
        <div className="sandbox-explore">
          <span>{expanded ? t('sandbox.independent') : extra.map(p => p.id + ' = ' + values[p.id]).join(' · ')}</span>
          <button type="button" data-testid="sandbox-expand" aria-expanded={expanded}
            aria-controls={controlsId} onClick={() => setExpanded(prev => !prev)}>
            {t(expanded ? 'sandbox.collapse' : 'sandbox.expand')}
          </button>
        </div>
      )}
      <div id={controlsId} className={expanded ? 'sandbox-expanded' : undefined}>
        {visible.map((p, index) => p.options ? (
          <label key={p.id} className="sandbox-parameter sandbox-option">
            <span>{p.label}</span>
            <select data-testid="sandbox-option" value={values[p.id]}
              onChange={event => adjust([p.id], Number(event.currentTarget.value))}>
              {p.options.map(o => <option value={o.value} key={o.value}>{o.label}</option>)}
            </select>
          </label>
        ) : (
          <ParameterControl
            key={p.id}
            param={expanded ? { ...p, label: t('sandbox.coefficient.' + p.id) } : p}
            value={values[p.id]}
            fixed={markersFor(p, index)}
            onChange={v => adjust(graphControls?.[index].targets ?? [p.id], v)}
          />
        ))}
      </div>
    </div>
  );
  const verdictView = verdict && (
    <div className="sandbox-verdict" data-testid="sandbox-verdict" data-tone={verdict.tone}>
      <div
        className="sandbox-verdict-title"
        data-testid="sandbox-verdict-title"
        aria-live="polite"
      >
        {verdict.title}
      </div>
      <div className="sandbox-verdict-detail" data-testid="sandbox-verdict-detail">
        {verdict.detail}
      </div>
      <div className="sandbox-current-value" data-testid="sandbox-current-value">
        {param.label}：{values[param.id]}{param.unit}
        {compare && initialVerdict && <div data-testid="sandbox-initial-verdict">
          {t('sandbox.initial')} · {parameterText(param, param.value)} · {initialVerdict.title}
        </div>}
      </div>
    </div>
  );
  const { layout } = sandbox;
  const arrange: Arrange | undefined = layout ? parts => (
    <SandboxLayout layout={layout} sandbox={sandbox} values={values} expanded={expanded}
      onAdjust={adjust} controls={controlsView} parts={parts} />
  ) : undefined;
  // A vertical translation changes c alone. Never silently decouple linked coefficients.
  const offset = arrange && graphControls?.find(p => p.id === 'c' && p.targets.length === 1);
  const graphView = graph && current && original && (
    <SandboxGraph graph={graph} current={current} initial={original} compare={compare} arrange={arrange}
      onShift={offset ? input => adjust(['c'], snapSandboxValue(input, offset)) : undefined} />
  );
  const calculationView = model && readings && (
    <SandboxResults model={model} readings={readings} values={values} arrange={arrange}
      initial={compare ? initial : undefined} onChange={setValues} />
  );

  return (
    <div className="sandbox-card" data-testid="sandbox-card">
      <div className="sandbox-heading">
        <div className="sandbox-card-title" data-testid="sandbox-title">
          {replay ? t('sandbox.trialReplay') : exploring ? t('sandbox.exploreTitle') : sandbox.title}
        </div>
        <button type="button" aria-pressed={compare} data-testid="sandbox-compare"
          onClick={() => setCompare(!compare)} >{t(graph || plane ? 'sandbox.compare' : 'sandbox.compareValues')}</button>
        {replay && <button type="button" data-testid="sandbox-restore" onClick={() => {
          setValues(replay.values); setPoints(replay.points); setCompare(replay.compare); setExpanded(replay.expanded);
          setScenarios(replay.scenarios ?? []);
        }}>{t('sandbox.trialRestore')}</button>}
        <button type="button" data-testid="sandbox-reset" disabled={!changed && !compare}
          onClick={() => { setValues(initial); setPoints(plane?.points); setCompare(false); }}>{t('sandbox.reset')}</button>
      </div>
      {plane && points ? (
        <SandboxPlane shape={plane.shape} points={points} initial={plane.points} compare={compare}
          onMove={setPoints} resultFirst={layout?.order[0] === 'result'} />
      ) : arrange ? (
        graphView ?? calculationView ?? arrange({ result: verdictView })
      ) : (
        <>
          <div className={graph || model ? 'sandbox-explorer' : undefined}>
            {graphView}
            {controlsView}
            {calculationView}
          </div>
          {verdictView}
        </>
      )}
      {invalidVerdicts.length > 0 && (
        <div className="sandbox-invalid" data-testid="sandbox-invalid">
          <div className="sandbox-invalid-hint">{t('sandbox.invalidVerdict')}</div>
          {invalidVerdicts.map((invalid) => (
            <div
              className="sandbox-invalid-item"
              data-testid="sandbox-invalid-verdict"
              key={invalid.index}
            >
              {invalid.reason}
            </div>
          ))}
        </div>
      )}

      {proposals === null && !scenarios.length && (
        <div className="sandbox-invalid" data-testid="sandbox-bad-scenarios">{t('sandbox.badScenarios')}</div>
      )}
      <div className="sandbox-footer">
        <SandboxScenarios sandbox={sandbox} current={inputs} valid={valid} scenarios={scenarios}
          onChange={setScenarios} onAsk={onAsk} onApply={state => {
            setValues(state.values);
            setPoints(state.points);
            setExpanded(state.expanded);
          }} />
        {sources.length > 0 && (
          <div className="sandbox-sources" data-testid="sandbox-sources" onClick={handleProseClick}>
            <div className="quiz-section-label">{t('quiz.sources')}</div>
            {rows.map(source => (
              <div className="quiz-source-row" key={source.path}>
                <button
                  type="button"
                  className="kb-wiki-link quiz-source"
                  data-testid="sandbox-source"
                  data-file-path={source.path}
                  title={source.path}
                >
                  {source.label.replace(/\.md$/i, '') || source.path}
                </button>
                {source.quotes.map(quote => <span key={quote} className="quiz-source-quote">{quote}</span>)}
              </div>
            ))}
          </div>
        )}
        {!replay && <SaveSandbox snapshot={{ sandbox, ...inputs, compare, scenarios }} before={before} after={after}
          sources={[...sources, ...(initialVerdict?.sources ?? [])]}
          valid={valid} />}
        {onAsk && (
          <button type="button" className="sandbox-ask" data-testid="sandbox-ask" disabled={!changed} title={question}
            onClick={() => onAsk(question)}>{t('sandbox.ask')}</button>
        )}
      </div>
    </div>
  );
}
