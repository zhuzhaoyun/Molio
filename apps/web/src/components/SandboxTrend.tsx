import { useMemo, type PointerEvent } from 'react';
import { useI18n } from '../i18n';
import { sandboxKeyValue, snapSandboxValue, type CalculationSandbox, type SandboxParam } from '../utils/ruleSandbox';
import { calculate, displayAmount, parameterText } from '../utils/sandboxCalculation';
import { sampleTrend } from '../utils/sandboxTrend';

interface Props {
  model: CalculationSandbox;
  axis: SandboxParam;
  values: Record<string, number>;
  onChange: (next: number) => void;
}

export function SandboxTrend({ model, axis, values, onChange }: Props) {
  const { t } = useI18n();
  const samples = useMemo(() => sampleTrend(model, axis, values), [model, axis, values]);
  const current = values[axis.id];
  const { step, result } = calculate(model, values).at(-1)!;
  const reading = result ? displayAmount(result) + (step.unit ?? '') : '—';
  const input = parameterText(axis, current);
  const numbers = samples.map(p => p.output ?? 0);
  // Include a typed input between stops in the vertical scale too.
  const lo = Math.min(0, ...numbers, result?.toNumber() ?? 0);
  const hi = Math.max(0, ...numbers, result?.toNumber() ?? 0);
  const x = (n: number) => 100 * (n - axis.min) / (axis.max - axis.min) + '%';
  const y = (n: number) => (lo === hi ? 50 : 8 + 84 * (hi - n) / (hi - lo)) + '%';
  const bound = step.condition?.value;
  const limit = typeof bound === 'number' && bound >= lo && bound <= hi ? bound : undefined;
  const ticks = lo === hi ? [lo] : [lo, hi];
  const middle = limit ?? 0;
  if (Math.min(hi - middle, middle - lo) > .18 * (hi - lo)) ticks.push(middle);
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
          <svg width="100%" height="124" aria-hidden="true">
            <line x1="0" x2="100%" y1={y(0)} y2={y(0)} stroke="var(--border-strong)" />
            {samples.map(({ input: v, output }) => output !== null && (
              <g key={v} stroke="var(--accent)">
                <line x1={x(v)} x2={x(v)} y1={y(0)} y2={y(output)} strokeOpacity=".28" strokeWidth="3" />
                <circle cx={x(v)} cy={y(output)} r="2.5" fill="var(--bg)" />
              </g>
            ))}
            {limit !== undefined &&
              <line x1="0" x2="100%" y1={y(limit)} y2={y(limit)} stroke="var(--text-muted)" strokeDasharray="5 4" />}
            <line x1={x(current)} x2={x(current)} y1="0" y2="100%" stroke="var(--accent)" strokeDasharray="3 3" />
            {result && <circle cx={x(current)} cy={y(result.toNumber())} r="6" strokeWidth="2"
              fill="var(--accent)" stroke="var(--bg)" />}
          </svg>
        </div>
      </div>
      <div className="sandbox-trend-scale">
        <span>{parameterText(axis, axis.min)}</span>
        <span>{t('sandbox.dragTrend')}</span>
        <span>{parameterText(axis, axis.max)}</span>
      </div>
    </div>
  );
}
