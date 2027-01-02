import { parseRuleSandbox, type CalculationSandbox, type GraphRange, type SandboxParam } from './ruleSandbox.ts';
import { decodeTrialMarker, validInputs } from './sandboxSnapshot.ts';

// Views describe projections of the existing calculation engine. Keep common
// inputs once, and isolate equally named parameters defined inside each view.
interface View extends Pick<CalculationSandbox, 'params' | 'steps'> {
  label: string;
  axis: string;
  yRange?: GraphRange;
  note?: string | { param: string; at: number; below: string; equal: string; above: string };
}
export interface CalculationViews {
  spec: Omit<CalculationSandbox, 'steps'> & { views: View[] };
  models: CalculationSandbox[];
}
type Numbers = Record<string, number>;
export interface ViewInputs {
  shared: Numbers;
  local: Numbers[];
}

const record = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === 'object' && !Array.isArray(value);
function only(value: Record<string, unknown>, allowed: string[]) {
  return Object.keys(value).every(key => allowed.includes(key));
}
function range(v: unknown): v is GraphRange {
  return Array.isArray(v) && v.length === 2 && v.every(x => Number.isFinite(x) && Math.abs(x) <= 1e12)
    && v[1] - v[0] >= 1e-8;
}

function validNote(note: unknown, model: CalculationSandbox): note is NonNullable<View['note']> {
  const short = (v: unknown) => typeof v === 'string' && !!v.trim() && v.length <= 240;
  return short(note) || (record(note) && only(note, ['param', 'at', 'below', 'equal', 'above']) &&
    model.params.some(p => p.id === note.param) &&
    typeof note.at === 'number' && Math.abs(note.at) <= 1e6 &&
    short(note.below) && short(note.equal) && short(note.above));
}

// Walk backwards from the plotted reading. A constant chart caused by an
// accidentally unreferenced horizontal axis must not appear to be valid.
function usesAxis(model: CalculationSandbox, id: string) {
  const needed = new Set([model.steps.at(-1)!.id]);
  for (let i = model.steps.length - 1; i >= 0; i--) {
    const step = model.steps[i];
    if (needed.has(step.id)) for (const arg of step.args) if (typeof arg === 'string') needed.add(arg);
  }
  return needed.has(id);
}

export function parseViews(raw: unknown): CalculationViews | null {
  try {
    return normalizeViews(raw);
  } catch {
    // Saved note markers are untrusted too. Deep input can exhaust the
    // serializer before an individual model reaches parseRuleSandbox.
    return null;
  }
}
function normalizeViews(raw: unknown): CalculationViews | null {
  if (!record(raw) || raw.kind !== 'rule-sandbox' || raw.template !== 'calculation' || raw.version !== 1 ||
      !only(raw, ['version', 'kind', 'template', 'title', 'sources', 'params', 'views']) ||
      !Array.isArray(raw.views) || raw.views.length < 2 || raw.views.length > 4 ||
      !Array.isArray(raw.sources)) return null;
  const common = raw.params === undefined ? [] : raw.params;
  if (!Array.isArray(common) || common.length > 6) return null;
  const models: CalculationSandbox[] = [], views: View[] = [];
  for (const view of raw.views) {
    if (!record(view) || !only(view, ['label', 'axis', 'params', 'steps', 'yRange', 'note', 'unit']) ||
        typeof view.label !== 'string' || !view.label.trim() || view.label.length > 40 ||
        view.label.trim() !== view.label || views.some(v => v.label === view.label) ||
        (view.yRange !== undefined && !range(view.yRange))) return null;
    const local = view.params === undefined ? [] : view.params;
    if (!Array.isArray(local) || common.length + local.length > 6 || !Array.isArray(view.steps)) return null;
    // A graph expands intermediate expressions and already names the plotted
    // series. Fill only omitted display names, leaving every operand and any
    // explicitly supplied (even invalid) label to the shared validator.
    const steps = view.steps.map((step, i, all) =>
      record(step) && step.label === undefined
        ? { ...step, label: i === all.length - 1 ? view.label : step.id }
        : step);
    // A unit on the series describes its plotted output. Normalize it before
    // validation and saving, without changing the inputs or intermediate steps.
    if (view.unit !== undefined) {
      const last = steps.at(-1);
      if (!record(last) || (last.unit !== undefined && last.unit !== view.unit)) return null;
      steps[steps.length - 1] = { ...last, unit: view.unit };
    }
    // Validate each projection exactly like a standalone calculator, including
    // the ID namespace, step ordering, finite ranges, options and sources.
    const parsed = parseRuleSandbox(JSON.stringify({
      version: 1, kind: 'rule-sandbox', template: 'calculation', title: raw.title,
      params: [...common, ...local], steps, sources: raw.sources,
    }));
    if (!parsed.ok || parsed.sandbox.template !== 'calculation') return null;
    const model = parsed.sandbox;
    if (view.note !== undefined && !validNote(view.note, model)) return null;
    const axis = model.params.find(p => p.id === view.axis);
    if (!axis || axis.options || axis.max - axis.min < 1e-8 || !usesAxis(model, axis.id) ||
        model.sources.length !== raw.sources.length ||
        model.params.some(p => p.id === 'result' || p.id === 'view')) return null;
    models.push(model);
    views.push({ label: view.label, axis: axis.id, params: model.params.slice(common.length),
      steps: model.steps, ...(view.yRange ? { yRange: view.yRange } : {}),
      ...(view.note !== undefined ? { note: view.note } : {}) });
  }
  const { version, template, kind, title, sources, params } = models[0];
  return { models, spec: { version, kind, template, title, sources, params: params.slice(0, common.length), views } };
}

const defaults = (params: SandboxParam[]) => Object.fromEntries(params.map(p => [p.id, p.value]));
export function initialInputs({ spec }: CalculationViews): ViewInputs {
  return { shared: defaults(spec.params), local: spec.views.map(v => defaults(v.params)) };
}
export function activeInputs(inputs: ViewInputs, index: number): Numbers {
  return { ...inputs.shared, ...inputs.local[index] };
}

// Equally named local axes can point to different values.
export function hasSharedAxis({ params, views }: CalculationViews['spec']) {
  return params.some(p => views.every(v => v.axis === p.id));
}

export function changeInput(group: CalculationViews, state: ViewInputs, index: number, key: string, value: number) {
  const param = group.models[index]?.params.find(p => p.id === key);
  if (!param || !Number.isFinite(value) || value < param.min || value > param.max ||
      (param.options && !param.options.some(o => o.value === value))) return state;
  if (Object.hasOwn(state.shared, key)) {
    return state.shared[key] === value ? state : { ...state, shared: { ...state.shared, [key]: value } };
  }
  if (state.local[index][key] === value) return state;
  const local = state.local.slice();
  local[index] = { ...local[index], [key]: value };
  return { ...state, local };
}

function keysMatch(values: unknown, params: SandboxParam[]) {
  return record(values) && Object.keys(values).length === params.length &&
    params.every(p => Object.hasOwn(values, p.id));
}
export function validViewInputs(group: CalculationViews, state: ViewInputs) {
  if (!record(state) || !only(state, ['shared', 'local']) || !keysMatch(state.shared, group.spec.params) ||
      !Array.isArray(state.local) || state.local.length !== group.models.length) return false;
  return group.models.every((model, i) => keysMatch(state.local[i], group.spec.views[i].params)
    && validInputs(model, { values: activeInputs(state, i), expanded: false }));
}

// Format the existing operation list. Keep grouping for non-associative
// operations and bound the expansion of repeated intermediate references.
interface Term { text: string; rank: number; factor?: number; power?: number }
function literal(value: number): Term {
  return { text: String(value).replace(/^-/, '−'), rank: 3, factor: value };
}
function product(axis: string, factor: number, power: number): Term {
  if (!factor) return literal(0);
  const suffix = power === 2 ? '²' : '';
  const variable = power === 2 && axis.length > 1 ? '(' + axis + ')' : axis;
  const prefix = factor === 1 ? '' : factor === -1 ? '−' :
    literal(factor).text + (/^[a-zA-Z]$/.test(axis) ? '' : ' × ');
  return { text: prefix + variable + suffix, rank: prefix ? 2 : 3, power, factor };
}
function displayTerm(term: Term, minRank: number) {
  return term.rank < minRank ? '(' + term.text + ')' : term.text;
}
function expression(op: CalculationSandbox['steps'][number]['op'], a: Term, b: Term, axis: string): Term {
  if (op === 'max' || op === 'min') return { text: op + '(' + a.text + ', ' + b.text + ')', rank: 3 };
  if (op === 'add' || op === 'sub') {
    if (b.text === '0') return a;
    if (op === 'add' && a.text === '0') return b;
    const right = displayTerm(b, op === 'sub' ? 2 : 1);
    const negative = b.rank > 1 && right.startsWith('−');
    return { rank: 1, text: a.text + ((op === 'sub') !== negative ? ' − ' : ' + ') + (negative ? right.slice(1) : right) };
  }
  if (op === 'mul') {
    const degree = (a.power ?? 0) + (b.power ?? 0);
    if (degree <= 2 && a.factor !== undefined && b.factor !== undefined) {
      if (!a.factor || !b.factor) return literal(0);
      // Simplify signs and unit factors only. Decimal arithmetic belongs to calculate().
      if (degree && (Math.abs(a.factor) === 1 || Math.abs(b.factor) === 1)) {
        return product(axis, a.factor * b.factor, degree);
      }
    }
    if (a.factor === 1 && !a.power) return b;
    if (b.factor === 1 && !b.power) return a;
    // Both inputs point to the same step (not just similar-looking labels).
    if (a === b) return { text: '(' + a.text + ')²', rank: 3 };
  }
  const right = b.text.startsWith('−') ? '(' + b.text + ')' : displayTerm(b, op === 'div' ? 3 : 2);
  return { rank: 2, text: displayTerm(a, 2) + (op === 'div' ? ' ÷ ' : ' × ') + right };
}
// Keep the full label beside the control. A trailing hint such as "t (seconds)"
// is not an operand, and a partial ID match must not rename a parameter.
export function viewSymbol({ label, id }: SandboxParam) {
  const tail = label.replace(/[（(][^()（）]*[）)]\s*$/, '').trim().split(/\s+/).at(-1)!;
  return tail.toLowerCase() === id.toLowerCase() ? tail : label;
}
export function viewFormula(model: CalculationSandbox, axis: SandboxParam, values: Numbers) {
  const symbol = viewSymbol(axis);
  const names = new Map(model.params.map(p => [p.id,
    p.id === axis.id ? product(symbol, 1, 1) : literal(values[p.id])]));
  for (const step of model.steps) {
    const [a, b] = step.args.map(v => typeof v === 'number' ? literal(v) : names.get(v)!);
    const part = expression(step.op, a, b, symbol);
    if (part.text.length > 160) return '';
    names.set(step.id, part);
  }
  const last = model.steps.at(-1)!;
  return last.label + ' = ' + names.get(last.id)!.text;
}

export const viewsPrefix = '<!-- molio-openui-views-v1 ';
export function readViewNote(content: string) {
  const data = decodeTrialMarker(viewsPrefix, content);
  if (!record(data) || !only(data, ['spec', 'inputs', 'code', 'values']) ||
      typeof data.code !== 'string' || data.code.length > 12000 || !record(data.values)) return null;
  const group = parseViews(data.spec);
  const inputs = data.inputs as ViewInputs;
  if (!group || !validViewInputs(group, inputs)) return null;
  // Renderer validates every saved OpenUI field against the original prompt.
  return { group, inputs, code: data.code, values: data.values };
}
