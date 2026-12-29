import { calculate } from './sandboxCalculation.ts';
import { snapSandboxValue, type CalculationSandbox, type GraphRange, type SandboxParam } from './ruleSandbox.ts';

// Exact readings at discrete stops. Never interpolate across an undefined
// result (for example, a zero divisor) or iterate an untrusted number of steps.
export function sampleTrend(model: CalculationSandbox, axis: SandboxParam, values: Record<string, number>) {
  const span = axis.max - axis.min;
  const step = axis.step ?? span / 100;
  const intervals = Math.ceil(span / step);
  const stops = new Set<number>([axis.min]);
  for (let i = 1; i < Math.min(40, intervals); i++) {
    // Preserve every tick on short rails, including a partial final interval.
    const offset = intervals <= 40 ? i * step : span * (i / 40);
    stops.add(snapSandboxValue(axis.min + offset, axis));
  }
  stops.add(axis.max);
  return Array.from(stops, input => {
    const final = calculate(model, { ...values, [axis.id]: input }).at(-1)!;
    return { input, output: final.result?.toNumber() ?? null };
  });
}

export interface CurveSample {
  input: number;
  output: number | null;
  breakBefore: boolean;
}

// Plot a continuous argument independently of the slider's stops. Exactly
// sample the origin even on asymmetric domains. Never bridge a missing value
// or a denominator changing sign between neighboring samples.
export function sampleCurve(model: CalculationSandbox, axis: SandboxParam, values: Record<string, number>) {
  const domain = new Set([axis.min, axis.max]);
  if (axis.min < 0 && axis.max > 0) domain.add(0);
  for (let i = 1; i < 192; i++) domain.add(axis.min + (axis.max - axis.min) * (i / 192));
  let previous: number | undefined;
  return [...domain].sort((a, b) => a - b).map((input): CurveSample => {
    let signs = 0;
    const final = calculate(model, { ...values, [axis.id]: input }, sign => {
      signs = 3 * signs + sign + 1;
    }).at(-1)!;
    const output = final.result?.toNumber() ?? null;
    const breakBefore = previous !== signs;
    previous = output === null ? undefined : signs;
    return { input, output, breakBefore };
  });
}

// Retain the initial scale for comparison. Normalizing a line on each drag
// makes every positive proportional relation appear to have the same slope.
export function curveRange(original: CurveSample[], samples: CurveSample[]): GraphRange {
  const extent = (points: CurveSample[]) => {
    const ys = points.flatMap(p => p.output === null ? [] : [p.output]).sort((a, b) => a - b);
    // Avoid a single sample infinitesimally close to a pole flattening both branches.
    const multiple = points.slice(1).some(p => p.breakBefore || p.output === null);
    const margin = multiple ? Math.floor(ys.length * .025) : 0;
    return [ys[margin] ?? 0, ys[ys.length - margin - 1] ?? 0];
  };
  const [a, b] = extent(original), [c, d] = extent(samples);
  const nice = (amount: number) => {
    if (amount <= 0) return 0;
    const base = 10 ** Math.floor(Math.log10(amount));
    return Number((([1, 2, 2.5, 4, 5, 8].find(f => f * base >= amount) ?? 10) * base).toPrecision(12));
  };
  const low = -nice(-Math.min(a, c)), high = nice(Math.max(b, d));
  return low === high ? [-1, 1] : [low, high];
}

// Clip the sampled segments in data space before sending coordinates to SVG.
// A nearly zero divisor can otherwise put a point billions of pixels away.
export function curveStroke(samples: CurveSample[], lo: number, hi: number) {
  const start = samples[0].input, span = samples.at(-1)!.input - start;
  const point = (x: number, y: number) => (1000 * ((x - start) / span)).toFixed(2) + ' ' +
    (80 + 840 * ((hi - y) / (hi - lo))).toFixed(2);
  let path = '', last = '';
  for (let i = 1; i < samples.length; i++) {
    const a = samples[i - 1], b = samples[i];
    if (b.breakBefore || a.output === null || b.output === null ||
        Math.min(a.output, b.output) > hi || Math.max(a.output, b.output) < lo) {
      last = '';
      continue;
    }
    const y0 = a.output, y1 = b.output;
    function clipped(x: number, y: number) {
      if (y >= lo && y <= hi) return point(x, y);
      const edge = y > hi ? hi : lo;
      return point(a.input + (b.input - a.input) * ((edge - y0) / (y1 - y0)), edge);
    }
    const from = clipped(a.input, y0), to = clipped(b.input, y1);
    if (from !== last) path += 'M' + from;
    path += 'L' + to;
    last = to;
  }
  return path;
}
