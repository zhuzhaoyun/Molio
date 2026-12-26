import type { GeometrySandbox, GraphRange, SandboxParam } from './ruleSandbox.ts';

export type Polynomial = [number, number, number];

const keys = ['a', 'b', 'c'] as const;
type Coefficient = typeof keys[number];
type GraphControl = SandboxParam & { id: Coefficient; targets: Coefficient[] };

// Use coefficient slots for local state. Model ids may be aliases, even the
// name of a different coefficient. Never mutate the model's saved answer.
export function coefficientControls({ vars, params }: Pick<GeometrySandbox, 'vars' | 'params'>) {
  const all = keys.map((id): GraphControl => {
    const binding = vars[id];
    if (typeof binding === 'string') {
      // parseGeometry validated every reference. Retain the supplied range and precision.
      const param = params.find(p => p.id === binding)!;
      return { ...param, id, targets: [id] };
    }
    // Symmetric rails make zero reachable, including for a negative or large fixed term.
    const radius = Math.min(10_000, Math.max({ a: 3, b: 10, c: 15 }[id], Math.ceil(1.5 * Math.abs(binding))));
    const step = 10 ** Math.max(-1, Math.ceil(Math.log10(radius / 150)));
    return { id, label: id, value: binding, min: -radius, max: radius, step, targets: [id] };
  });
  const focused = params.map(p => {
    const targets = keys.filter(key => vars[key] === p.id);
    return { ...p, id: targets[0], targets };
  });
  const extra = all.filter(p => !focused.some(f => f.id === p.id));
  return { all, focused, extra };
}

function realRoots(a: number, b: number, c: number): number[] {
  if (a === 0) return b === 0 ? [] : [-c / b];
  const d = b * b - 4 * a * c;
  // Decimal sliders can put a tangent a few ulps to either side of zero.
  const tolerance = 8 * Number.EPSILON * (b * b + Math.abs(4 * a * c));
  if (Math.abs(d) <= tolerance) return [-b / (2 * a)];
  if (d < 0) return [];
  // Avoid cancellation in the smaller root.
  const q = -0.5 * (b + (b < 0 ? -1 : 1) * Math.sqrt(d));
  return [q / a, c / q].sort((l, r) => l - r);
}

export function analyzeCurve(a: number, b: number, c: number) {
  const x = a === 0 ? null : -b / (2 * a);
  const roots = realRoots(a, b, c);
  return {
    roots,
    coincident: a === 0 && b === 0 && c === 0,
    vertex: x === null ? null : [x, roots.length === 1 ? 0 : (a * x + b) * x + c] as const,
  };
}

export function curveStatus({ roots, vertex, coincident }: ReturnType<typeof analyzeCurve>) {
  return coincident ? 'coincident' : roots.length === 2 ? 'two' :
    roots.length === 0 ? 'none' : vertex ? 'tangent' : 'one';
}

export function equation([a, b, c]: Polynomial) {
  let text = '';
  for (const [n, term] of [[a, 'x²'], [b, 'x'], [c, '']] as const) {
    if (n === 0) continue;
    text += text ? (n < 0 ? ' − ' : ' + ') : (n < 0 ? '−' : '');
    text += (term && Math.abs(n) === 1 ? '' : String(Math.abs(n))) + term;
  }
  return 'y = ' + (text || '0');
}

// Split at the viewport edges. Each visible segment is exactly one quadratic
// Bézier, so even a steep parabola never needs an unbounded sampling loop.
export function curvePath(a: number, b: number, c: number, [left, right]: GraphRange, [low, high]: GraphRange) {
  const edges = [...realRoots(a, b, c - low), ...realRoots(a, b, c - high)]
    .filter(x => x > left && x < right).sort((x, y) => x - y);
  const y = (x: number) => (a * x + b) * x + c;
  let path = '';
  let start = left;
  for (const end of [...edges, right]) {
    const mid = (start + end) / 2;
    const height = y(mid);
    if (end > start && low <= height && height <= high) {
      const control = 2 * height - (y(start) + y(end)) / 2;
      path += 'M' + start + ' ' + y(start) + 'Q' + mid + ' ' + control + ' ' + end + ' ' + y(end);
    }
    start = end;
  }
  return path;
}

/** A jump must still describe the result after moving the selected coefficient.
 * Shared bindings (e.g. a and c both linked to p) cannot use the single-variable formula. */
export function landmark(vars: GeometrySandbox['vars'], [a, b]: Polynomial, id: string) {
  if (vars.a === id) return { key: 'zero', value: 0 };
  if (vars.c !== id || vars.b === id || a === 0) return null;
  const exact = (b * b) / (4 * a);
  const rounded = Number(exact.toPrecision(15));
  const value = realRoots(a, b, rounded).length === 1 ? rounded : exact;
  return { key: 'touch', value };
}
