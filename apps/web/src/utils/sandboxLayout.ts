import type { Sandbox } from './ruleSandbox.ts';

export type SandboxSection = 'controls' | 'result' | 'compare' | 'plot' | 'formula';
export interface SandboxLayout {
  order: SandboxSection[];
  axis?: string;
  values?: number[];
}

// Only arrange components the host owns. The footer, sources, validation
// warnings and actions are never addressable by the model.
const sections: Record<Sandbox['template'], { required: SandboxSection[]; optional: SandboxSection[] }> = {
  calculation: { required: ['controls', 'result'], optional: ['compare', 'plot', 'formula'] },
  'threshold-axis': { required: ['controls', 'result'], optional: ['compare'] },
  'geometry-2d': { required: ['controls', 'plot', 'result'], optional: ['compare'] },
  'plane-geometry': { required: ['plot', 'result'], optional: [] },
};

export function readLayout(raw: unknown, model: Sandbox): SandboxLayout | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)
    || Object.keys(raw).some(k => !['order', 'axis', 'values'].includes(k))) return;
  const { order, axis, values } = raw as Record<string, unknown>;
  const { required, optional } = sections[model.template];
  const allowed = [...required, ...optional];
  if (!Array.isArray(order) || order.length > allowed.length || new Set(order).size !== order.length
    || !order.every(name => allowed.includes(name)) || !required.every(name => order.includes(name))) return;

  const choices = order.includes('compare');
  const trend = model.template === 'calculation' && order.includes('plot');
  if (!choices && values !== undefined) return;
  if (!choices && !trend) return axis === undefined ? { order } : undefined;
  if (model.template === 'plane-geometry') return;
  const p = model.params.find(p => p.id === axis);
  if (!p || (trend && p.options)) return;
  if (!choices) return { order, axis: p.id };

  // A click is an exact input, just like typing a threshold between slider ticks.
  if (!Array.isArray(values) || values.length < 2 || values.length > 4 || new Set(values).size !== values.length
    || !values.every(v => typeof v === 'number' && Number.isFinite(v) && v >= p.min && v <= p.max
      && (!p.options || p.options.some(o => o.value === v))
      && (model.template !== 'geometry-2d' || v === 0 || Math.abs(v) >= 1e-8))) return;
  return { order, axis: p.id, values };
}
