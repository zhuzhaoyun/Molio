import { useMemo, type PointerEvent } from 'react';
import { useI18n } from '../i18n';
import { sandboxKeyValue, snapSandboxValue, type CalculationSandbox, type GraphRange, type SandboxParam } from '../utils/ruleSandbox';
import { calculate, displayAmount, parameterText, type Reading } from '../utils/sandboxCalculation';
import { curveRange, curveStroke, sampleCurve, sampleTrend } from '../utils/sandboxTrend';

const comparators = { '>=': '≥', '<=': '≤', '==': '=', '!=': '≠', '>': '>', '<': '<' };

interface Props {
  model: CalculationSandbox;
  axis: SandboxParam;
  values: Record<string, number>;
  onChange: (next: number) => void;
  curve?: { range?: GraphRange; reading: Reading };
}

export function SandboxTrend({ model, axis, values, onChange, curve }: Props) {
  const { t } = useI18n();
  // A cursor move changes the selected reading, never the curve itself.
  const shape = JSON.stringify({ ...values, [axis.id]: axis.value });
  const continuous = !!curve;
  const fixed = curve?.range;
  const reference = useMemo(() => continuous && !fixed
    ? sampleCurve(model, axis, Object.fromEntries(model.params.map(p => [p.id, p.value]))) : [],
  [model, axis, continuous, fixed]);
  const plot = useMemo(() => {
    if (!continuous) return null;
    const points = sampleCurve(model, axis, JSON.parse(shape));
    const range = fixed ?? curveRange(reference, points);
    return { range, path: curveStroke(points, ...range) };
  }, [continuous, model, axis, shape, fixed, reference]);
  const samples = useMemo(() => continuous ? [] : sampleTrend(model, axis, JSON.parse(shape)), [model, axis, shape, continuous]);
  const current = values[axis.id];
  const { step, result } = curve?.reading ?? calculate(model, values).at(-1)!;
  const reading = result ? displayAmount(result) + (step.unit ?? '') : '—';
  const input = parameterText(axis, current);
  const numbers = samples.map(p => p.output ?? 0);
  // Include a typed input between stops in the vertical scale too.
  const lo = plot?.range[0] ?? Math.min(0, ...numbers, result?.toNumber() ?? 0);
  const hi = plot?.range[1] ?? Math.max(0, ...numbers, result?.toNumber() ?? 0);
  const path = plot?.path;
  const outside = !!result && (result.lt(lo) || result.gt(hi));
  const x = (n: number) => 100 * (n - axis.min) / (axis.max - axis.min) + '%';
  const y = (n: number) => (lo === hi ? 50 : 8 + 84 * (hi - n) / (hi - lo)) + '%';
  const bound = step.condition?.value;
  const limit = typeof bound === 'number' && bound >= lo && bound <= hi ? bound : undefined;
  const ticks = lo === hi ? [lo] : [lo, hi];
  if (continuous && lo < hi) {
    for (const fraction of [.25, .5, .75]) ticks.push(lo + (hi - lo) * fraction);
  }
  const middle = limit ?? 0;
  if (!continuous && Math.min(hi - middle, middle - lo) > .18 * (hi - lo)) ticks.push(middle);
  const move = (e: PointerEvent<HTMLDivElement>) => {
    const { left, width } = e.currentTarget.getBoundingClientRect();
    if (!width) return;
    const next = snapSandboxValue(axis.min + (e.clientX - left) / width * (axis.max - axis.min), axis);
    if (next !== current) onChange(next);
  };
  return (
    <div className="sandbox-trend" data-testid="sandbox-trend">
      <div><span>{axis.label} <b>{input}</b></span><span>{step.label} <b>{reading}</b></span></div>
      <div className="sandbox-trend-chart">
        <div className="sandbox-trend-ticks" aria-hidden="true">
          {ticks.map(tick => <span key={tick} style={{ top: y(tick) }}>
            {Number(tick.toPrecision(5)) === tick ? tick : '≈' + Number(tick.toPrecision(5))}
          </span>)}
        </div>
        <div role="slider" tabIndex={0} className="sandbox-trend-axis" data-testid="sandbox-trend-axis"
          aria-label={t('sandbox.trendLabel', { input: axis.label, output: step.label })}
          aria-valuemin={axis.min} aria-valuemax={axis.max} aria-valuenow={current} aria-valuetext={input + ' · ' + reading}
          onPointerDown={e => {
            if (e.button !== 0 || !e.isPrimary) return;
            e.currentTarget.focus({ preventScroll: true });
            e.currentTarget.setPointerCapture(e.pointerId);
            if (e.pointerType !== 'touch') move(e);
          }}
          onPointerMove={e => { if (e.currentTarget.hasPointerCapture(e.pointerId)) move(e); }}
          onPointerUp={e => { if (e.currentTarget.hasPointerCapture(e.pointerId)) move(e); }}
          onKeyDown={e => {
            const next = sandboxKeyValue(axis, current, e.key);
            if (next === null) return;
            e.preventDefault();
            onChange(next);
          }}>
          <svg width="100%" height={continuous ? 208 : 124} aria-hidden="true">
            {continuous && <>
              {ticks.map(v => <line key={v} x1="0" x2="100%" y1={y(v)} y2={y(v)} stroke="var(--border)" />)}
              {[0, 25, 50, 75, 100].map(v => <line key={v} x1={v + '%'} x2={v + '%'} y1="8%" y2="92%" stroke="var(--border)" />)}
              {axis.min <= 0 && axis.max >= 0 &&
                <line x1={x(0)} x2={x(0)} y1="8%" y2="92%" stroke="var(--text-muted)" />}
            </>}
            {lo <= 0 && hi >= 0 && <line x1="0" x2="100%" y1={y(0)} y2={y(0)} stroke={continuous ? 'var(--text-muted)' : 'var(--border-strong)'} />}
            {continuous ? <svg viewBox="0 0 1000 1000" preserveAspectRatio="none" width="100%" height="100%">
              <path data-testid="sandbox-curve" d={path} fill="none" stroke="var(--accent)"
                strokeWidth="2.5" strokeLinejoin="round" vectorEffect="non-scaling-stroke" />
            </svg> : samples.map(({ input: v, output }) => output !== null && (
              <g key={v} stroke="var(--accent)">
                <line x1={x(v)} x2={x(v)} y1={y(0)} y2={y(output)} strokeOpacity=".28" strokeWidth="3" />
                <circle cx={x(v)} cy={y(output)} r="2.5" fill="var(--bg)" />
              </g>
            ))}
            {limit !== undefined &&
              <line x1="0" x2="100%" y1={y(limit)} y2={y(limit)} stroke="var(--text-muted)" strokeDasharray="5 4" />}
            {continuous && [0, .25, .5, .75, 1].map(f => (
              <text key={f} x={100 * f + '%'} y="100%" textAnchor={f === 0 ? 'start' : f === 1 ? 'end' : 'middle'}
                fill="var(--text-muted)" fontSize="10">{Number((axis.min + f * (axis.max - axis.min)).toPrecision(4))}</text>
            ))}
            <line x1={x(current)} x2={x(current)} y1={continuous ? '8%' : '0'} y2={continuous ? '92%' : '100%'} stroke="var(--accent)" strokeDasharray="3 3" />
            {result && !outside && <circle cx={x(current)} cy={y(result.toNumber())} r="6" strokeWidth="2"
              fill="var(--accent)" stroke="var(--bg)" />}
          </svg>
        </div>
      </div>
      {continuous && (outside || !path) && <div role="status">{t(outside ? 'openui.outsidePoint' : 'sandbox.outside')}</div>}
      <div className="sandbox-trend-scale">
        {!continuous && <span>{parameterText(axis, axis.min)}</span>}
        <span>{t('sandbox.dragTrend')}</span>
        {continuous && step.condition && limit !== undefined && (
          <span data-testid="sandbox-trend-boundary">
            {t('openui.boundary', { rule: comparators[step.condition.op] + ' ' + limit + (step.unit ?? '') })}
          </span>
        )}
        {!continuous && <span>{parameterText(axis, axis.max)}</span>}
      </div>
    </div>
  );
}
