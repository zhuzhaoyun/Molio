import { calculate } from './sandboxCalculation.ts';
import { snapSandboxValue, type CalculationSandbox, type SandboxParam } from './ruleSandbox.ts';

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
