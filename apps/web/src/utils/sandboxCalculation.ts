import { Decimal } from 'decimal.js';
import type { CalculationSandbox, CalculationStep, SandboxOp, SandboxParam } from './ruleSandbox.ts';
import { snapSandboxValue } from './ruleSandbox.ts';

type Values = Record<string, number>;
const math = Decimal.clone({ precision: 32 });
const operators = {
  add: (a: Decimal, b: Decimal) => a.plus(b),
  sub: (a: Decimal, b: Decimal) => a.minus(b),
  mul: (a: Decimal, b: Decimal) => a.times(b),
  div: (a: Decimal, b: Decimal) => a.div(b),
  min: (a: Decimal, b: Decimal) => math.min(a, b),
  max: (a: Decimal, b: Decimal) => math.max(a, b),
};
const symbols = { add: '+', sub: '−', mul: '×', div: '÷', min: 'min', max: 'max' };
function compare(a: Decimal, op: SandboxOp, b: Decimal) {
  switch (op) {
    case '>': return a.gt(b);
    case '>=': return a.gte(b);
    case '<': return a.lt(b);
    case '<=': return a.lte(b);
    case '==': return a.eq(b);
    case '!=': return !a.eq(b);
  }
}

export function parameterText(p: SandboxParam, value: number) {
  return p.options?.find(o => o.value === value)?.label ?? String(value) + (p.unit ?? '');
}

export const CALCULATION_DISPLAY_DIGITS = 12;
export function displayAmount(value: Decimal, digits = CALCULATION_DISPLAY_DIGITS) {
  const rounded = value.toSignificantDigits(digits);
  return (rounded.eq(value) ? '' : '≈ ') + rounded.toString();
}

export interface Reading {
  step: CalculationStep;
  result: Decimal | null;
  formula: string;
  verdict?: string;
  rule?: string;
}

// Preserve decimal results between steps. Only round the displayed value.
// Undefined results propagate through dependents, never through unrelated rows.
export function calculate(model: CalculationSandbox, values: Values, onDivisor?: (sign: number) => void): Reading[] {
  const amounts = new Map<string, Decimal>();
  const labels = new Map<string, string>();
  for (const p of model.params) {
    labels.set(p.id, p.label);
    if (Number.isFinite(values[p.id])) amounts.set(p.id, new math(values[p.id]));
  }
  const amount = (ref: number | string) => typeof ref === 'number' ? new math(ref) : amounts.get(ref);
  const label = (ref: number | string) => typeof ref === 'number' ? String(ref) : labels.get(ref);
  return model.steps.map(step => {
    const [a, b] = step.args.map(amount);
    const [left, right] = step.args.map(label);
    // The plot can detect a pole between two valid samples without
    // implementing a second arithmetic evaluator.
    if (onDivisor && step.op === 'div') onDivisor(b ? b.comparedTo(0) : 0);
    const op = symbols[step.op];
    const formula = step.op === 'min' || step.op === 'max'
      ? op + '(' + left + ', ' + right + ')' : left + ' ' + op + ' ' + right;
    labels.set(step.id, step.label);
    const result = a && b ? operators[step.op](a, b) : null;
    if (!result?.isFinite() || result.abs().gt(1e24) || (!result.isZero() && result.abs().lt(1e-24))) {
      return { step, formula, result: null };
    }
    amounts.set(step.id, result);
    const c = step.condition;
    if (!c) return { step, result, formula };
    const bound = amount(c.value);
    return { step, result, formula, rule: c.op + ' ' + label(c.value),
      verdict: bound ? (compare(result, c.op, bound) ? c.yes : c.no) : undefined };
  });
}

export function calculationTrial(model: CalculationSandbox, values: Values, final: Reading) {
  const before = final.result;
  if (!before) return null;
  for (const param of model.params) {
    const from = values[param.id];
    const step = param.step ?? (param.max - param.min) / 100;
    const to = param.options
      ? param.options[(param.options.findIndex(o => o.value === from) + 1) % param.options.length].value
      : snapSandboxValue(from < param.max ? from + step : from - step, param);
    if (to === from) continue;
    const next = { ...values, [param.id]: to };
    const after = calculate(model, next).at(-1)?.result;
    if (after) return { param, from, to, next, before, after };
  }
  return null;
}
