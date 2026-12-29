import { parseRuleSandbox, type Sandbox } from './ruleSandbox.ts';
import { validPoints, type Point } from './planeGeometry.ts';
import { coefficientControls } from './sandboxGeometry.ts';
import { calculate } from './sandboxCalculation.ts';
import { readTrial } from './triangleExperiment.ts';

export const scenarioIds = ['A', 'B', 'C'] as const;
export interface Inputs {
  values: Record<string, number>;
  points?: Point[];
  expanded: boolean;
}
export interface Scenario extends Inputs {
  id: typeof scenarioIds[number];
}
export interface Snapshot extends Inputs {
  sandbox: Sandbox;
  compare: boolean;
  // First entry is the selected reference. IDs stay stable when it changes.
  scenarios?: Scenario[];
}

const prefix = '<!-- molio-sandbox-v1 ';
const maxLine = 256 * 1024;

// Input identity is independent of the graph's expanded/collapsed presentation.
export function sameInputs(a: Inputs, b: Inputs) {
  if (a.points || b.points) {
    const other = b.points;
    return !!a.points && !!other && a.points.length === other.length &&
      a.points.every(([x, y], i) => other[i][0] === x && other[i][1] === y);
  }
  return Object.keys(a.values).every(k => a.values[k] === b.values[k]);
}

export function validInputs(sandbox: Sandbox, { points, values, expanded }: Inputs) {
  if (typeof expanded !== 'boolean' ||
    !values || typeof values !== 'object' || Array.isArray(values)) return false;
  if (sandbox.template === 'plane-geometry') {
    return !expanded && !Object.keys(values).length && validPoints(sandbox.shape, points);
  }
  if (points !== undefined || (expanded && sandbox.template !== 'geometry-2d')) return false;
  const params = sandbox.template === 'geometry-2d' ? coefficientControls(sandbox).all : sandbox.params;
  const inRange = Object.keys(values).length === params.length && params.every(p => {
    const v = values[p.id];
    if (!Object.hasOwn(values, p.id) || !Number.isFinite(v)) return false;
    if (sandbox.template === 'geometry-2d' && v !== 0 && Math.abs(v) < 1e-8) return false;
    return v >= p.min && v <= p.max &&
      (!p.options || p.options.some(o => o.value === v));
  });
  return inRange && (sandbox.template !== 'calculation' ||
    calculate(sandbox, values).every(reading => reading.result !== null));
}

// A is always the original exercise. Do not drop a bad B and relabel C as B.
export function readAlternatives(sandbox: Sandbox, initial: Inputs, raw: unknown): Scenario[] | null {
  if (raw === undefined) return [];
  if (!Array.isArray(raw) || !raw.length || raw.length >= scenarioIds.length || !validInputs(sandbox, initial)) return null;
  const scenarios: Scenario[] = [{ id: 'A', ...initial }];
  for (const entry of raw) {
    if (!entry || typeof entry !== 'object' || Object.keys(entry).length !== 1) return null;
    const plane = sandbox.template === 'plane-geometry';
    if (!Object.hasOwn(entry, plane ? 'points' : 'values')) return null;
    const input: Inputs = plane ? { values: {}, points: entry.points, expanded: false }
      : { values: entry.values, expanded: sandbox.template === 'geometry-2d' };
    if (!validInputs(sandbox, input) || scenarios.some(s => sameInputs(s, input))) return null;
    scenarios.push({ id: scenarioIds[scenarios.length], ...input });
  }
  return scenarios;
}

export function canRestore(snapshot: Snapshot) {
  const { sandbox, compare, scenarios } = snapshot;
  if (typeof compare !== 'boolean' || !validInputs(sandbox, snapshot)) return false;
  if (scenarios === undefined) return true;
  return Array.isArray(scenarios) && scenarios.length <= scenarioIds.length &&
    scenarios.every((item, i) => item && scenarioIds.includes(item.id) &&
      Object.keys(item).every(k => ['id', 'values', 'points', 'expanded'].includes(k)) &&
      validInputs(sandbox, item) &&
      !scenarios.slice(0, i).some(prev => prev.id === item.id || sameInputs(prev, item)));
}

// Byte encoding keeps paths, quotes and arbitrary Markdown out of the HTML
// comment syntax. It is portable data, not encryption. No chat history is stored.
export function snapshotMarker(snapshot: Snapshot) {
  if (!canRestore(snapshot)) return null;
  const bytes = new TextEncoder().encode(JSON.stringify(snapshot));
  if (bytes.length > maxLine * .75) return null;
  let binary = '';
  for (let i = 0; i < bytes.length; i += 4096) binary += String.fromCharCode(...bytes.subarray(i, i + 4096));
  const line = prefix + btoa(binary) + ' -->';
  return line.length <= maxLine ? line : null;
}

export function readSnapshot(content: string): Snapshot | null {
  if (!content.startsWith(prefix)) {
    const old = readTrial(content);
    if (!old) return null;
    return { sandbox: { version: 1, kind: 'rule-sandbox', template: 'plane-geometry',
      shape: 'right-triangle', title: '', points: old.initial, sources: [] },
      points: old.points, values: {}, expanded: false, compare: false };
  }
  const line = content.slice(0, maxLine + 1).split(/\r?\n/, 1)[0];
  if (line.length > maxLine || !line.endsWith(' -->')) return null;
  try {
    const bytes = Uint8Array.from(atob(line.slice(prefix.length, -4)), c => c.charCodeAt(0));
    const raw = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
    const parsed = parseRuleSandbox(JSON.stringify(raw.sandbox));
    if (!parsed.ok || parsed.invalidVerdicts.length) return null;
    const { values, points, expanded, compare } = raw;
    const snapshot = { sandbox: parsed.sandbox, values, points, expanded, compare,
      ...(raw.scenarios === undefined ? {} : { scenarios: raw.scenarios }) };
    return canRestore(snapshot) ? snapshot : null;
  } catch {
    return null;
  }
}
