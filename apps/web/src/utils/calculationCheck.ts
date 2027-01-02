import { Decimal } from 'decimal.js';
import { hasSharedAxis, viewFormula, type CalculationViews } from './calculationViews.ts';
import { acceptsSandboxValue, type CalculationSandbox, type SandboxParam } from './ruleSandbox.ts';
import { CALCULATION_DISPLAY_DIGITS, calculate, displayAmount, parameterText } from './sandboxCalculation.ts';

export interface CalculationCheck {
  statement: string;
  inputs: string;
  bindings: string;
  difference?: string;
  outputs: string[];
  formulas: string[];
  agrees: boolean;
}

interface Field { label: string; unit?: string; id?: string; op?: string }
// Decimal normalizes 0.10 to 0.1. Keep the written precision for rounding.
interface Literal { amount: Decimal; places?: number }
interface Comparison {
  // The first two are the operands. A third is an explicit subtraction series.
  indices: number[];
  difference: Literal | null; // null means equality, without a stated amount
}
interface Point {
  values: Record<string, number>;
  expected: Map<number, Literal> | Comparison;
}

// Read literals only. Never run the expressions in an answer, convert between
// units, or use the current slider position to complete a missing premise.
function quantity(text: string, field: Field, input = false) {
  const match = /^([+−-]?\d+(?:\.\d+)?)\s*(.*)$/u.exec(text);
  if (!match || match[1].length > 32) return;
  const unit = field.unit ?? labelUnit(field);
  const suffix = match[2];
  if (suffix && suffix !== unit && !(input && (suffix === '时' || (unit && suffix === unit + '时')))) return;
  const amount = new Decimal(match[1].replace('−', '-'));
  if (amount.isFinite() && amount.eq(amount.toNumber())) {
    return { amount, places: match[1].split('.')[1]?.length ?? 0 };
  }
}

function labelUnit(field: Field) {
  return /[（(]([\p{L}%°]{1,12})[)）]$/u.exec(field.label)?.[1];
}

// Only one unambiguous pair on the same scale. A third series can carry
// their difference only if explicitly named AND computed by subtraction.
function comparison(text: string, outputs: Field[]): Point['expected'] | undefined {
  if (outputs.length < 2 || outputs.length > 3) return;
  const unit = outputs[0].unit ?? labelUnit(outputs[0]);
  if (!outputs.every(o => (o.unit ?? labelUnit(o)) === unit)) return;
  const indices = outputs.map((_, i) => i);
  if (outputs.length === 3) {
    const deltas = indices.filter(i => /^(?:两者|二者)?差(?:额|值|距)$/.test(outputs[i].label));
    if (deltas.length !== 1 || outputs[deltas[0]].op !== 'sub' || !unit) return;
    indices.splice(deltas[0], 1);
    indices.push(deltas[0]);
  }
  const a = outputs[indices[0]], b = outputs[indices[1]];
  const subjects = ['两者', '二者', '两条线', '两条曲线', a.label + '与' + b.label, a.label + '和' + b.label,
    b.label + '与' + a.label, b.label + '和' + a.label];
  const noun = a.label.slice(1);
  if (noun && noun === b.label.slice(1)) subjects.push('两' + noun);
  const subject = subjects.find(s => text.startsWith(s));
  const relation = text.slice(subject?.length ?? 0).trim();
  const gap = /^(?:相差|相距)\s*(\d.*)$/.exec(relation);
  if (gap) {
    const literal = quantity(gap[1], a);
    if (literal) return { indices, difference: literal };
  }
  if (outputs.length !== 2) return;
  if (!outputs.some(o => /^[+−-]?\d/.test(o.label)) &&
      (text === a.label + '=' + b.label || text === b.label + '=' + a.label)) return { indices, difference: null };
  if (!subject) return;
  if (/^(?:相等|相同|一样多|持平|相交)(?:（[^（）]*=[^（）]*）)?$/.test(relation)) return { indices, difference: null };
  if (/^(?:同为|均为)/.test(relation)) {
    const literal = quantity(relation.slice(2).trim(), a);
    if (literal) return new Map([[0, literal], [1, literal]]);
  }
}

// Accept a coordinate expressed in the one axis's own unit, such as
// "第 5 周两者相等". Never interpret the first number in arbitrary prose.
function coordinate(text: string, axis: SandboxParam) {
  const suffix = labelUnit(axis);
  const unit = axis.unit ?? suffix;
  if (!unit || (suffix && unit !== suffix)) return;
  const at = /^(?:(.{1,82})在|到|在)?\s*第?\s*([+−-]?\d+(?:\.\d+)?)\s*(.+)$/.exec(text);
  if (!at || !at[3].startsWith(unit)) return;
  const literal = quantity(at[2], axis);
  if (!literal) return;
  const rest = at[3].slice(unit.length).trim().replace(/^[时末]?\s*[,，]?\s*/, '');
  return { value: literal.amount.toNumber(), result: (at[1]?.trim() ?? '') + rest };
}

function assignment(part: string, fields: Field[]) {
  const match = /^(.{1,120}?)(?:=|＝|为|等于|达到|达)\s*([+−-]?\d.*)$/.exec(part.trim());
  if (!match) return;
  const name = match[1].trim();
  const found = fields.filter(field => {
    if (field.label === name || field.id === name) return true;
    const unit = labelUnit(field);
    return unit && (field.unit ? field.unit === unit : match[2].includes(unit))
      && field.label.slice(0, -unit.length - 2).trim() === name;
  });
  if (found.length === 1) return { field: found[0], literal: match[2] };
}

// Require every input exactly once, before the expected outputs. A second
// assumption, unknown label or missing private input invalidates the point.
function parsePoint(text: string, params: SandboxParam[], outputs: Field[], group: boolean): Point | undefined {
  const fields = [...params, ...outputs];
  const values: Record<string, number> = {};
  const at = params.length === 1 && coordinate(text, params[0]);
  const pieces = (at ? at.result : text.replace(/^(?:当|在|[Ww]hen\s+|[Aa]t\s+)\s*/, '')).split(/[,，、]/);
  if (at) {
    values[params[0].id] = at.value;
  } else {
    if (pieces.length <= params.length || pieces.length > fields.length) return;
    for (const piece of pieces.splice(0, params.length)) {
      const item = assignment(piece, fields);
      const param = params.find(p => p === item?.field);
      if (!item || !param || Object.hasOwn(values, param.id)) return;
      const literal = quantity(item.literal, param, true);
      if (!literal) return;
      values[param.id] = literal.amount.toNumber();
    }
  }
  if (!params.every(p => acceptsSandboxValue(p, values[p.id]))) return;
  if (group && (at || pieces.length === 1)) {
    const relation = comparison(at ? at.result : pieces[0].trim(), outputs);
    if (relation) return { values, expected: relation };
  }
  const expected = new Map<number, Literal>();
  for (const piece of pieces) {
    const item = assignment(piece, fields);
    if (!item) return;
    const index = outputs.indexOf(item.field);
    const literal = quantity(item.literal, item.field);
    if (!literal || index < 0 || expected.has(index)) return;
    expected.set(index, literal);
  }
  if (expected.size) return { values, expected };
}

// Decimal equality gives a positive match. Rounding is inconclusive.
function matches(actual: Decimal, { amount: stated, places }: Literal): boolean | undefined {
  if (actual.eq(stated)) return true;
  if (actual.toSignificantDigits(CALCULATION_DISPLAY_DIGITS).eq(stated.toSignificantDigits(CALCULATION_DISPLAY_DIGITS))) return;
  if (places !== undefined && actual.toDecimalPlaces(places).eq(stated)) return;
  return false;
}

function verify(statement: string, target: CalculationSandbox | CalculationViews): CalculationCheck | undefined {
  const group = 'models' in target ? target : undefined;
  const models = 'models' in target ? target.models : [target];
  const params = group ? [...group.spec.params, ...group.spec.views.flatMap(v => v.params)] : models[0].params;
  if (new Set(params.map(p => p.id)).size !== params.length) return;
  const outputs: Field[] = group ? group.spec.views.map(v => ({
    label: v.label, unit: v.steps.at(-1)!.unit, op: v.steps.at(-1)!.op,
  })) : models[0].steps;
  const point = parsePoint(statement, params, outputs, !!group);
  if (!point) return;
  const { values, expected } = point;
  const results = models.map(m => calculate(m, values));
  const readings = group ? results.map(r => r.at(-1)!) : results[0];
  const selected = expected instanceof Map ? [...expected.keys()] : expected.indices;
  if (selected.some(i => !readings[i].result)) return;
  const value = (i: number) => readings[i].result!;
  const checks: (boolean | undefined)[] = [];
  let difference: string | undefined;
  if (expected instanceof Map) {
    for (const [index, stated] of expected) checks.push(matches(value(index), stated));
  } else {
    const [a, b, delta] = selected;
    const gap = value(a).minus(value(b)).abs();
    difference = displayAmount(gap) + (outputs[a].unit ?? labelUnit(outputs[a]) ?? '');
    if (expected.difference === null) {
      // Equality has no stated rounding precision.
      checks.push(matches(value(a), { amount: value(b) }));
    } else {
      checks.push(matches(gap, expected.difference));
      if (delta !== undefined) checks.push(matches(value(delta).abs(), expected.difference));
    }
  }
  const agrees = !checks.includes(false);
  if (agrees && checks.includes(undefined)) return;
  return {
    // The parenthetical arithmetic is part of the original discrepancy,
    // but never endorse it just because the two series happen to cross.
    statement: agrees && !(expected instanceof Map) && expected.difference === null
      ? statement.replace(/（[^（）]*=[^（）]*）$/, '') : statement,
    agrees, difference,
    // Only validated calculation IDs and finite numbers enter an explicit follow-up.
    bindings: params.map(p => p.id + '=' + values[p.id]).join(', '),
    inputs: params.map(p => p.label + ' = ' + parameterText(p, values[p.id])).join(' · '),
    outputs: selected.map(i => {
      const amount = displayAmount(value(i));
      return outputs[i].label + (amount.startsWith('≈') ? ' ' : ' = ') + amount + (outputs[i].unit ?? '');
    }),
    formulas: group ? selected.map(i => {
      const axis = group.spec.params.find(p => p.id === group.spec.views[i].axis)!;
      return viewFormula(models[i], axis, values, outputs[i].label);
    })
      : readings.map(r => r.step.label + ' = ' + r.formula),
  };
}

/** Verify only the adjacent prose. A matching point never certifies the rest of the answer. */
export function checkCalculation(prose: string, target: CalculationSandbox | CalculationViews): CalculationCheck[] {
  if (!prose || prose.length > 2048) return [];
  if ('models' in target && !hasSharedAxis(target.spec)) return [];
  const lead = prose.trim().split(/\n\s*\n/).at(-1)!;
  if (/[\x60<>?？~≈]|更正|纠正|错[误的]|不成立|并非|假设|\d\.\s+\d/.test(lead)) return [];
  const sentences = lead.replace(/\*\*([^*\n]+)\*\*/g, '$1')
    .split(/[。；;\n]|\.(?=\s|$)/)
    .flatMap(s => s.split(/[,，]\s*(?:所以|因此|(?=到\s*第?\s*\d))|(?<!\d)[,，]\s*(?=第?\s*\d+\s*\p{L})/u));
  if (sentences.length > 16) return [];
  return sentences.flatMap(s => {
    const text = s.split(/[,，：:](?=\s*(?:之前|之后|此前|此后))/, 1)[0].trim();
    if (!text || text.length > 320) return [];
    const point = verify(text, target);
    return point ? [point] : [];
  });
}
