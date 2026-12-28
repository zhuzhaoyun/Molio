import { useLayoutEffect, useMemo, useState } from 'react';
import { useI18n } from '../../i18n';
import { calculate, displayAmount, parameterText, type Reading } from '../../utils/sandboxCalculation';
import {
  activeInputs, changeInput, initialInputs, validViewInputs, viewFormula, viewsPrefix,
  type CalculationViews, type ViewInputs,
} from '../../utils/calculationViews';
import { encodeTrialMarker } from '../../utils/sandboxSnapshot';
import { useTrialMemory, type TrialOwner } from '../trialMemory';
import { ParameterControl } from '../ParameterControl';
import { SandboxSources } from '../SandboxSources';
import { SandboxTrend } from '../SandboxTrend';
import { plain, SaveTrial } from '../SaveSandbox';
import { OpenUIBlock, type SharedControls } from './OpenUIBlock';

interface Props {
  group: CalculationViews;
  panel?: string;
  memory?: TrialOwner;
  onAsk?: (text: string) => void;
  replay?: { values: unknown; inputs: ViewInputs };
}

// An explicit views collection already specifies an ordered set of choices.
// A lone collection can use the same OpenUI controls without a second fence.
// Validate this projection through the same AST gate as a supplied panel.
function defaultPanel({ spec }: CalculationViews) {
  const labels = spec.views.map(v => v.label);
  const sources = spec.sources.map(s => 'Source(' + JSON.stringify(s.path) + ')');
  return [
    'root = Col([Title(' + JSON.stringify(spec.title) + '), SegmentedControl($view, ' +
      JSON.stringify(labels) + ', true), Calculation(), Text($result), ' + sources.join(', ') + '])',
    '$view = ' + JSON.stringify(labels[0]), '$result = ""',
  ].join('\n');
}

export function LinkedViews(props: Props) {
  const { group, panel, replay, memory, onAsk } = props;
  return <OpenUIBlock code={panel ?? defaultPanel(group)} complete replay={replay} memory={memory} onAsk={onAsk}
    binding={{ sources: group.spec.sources, group,
      render: controls => controls ? <Explorer {...props} controls={controls} /> : null }} />;
}

function Explorer({ group, replay, memory, onAsk, controls }: Props & { controls: SharedControls }) {
  const { t } = useI18n();
  const { spec, models } = group;
  const trial = useTrialMemory(memory);
  const identity = useMemo(() => JSON.stringify([spec, controls.code]), [spec, controls.code]);
  const initial = useMemo(() => initialInputs(group), [group]);
  const [inputs, setInputs] = useState(() => replay?.inputs ??
    (trial.views?.identity === identity ? trial.views.inputs : initial));
  useLayoutEffect(() => {
    if (!replay) trial.views = { identity, inputs };
  }, [trial, identity, replay, inputs]);

  // The SDK owns the selected label and auxiliary controls. Never mirror the
  // selector in React. A single projection drives the plot, text and actions.
  const index = spec.views.findIndex(v => v.label === controls.values.$view);
  const view = spec.views[index], model = models[index];
  const axis = model.params.find(p => p.id === view.axis)!;
  const params = model.params.filter(p => p.id !== axis.id);
  const current = activeInputs(inputs, index);
  const final = calculate(model, current).at(-1)!;
  const reading = ({ step, result, verdict }: Reading) => step.label + ' = ' +
    (result ? displayAmount(result) + (step.unit ?? '') : t('sandbox.unavailable')) +
    (verdict ? ' · ' + verdict : '');
  const describe = (i: number, last?: Reading) => {
    const values = activeInputs(inputs, i);
    return [spec.views[i].label, ...models[i].params.map(p => p.label + ' = ' + parameterText(p, values[p.id])),
      reading(last ?? calculate(models[i], values).at(-1)!)].join(' · ');
  };
  const adjust = (id: string, value: number) => setInputs(prev => changeInput(group, prev, index, id, value));
  const valid = useMemo(() => validViewInputs(group, inputs), [group, inputs]);
  const question = t('openui.graphQuestion', { after: describe(index, final), summary: controls.summary });
  const result = axis.label + ' = ' + parameterText(axis, current[axis.id]) + ' · ' + reading(final);
  const formula = viewFormula(model, axis, current);
  const graph = <div key={index} className={params.length ? 'sandbox-explorer' : undefined}>
    <div className="sandbox-plot">
      {formula && <strong data-testid="sandbox-equation">{formula}</strong>}
      <SandboxTrend model={model} values={current} axis={axis} curve={{ range: view.yRange, reading: final }}
        onChange={value => adjust(axis.id, value)} />
    </div>
    {params.length > 0 && <div className="sandbox-controls sandbox-expanded">
      {params.map(p => <div key={p.id} data-scope={Object.hasOwn(inputs.shared, p.id) ? 'shared' : 'local'}>
        <ParameterControl param={p} value={current[p.id]} onChange={v => adjust(p.id, v)} />
      </div>)}
    </div>}
  </div>;

  return <section className="sandbox-card sandbox-views" data-testid="sandbox-views" data-chat-local="">
    {controls.render(graph, result, current)}
    {!valid && <div className="sandbox-invalid" role="status" data-testid="sandbox-view-invalid">
      {t('openui.invalidGraph', { names: models.flatMap((m, i) =>
        calculate(m, activeInputs(inputs, i)).some(r => !r.result) ? [spec.views[i].label] : []).join('、') })}
    </div>}
    <div className="sandbox-view-actions">
      {spec.params.length > 0 && <span data-testid="sandbox-shared-inputs">
        {t('openui.sharedInputs', { names: spec.params.map(p => p.label).join(' · ') })}
      </span>}
      <button type="button" className="sandbox-ask" data-testid="sandbox-reset"
        disabled={!controls.changed && JSON.stringify(inputs) === JSON.stringify(initial)}
        onClick={() => { setInputs(initial); controls.reset(); }}>{t('openui.resetViews')}</button>
      {replay && <button type="button" className="sandbox-ask" data-testid="sandbox-restore"
        onClick={() => { setInputs(replay.inputs); controls.reset(true); }}>{t('sandbox.trialRestore')}</button>}
    </div>
    <div className="sandbox-footer">
      <SandboxSources sources={spec.sources} evidence={memory ?? null} collapsibleQuotes />
      {!replay && <SaveTrial name={spec.title} trial={trial} showPrevious ready={valid}
        inputs={[identity, inputs, controls.values]} build={() => ({
          marker: encodeTrialMarker(viewsPrefix, { spec, inputs, code: controls.code, values: controls.values }),
          sources: spec.sources,
          lines: [plain(controls.summary), ...models.map((_, i) => plain(describe(i)))],
        })} />}
      {onAsk && <button type="button" className="sandbox-ask" data-testid="sandbox-ask"
        title={question} onClick={() => onAsk(question)}>{t('openui.ask')}</button>}
    </div>
  </section>;
}
