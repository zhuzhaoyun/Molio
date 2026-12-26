import { useEffect, useRef, useState } from 'react';
import { useI18n } from '../i18n';
import type { GeometrySandbox, GraphRange } from '../utils/ruleSandbox';
import type { Arrange } from './SandboxLayout';
import { analyzeCurve, curveStatus, curvePath, equation, type Polynomial } from '../utils/sandboxGeometry';

function ticks([min, max]: GraphRange, count: number) {
  const step = (max - min) / count;
  const base = 10 ** Math.floor(Math.log10(step));
  const spacing = ([1, 2, 5].find(n => n * base >= step) ?? 10) * base;
  const first = Math.ceil(min / spacing);
  return Array.from({ length: count + 1 }, (_, i) => (first + i) * spacing).filter(v => v <= max);
}

const fmt = (n: number) => String(Number(n.toPrecision(6)));
const inside = (n: number, [lo, hi]: GraphRange) => lo <= n && n <= hi;

interface Props {
  graph: GeometrySandbox;
  current: Polynomial;
  initial: Polynomial;
  compare: boolean;
  arrange?: Arrange;
  onShift?: (c: number) => void;
}

export function SandboxGraph({ graph, current, initial, compare, arrange, onShift }: Props) {
  const { t } = useI18n();
  const { xRange, yRange } = graph;
  const curve = analyzeCurve(...current);
  const { vertex, roots } = curve;
  const drag = useRef<{ id: number; c: number; y: number; scale: number } | null>(null);
  const path = curvePath(...current, xRange, yRange);
  const [width, setWidth] = useState(480);
  const ref = useRef<SVGSVGElement>(null);
  useEffect(() => {
    const observer = new ResizeObserver(([entry]) => {
      if (entry.contentRect.width) setWidth(Math.max(250, Math.round(entry.contentRect.width)));
    });
    observer.observe(ref.current!);
    return () => observer.disconnect();
  }, []);
  const height = Math.round(Math.min(284, Math.max(195, width * .52)));
  const left = 48, right = width - 24, top = 16, bottom = height - 27;
  const sx = (right - left) / (xRange[1] - xRange[0]);
  const sy = (bottom - top) / (yRange[1] - yRange[0]);
  const x = (v: number) => left + (v - xRange[0]) * sx;
  const y = (v: number) => bottom - (v - yRange[0]) * sy;
  const shape = current[0] > 0 ? 'up' : current[0] < 0 ? 'down' : current[1] === 0 ? 'constant' : 'line';
  const summary = t('sandbox.' + curveStatus(curve)) + (roots.length ? ' · x = ' + roots.map(fmt).join(', ') : '');
  const [a, b, c] = current;
  const [a0, b0, c0] = initial;
  const widthChange = Math.abs(a) - Math.abs(a0);
  let change = '';
  if (a !== 0 && a0 !== 0 && a !== a0) {
    change = t(widthChange > 0 ? 'sandbox.narrower' : widthChange < 0 ? 'sandbox.wider' : 'sandbox.sameWidth');
  } else if (vertex && a === a0 && b !== b0) {
    const from = fmt(-b0 / (2 * a0)), to = fmt(vertex[0]);
    if (from !== to) change = t('sandbox.symmetryShift', { from, to });
  } else if (a === a0 && b === b0 && c !== c0) {
    change = t(c > c0 ? 'sandbox.shiftUp' : 'sandbox.shiftDown', { amount: fmt(Math.abs(c - c0)) });
  }
  const visibleRoots = roots.filter(r => inside(r, xRange) && inside(0, yRange));
  const showVertex = vertex && inside(vertex[0], xRange) && inside(vertex[1], yRange);
  const plot = (
    <>
      <div className="sandbox-formulas">
        <strong data-testid="sandbox-equation">{equation(current)}</strong>
        {onShift && path && <small>{t('sandbox.dragCurve')}</small>}
        {compare && <span>{t('sandbox.initial')} · {equation(initial)}</span>}
      </div>
      <svg ref={ref} role="img" aria-label={equation(current) + ' · ' + summary}
        width="100%" height={height} viewBox={`0 0 ${width} ${height}`}>
        {ticks(xRange, Math.floor((right - left) / 55) || 1).map(v => (
          <g key={'x' + v}>
            <line x1={x(v)} x2={x(v)} y1={top} y2={bottom} className={v === 0 ? 'axis' : 'grid'} />
            <text x={x(v)} y={bottom + 16} textAnchor="middle">{fmt(v)}</text>
          </g>
        ))}
        {ticks(yRange, 6).map(v => (
          <g key={'y' + v}>
            <line x1={left} x2={right} y1={y(v)} y2={y(v)} className={v === 0 ? 'axis' : 'grid'} />
            <text x={left - 7} y={y(v) + 4} textAnchor="end">{fmt(v)}</text>
          </g>
        ))}
        <text x={right} y={bottom - 5} textAnchor="end" dx="16">x</text>
        <text x={left} y={11}>y</text>
        <g transform={`translate(${x(0)} ${y(0)}) scale(${sx} ${-sy})`} fill="none">
          {compare && <path data-testid="sandbox-baseline" d={curvePath(...initial, xRange, yRange)}
            vectorEffect="non-scaling-stroke" stroke="var(--text-muted)" strokeWidth="1.6" strokeDasharray="5 4" />}
          <path data-testid="sandbox-curve" d={path} vectorEffect="non-scaling-stroke"
            stroke="var(--accent)" strokeWidth="2.6" />
        </g>
        {showVertex && vertex[1] !== 0 && <circle cx={x(vertex[0])} cy={y(vertex[1])} r={4} fill="var(--accent)" />}
        {visibleRoots.map((r, i) => (
          <circle key={i} data-testid="sandbox-root" cx={x(r)} cy={y(0)} r={4}
            stroke="var(--accent)" strokeWidth="2.5" fill="var(--bg)" />
        ))}
        {onShift && (
          <path className="sandbox-shift" data-testid="sandbox-shift" d={path || undefined}
            transform={`translate(${x(0)} ${y(0)}) scale(${sx} ${-sy})`}
            vectorEffect="non-scaling-stroke" fill="none" stroke="transparent" strokeWidth="22"
            onPointerDown={e => {
              if (e.button !== 0 || !e.isPrimary) return;
              const matrix = e.currentTarget.getScreenCTM();
              if (!matrix || !matrix.d) return;
              e.currentTarget.setPointerCapture(e.pointerId);
              drag.current = { id: e.pointerId, y: e.clientY, c, scale: matrix.d };
            }}
            onPointerMove={e => {
              const d = drag.current;
              if (d?.id === e.pointerId && e.currentTarget.hasPointerCapture(e.pointerId)) onShift(d.c + (e.clientY - d.y) / d.scale);
            }}
            onLostPointerCapture={e => { if (drag.current?.id === e.pointerId) drag.current = null; }}
          />
        )}
      </svg>
    </>
  );
  const result = (
      <div className="sandbox-summary" aria-live="polite" data-testid="sandbox-summary">
        <strong>{summary}</strong>
        <span>{t('sandbox.' + shape)}{vertex && ` · ${t('sandbox.vertex')} (${fmt(vertex[0])}, ${fmt(vertex[1])})`}</span>
        {change && <span>{change}</span>}
        {(!path || visibleRoots.length < roots.length) &&
          <span>{t(!path ? 'sandbox.outside' : 'sandbox.rootsOutside')}</span>}
      </div>
  );
  return arrange
    ? arrange({ plot: <div className="sandbox-graph">{plot}</div>, result })
    : <div className="sandbox-graph">{plot}{result}</div>;
}
