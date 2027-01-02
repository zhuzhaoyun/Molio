import { useId, useLayoutEffect, useMemo, useState } from 'react';
import { useI18n } from '../i18n';
import { SandboxSources } from './SandboxSources';
import { CalculationAgreement, CalculationConflict } from './CalculationReview';
import { checkCalculation, type CalculationCheck } from '../utils/calculationCheck';
import { useTrialMemory, type TrialOwner } from './trialMemory';
import { SaveSandbox } from './SaveSandbox';
import type { ChatSandbox } from './openui/experiment';
import { useOpenUIPreference } from '../utils/openUIEnabled';
import { LinkedViews } from './openui/LinkedViews';
import { readViewNote, viewsPrefix } from '../utils/calculationViews';
import { ParameterControl } from './ParameterControl';
import { notePrefix, OpenUIBlock, OpenUINote, type SharedControls } from './openui/OpenUIBlock';
import { SandboxScenarios } from './SandboxScenarios';
import { SandboxResults } from './SandboxResults';
import { calculate, displayAmount, parameterText } from '../utils/sandboxCalculation';
import { readAlternatives, readSharedSnapshot, sharedPrefix, readSnapshot, validInputs, type Scenario, type Snapshot } from '../utils/sandboxSnapshot';
import { SandboxPlane, describeFigure } from './SandboxPlane';
import { SandboxGraph } from './SandboxGraph';
import { coefficientControls, equation, landmark, type Polynomial } from '../utils/sandboxGeometry';
import { SandboxLayout, type Arrange } from './SandboxLayout';
import { CodeBlock } from './CodeBlock';
import {
  snapSandboxValue,
  evaluateRuleSandbox,
  type SandboxFixed,
  type SandboxParam,
  type Sandbox,
  type InvalidSandboxVerdict,
} from '../utils/ruleSandbox';

interface Props {
  memory: TrialOwner;
  parsed: ChatSandbox | undefined;
  prose?: string;
  panel?: string;
  /** 围栏内的原始 JSON 文本。 */
  raw: string;
  /** 围栏是否已闭合。 */
  complete: boolean;
  /** 该消息是否仍在流式输出。 */
  streaming?: boolean;
  onAsk?: (text: string) => void;
}

/** Local-only adjustments. Only an explicit follow-up sends the selected values. */
export function SandboxCard({ raw, complete, streaming, onAsk, memory, parsed, panel, prose }: Props) {
  const { t } = useI18n();
  const { enabled } = useOpenUIPreference();
  const checks = useMemo(() => {
    if (!prose || !parsed?.ok || parsed.sandbox.template !== 'calculation' || (parsed.group && !enabled)) return [];
    return checkCalculation(prose, parsed.group ?? parsed.sandbox);
  }, [prose, parsed, enabled]);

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

  const conflict = checks.find(check => !check.agrees);
  if (conflict && parsed.sandbox.template === 'calculation') {
    return <CalculationConflict check={conflict} sources={parsed.sandbox.sources} memory={memory} onAsk={onAsk} />;
  }
  if (parsed.group) {
    // A later panel decorates the same views. Preserve the user's first drag.
    return <LinkedViews key={raw} raw={raw} group={parsed.group} checks={checks} panel={panel} memory={memory} onAsk={onAsk} />;
  }

  // 内容身份变了（同一位置被重新生成）就整体重挂载，滑杆回到新块的初值，
  // 不会把上一块的取值残留过来。
  const sandbox = parsed.sandbox;
  const render = (shared?: SharedControls) => <SandboxBody key={raw} memory={memory} sandbox={sandbox} checks={checks}
    rawAlternatives={parsed.rawAlternatives} invalidVerdicts={parsed.invalidVerdicts} onAsk={onAsk} shared={shared} />;
  if (panel && parsed.sandbox.template === 'calculation') {
    return <OpenUIBlock key={raw + panel} code={panel} complete memory={memory} onAsk={onAsk}
      binding={{ sources: parsed.sandbox.sources, render }} />;
  }
  return render();
}

function coefficients(values: Record<string, number>): Polynomial {
  return [values.a, values.b, values.c];
}

export function SandboxNote({ content }: { content: string }) {
  const { enabled: openUIEnabled } = useOpenUIPreference();
  const replay = useMemo(() => readSnapshot(content), [content]);
  if (openUIEnabled && content.startsWith(viewsPrefix)) {
    const saved = readViewNote(content);
    return saved ? <section className="sandbox-replay" data-testid="sandbox-replay">
      <LinkedViews key={content.split('\n', 1)[0]} group={saved.group} panel={saved.code} replay={saved} />
    </section> : null;
  }
  if (openUIEnabled && content.startsWith(notePrefix)) return <OpenUINote content={content} />;
  if (openUIEnabled && content.startsWith(sharedPrefix)) {
    const saved = readSharedSnapshot(content);
    if (!saved) return null;
    const { snapshot, code, values, sources } = saved;
    return <section className="sandbox-replay" data-testid="sandbox-replay">
      <OpenUIBlock key={content.split('\n', 1)[0]} code={code} complete replay={{ values }}
        binding={{ sources, render: shared => <SandboxBody sandbox={snapshot.sandbox} invalidVerdicts={[]}
          replay={snapshot} shared={shared} /> }} />
    </section>;
  }
  if (!replay) return null;
  return (
    <section data-testid="sandbox-replay">
      <SandboxBody key={content.split('\n', 1)[0]} sandbox={replay.sandbox} invalidVerdicts={[]} replay={replay} />
    </section>
  );
}

function SandboxBody({ sandbox, rawAlternatives, invalidVerdicts, onAsk, memory, replay, shared, checks }: {
  checks?: CalculationCheck[];
  shared?: SharedControls;
  memory?: Props['memory'];
  replay?: Snapshot;
  rawAlternatives?: unknown;
  sandbox: Sandbox;
  invalidVerdicts: InvalidSandboxVerdict[];
  onAsk?: Props['onAsk'];
}) {
  const { t } = useI18n();
  const controlsId = useId();
  const graph = sandbox.template === 'geometry-2d' ? sandbox : null;
  const plane = sandbox.template === 'plane-geometry' ? sandbox : null;
  const params = 'params' in sandbox ? sandbox.params : [];
  const controls = useMemo(() => graph && coefficientControls(graph), [graph]);
  const all = controls?.all ?? params;
  const initial = useMemo(() => Object.fromEntries(all.map(p => [p.id, p.value])), [all]);
  const trial = useTrialMemory(memory);
  const saved = replay ?? trial.inputs;
  const [values, setValues] = useState(saved?.values ?? initial);
  const [points, setPoints] = useState(saved?.points ?? plane?.points);
  const [expanded, setExpanded] = useState(saved?.expanded ?? false);
  const [proposals] = useState(() => readAlternatives(sandbox,
    { values: initial, points: plane?.points, expanded: false }, rawAlternatives));
  // With verified comparison presets, retain the original outline on the first
  // edit. A restored trial or an explicit toggle always has the final say.
  const [compare, setCompare] = useState(saved?.compare ?? (!!(graph || plane) && !!proposals?.length));
  const [scenarios, setScenarios] = useState<Scenario[]>(saved?.scenarios ?? proposals ?? []);
  useLayoutEffect(() => {
    if (!replay) trial.inputs = { values, compare, expanded, points, scenarios };
  }, [trial, replay, values, compare, expanded, points, scenarios]);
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
  const question = shared ? t('openui.jointQuestion', { after, summary: shared.summary })
    : t('sandbox.question', { before, after });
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
        {visible.map((p, index) => (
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
  // Reuse the final reading. The host keeps ownership of its decimal value and threshold.
  const final = shared && readings?.at(-1);
  const result = final?.result
    ? [displayAmount(final.result) + (final.step.unit ?? ''), final.verdict].filter(Boolean).join(' · ')
    : t('sandbox.unavailable');
  const calculationView = model && readings && (
    <SandboxResults model={model} readings={readings} values={values} arrange={arrange}
      initial={compare ? initial : undefined} onChange={shared ? undefined : setValues} />
  );

  const experiment = plane && points ? (
    <SandboxPlane shape={plane.shape} points={points} initial={plane.points} compare={compare}
      onMove={setPoints} resultFirst={layout?.order[0] === 'result'} />
  ) : arrange ? graphView ?? calculationView ?? arrange({ result: verdictView }) : (
    <>
      <div className={graph || model ? 'sandbox-explorer' : undefined}>
        {graphView}
        {controlsView}
        {calculationView}
      </div>
      {verdictView}
    </>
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
          shared?.reset(true);
          setScenarios(replay.scenarios ?? []);
        }}>{t('sandbox.trialRestore')}</button>}
        <button type="button" data-testid="sandbox-reset" disabled={!changed && !compare && !shared?.changed}
          onClick={() => { shared?.reset(); setValues(initial); setPoints(plane?.points); setCompare(false); }}>{t('sandbox.reset')}</button>
      </div>
      {(graph || plane) && scenarios.length > 1 && (
        <div className="sandbox-compare-guide" data-testid="sandbox-compare-guide">
          {compare
            ? t(changed ? 'sandbox.originalDashed' : 'sandbox.originalReady')
            : t('sandbox.originalHidden', { action: t('sandbox.compare') })}
        </div>
      )}
      {shared ? shared.render(experiment, result) : experiment}
      <CalculationAgreement checks={checks} />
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
          onChange={setScenarios} onAsk={onAsk && shared ? text => onAsk(text + '\n' + shared.summary) : onAsk}
          onApply={state => {
            setValues(state.values);
            setPoints(state.points);
            setExpanded(state.expanded);
          }} />
        <SandboxSources sources={sources} evidence={shared ? memory ?? null : undefined} />
        {!replay && <SaveSandbox trial={trial} snapshot={{ sandbox, ...inputs, compare, scenarios }} before={before} after={after}
          sources={[...sources, ...(initialVerdict?.sources ?? [])]}
          valid={valid} shared={shared} />}
        {onAsk && (
          <button type="button" className="sandbox-ask" data-testid="sandbox-ask" disabled={!changed && !shared} title={question}
            onClick={() => onAsk(question)}>{t(shared ? 'openui.ask' : 'sandbox.ask')}</button>
        )}
      </div>
    </div>
  );
}
