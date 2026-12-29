import { useI18n } from '../i18n';
import type { CalculationSandbox } from '../utils/ruleSandbox';
import { calculate, calculationTrial, displayAmount, parameterText, type Reading } from '../utils/sandboxCalculation';
import { SandboxPrediction } from './SandboxPrediction';
import type { Arrange } from './SandboxLayout';

type Values = Record<string, number>;
export function SandboxResults({ model, readings, values, initial, onChange, arrange }: {
  model: CalculationSandbox; readings: Reading[]; values: Values; initial?: Values; onChange?: (values: Values) => void;
  arrange?: Arrange;
}) {
  const { t } = useI18n();
  const baseline = initial && calculate(model, initial);
  const final = readings[readings.length - 1];
  const trial = onChange && calculationTrial(model, values, final);
  const output = (r: Reading) => r.result ? displayAmount(r.result) + (r.step.unit ?? '') : '—';
  const rows = readings.map((r, i) => {
    const previous = baseline?.[i];
    const delta = r.result && previous?.result && r.result.minus(previous.result);
    return (
      <div key={r.step.id} className="sandbox-result" data-testid="sandbox-result" data-step={r.step.id}>
        <div><span>{r.step.label}</span><strong data-testid="sandbox-output">{output(r)}</strong></div>
        {(!arrange || r !== final) && <small>{r.formula}</small>}
        {r.rule && <div className="sandbox-condition"><span>{r.step.label} {r.rule}</span>
          <b data-testid="sandbox-condition">{r.verdict}</b></div>}
        {(!r.result || (r.rule && !r.verdict)) && <span role="status">{t('sandbox.unavailable')}</span>}
        {previous && <small data-testid="sandbox-delta">
          {t('sandbox.initial')} {output(previous)} {previous.verdict}
          {delta && ' · Δ ' + (delta.gt(0) ? '+' : '') + displayAmount(delta) + (r.step.unit ?? '')}
        </small>}
      </div>
    );
  });
  const prediction = onChange && trial && (
    <SandboxPrediction state={values} apply={onChange} trial={{
      next: trial.next, direction: trial.after.comparedTo(trial.before),
      question: t('sandbox.predictValue', { name: trial.param.label, from: parameterText(trial.param, trial.from),
        to: parameterText(trial.param, trial.to), result: final.step.label }),
      explanation: final.step.label + ' · ' + displayAmount(trial.before) + ' → ' + displayAmount(trial.after) +
        ' ' + (final.step.unit ?? '') + ' · Δ ' + displayAmount(trial.after.minus(trial.before)),
    }} />
  );
  if (arrange) return <>
    {arrange({
      result: <div aria-live="polite" data-testid="sandbox-results">{rows.at(-1)}</div>,
      revealSteps: readings.some(r => !r.result || (r.rule && !r.verdict)),
      formula: <div className="sandbox-steps">
        {rows.slice(0, -1)}
        <div>{final.step.label} = {final.formula} = {output(final)}</div>
      </div>,
    })}
    {prediction}
  </>;
  return (
    <div className="sandbox-results" data-testid="sandbox-results">
      <div aria-live="polite">{rows}</div>
      {prediction}
    </div>
  );
}
