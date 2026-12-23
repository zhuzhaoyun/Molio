import { parseRuleSandbox, type Sandbox } from './ruleSandbox.ts';
import { validPoints, type Point } from './planeGeometry.ts';
import { coefficientControls } from './sandboxGeometry.ts';
import { readTrial } from './triangleExperiment.ts';

export interface Snapshot {
  sandbox: Sandbox;
  values: Record<string, number>;
  points?: Point[];
  expanded: boolean;
  compare: boolean;
}

const prefix = '<!-- molio-sandbox-v1 ';
const maxLine = 256 * 1024;

export function canRestore({ sandbox, points, values, expanded, compare }: Snapshot) {
  if (typeof expanded !== 'boolean' || typeof compare !== 'boolean' ||
    !values || typeof values !== 'object' || Array.isArray(values)) return false;
  if (sandbox.template === 'plane-geometry') {
    return !expanded && !Object.keys(values).length && validPoints(sandbox.shape, points);
  }
  if (points !== undefined || (expanded && sandbox.template !== 'geometry-2d')) return false;
  const params = sandbox.template === 'geometry-2d' ? coefficientControls(sandbox).all : sandbox.params;
  return Object.keys(values).length === params.length && params.every(p => {
    const v = values[p.id];
    return Object.hasOwn(values, p.id) && Number.isFinite(v) && v >= p.min && v <= p.max &&
      (!p.options || p.options.some(o => o.value === v));
  });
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
    const snapshot = { sandbox: parsed.sandbox, values, points, expanded, compare };
    return canRestore(snapshot) ? snapshot : null;
  } catch {
    return null;
  }
}
