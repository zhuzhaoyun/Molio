import { Decimal } from 'decimal.js';
import type { I18nContextValue } from '../i18n';
import { evaluateRuleSandbox, type Sandbox } from './ruleSandbox.ts';
import { calculate, displayAmount, parameterText } from './sandboxCalculation.ts';
import { analyzeCurve, equation, type Polynomial } from './sandboxGeometry.ts';
import { circleMetrics, rightMetrics, triangleMetrics } from './planeGeometry.ts';
import type { Inputs, Scenario } from './sandboxSnapshot.ts';

type Translate = I18nContextValue['t'];
interface Metric {
  label: string;
  text: string;
  amount?: Decimal;
  unit?: string;
  verdict?: string;
  measured?: boolean;
}

interface Column {
  id: Scenario['id'] | 'current';
  name: string;
  items: Metric[];
}

function numeric(label: string, value: number | Decimal, unit = '', verdict?: string): Metric {
  const amount = typeof value === 'number' ? new Decimal(value) : value;
  return { label, text: displayAmount(amount) + unit, amount, unit, verdict };
}

const short = (n: number) => String(Number(n.toPrecision(6)));

// Coordinates are on a 0.1 grid. Remove sub-grid floating point noise before
// comparing lengths and areas, without rounding the decimal business inputs.
function measurement(label: string, value: number): Metric {
  const amount = new Decimal(value.toPrecision(12));
  return { label, amount, text: measuredText(amount), measured: true, unit: '' };
}

function measuredText(amount: Decimal) {
  const rounded = amount.toSignificantDigits(6);
  return (amount.eq(rounded) ? '' : '≈ ') + rounded.toString();
}

// Each template projects its own measurements. Columns, changes, questions
// and portable notes all use the same projection, never model-supplied totals.
function metrics(sandbox: Sandbox, { values, points }: Inputs, t: Translate): Metric[] {
  if (sandbox.template === 'plane-geometry') {
    if (!points) return [];
    const names = sandbox.shape === 'circle' ? 'OP' : 'ABC';
    const coords = points.map(([x, y], i) => ({ label: names[i], text: '(' + x + ', ' + y + ')' }));
    if (sandbox.shape === 'right-triangle') {
      const { a, b, c, c2 } = rightMetrics(points);
      return [...coords, numeric('BC', a), numeric('AC', b), measurement('AB', c), numeric('BC² + AC²', c2)];
    }
    if (sandbox.shape === 'circle') {
      const { radius, area, circumference } = circleMetrics(points);
      return [...coords, measurement(t('sandbox.radius'), radius), measurement(t('sandbox.circumference'), circumference),
        measurement(t('sandbox.area'), area)];
    }
    const { base, height, area } = triangleMetrics(points);
    return [...coords, measurement(t('sandbox.base'), base), measurement(t('sandbox.height'), height), measurement(t('sandbox.area'), area)];
  }
  if (sandbox.template === 'geometry-2d') {
    const curve: Polynomial = [values.a, values.b, values.c];
    const { roots, coincident, vertex } = analyzeCurve(...curve);
    return [
      ...['a', 'b', 'c'].map(key => numeric(key, values[key])),
      { label: 'y', text: equation(curve).slice(4) },
      { label: t('sandbox.vertex'), text: vertex ? '(' + vertex.map(short).join(', ') + ')' : '—' },
      { label: t('sandbox.roots'), text: coincident ? t('sandbox.coincident') : roots.map(short).join(', ') || t('sandbox.none') },
    ];
  }
  const inputs = sandbox.params.map(p => p.options
    ? { label: p.label, text: parameterText(p, values[p.id]) }
    : numeric(p.label, values[p.id], p.unit));
  if (sandbox.template === 'threshold-axis') {
    return [...inputs, { label: t('sandbox.verdict'), text: evaluateRuleSandbox(sandbox, values).title }];
  }
  return [...inputs, ...calculate(sandbox, values).map(r => r.result
    ? numeric(r.step.label, r.result, r.step.unit, r.verdict)
    : { label: r.step.label, text: '—' })];
}

function diff(item: Metric, reference: Metric, t: Translate) {
  const changed = item.text !== reference.text || item.verdict !== reference.verdict;
  if (!item.amount || !reference.amount) return { changed };
  const delta = item.amount.minus(reference.amount);
  if (delta.isZero()) return { changed };
  const unit = item.unit === '%' ? t('sandbox.percentagePoints') : item.unit ?? '';
  const text = item.measured ? measuredText(delta) : displayAmount(delta);
  const signed = delta.gt(0) ? text.replace(/^(≈ )?/, '$1+') : text;
  return { changed: true, delta: 'Δ ' + signed + unit };
}

export function scenarioComparison(sandbox: Sandbox, scenarios: Scenario[], t: Translate, preview?: Inputs) {
  const columns: Column[] = [...scenarios].sort((a, b) => a.id.localeCompare(b.id)).map(s => ({
    id: s.id, name: t('sandbox.scenario', { id: s.id }), items: metrics(sandbox, s, t),
  }));
  if (preview) columns.push({ id: 'current', name: t('sandbox.current'), items: metrics(sandbox, preview, t) });
  const base = columns.find(c => c.id === scenarios[0]?.id);
  if (!base) return { columns: [], rows: [], lines: [] };
  const rows = base.items.map((item, i) => ({
    label: item.label,
    cells: columns.map(c => ({ ...c.items[i], ...diff(c.items[i], item, t) })),
  }));
  const lines = columns.map((column, i) => column.name + ' · ' + rows.map(({ label, cells }) => {
    const cell = cells[i];
    return label + ' = ' + [cell.text, cell.verdict, cell.delta].filter(Boolean).join(' ');
  }).join(' · '));
  return { columns, rows, lines: [t('sandbox.reference', { name: base.name }), ...lines] };
}
