import { useState } from 'react';
import { api } from '../api/client';
import { useFileNavigation } from '../hooks/useFileNavigation';
import { useI18n } from '../i18n';
import { useActiveVault } from '../stores/vaultStore';
import { rightMetrics, type Point } from '../utils/planeGeometry';
import { readTrial, trialMarker } from '../utils/triangleExperiment';
import type { PlaneSandbox } from '../utils/ruleSandbox';
import { describeRightTriangle } from './RightTriangle';
import { SandboxPlane } from './SandboxPlane';

export function SaveTriangle({ plane, points }: { plane: PlaneSandbox; points: Point[] }) {
  const { t } = useI18n();
  const vault = useActiveVault();
  const { openFile } = useFileNavigation();
  const [writing, setWriting] = useState(false);
  const [result, setResult] = useState<{ key: string; path?: string }>();
  const marker = trialMarker(plane.points, points);
  const key = JSON.stringify([vault?.id, marker]);
  const current = result?.key === key ? result : undefined;
  const available = vault && !vault.pathMissing;
  const save = async () => {
    if (!available || writing) return;
    if (current?.path) {
      openFile(vault.id, current.path);
      return;
    }
    setWriting(true);
    try {
      const { a, b } = rightMetrics(points);
      const title = t('sandbox.trialName') + ' ' + a + ' × ' + b;
      const id = Array.from(crypto.getRandomValues(new Uint8Array(8)), n => n.toString(16).padStart(2, '0')).join('');
      const path = title + '-' + id + '.md';
      // Only create wiki links for plain relative vault paths. Never embed
      // arbitrary model-authored Markdown, HTML or code in a saved note.
      const sources = [...new Set(plane.sources.map(s => s.path))].filter(p =>
        /^[\p{L}\p{N} ._()（）/-]+$/u.test(p) && !p.startsWith('/') && !p.split('/').includes('..'));
      const content = [
        marker, '# ' + title, t('sandbox.trialNote'),
        '**' + t('sandbox.initial') + '**　' + describeRightTriangle(plane.points),
        '**' + t('sandbox.trialSavedState') + '**　' + describeRightTriangle(points),
        ...(sources.length ? ['## ' + t('quiz.sources'), sources.map(p => '- [[' + p + ']]').join('\n')] : []),
      ].join('\n\n') + '\n';
      await api.writeFile(vault.id, path, content);
      setResult({ key, path });
    } catch {
      setResult({ key });
    } finally {
      setWriting(false);
    }
  };

  return (
    <button type="button" className="sandbox-ask" data-testid="sandbox-save-trial"
      title={available ? current?.path ?? t('sandbox.trialVault', { name: vault.name }) : t('sandbox.noVault')}
      disabled={!available || writing} onClick={save}>
      {t(writing ? 'sandbox.trialSaving' : current?.path ? 'sandbox.trialSaved' : current ? 'sandbox.trialFailed' : 'sandbox.saveTrial')}
    </button>
  );
}

export function TriangleNote({ content }: { content: string }) {
  const trial = readTrial(content);
  return trial ? <Replay key={trial.key} initial={trial.initial} saved={trial.points} /> : null;
}

function Replay({ initial, saved }: { initial: Point[]; saved: Point[] }) {
  const { t } = useI18n();
  const [points, setPoints] = useState(saved);
  const [compare, setCompare] = useState(false);
  return (
    <section className="sandbox-card" data-testid="sandbox-replay">
      <div className="sandbox-heading">
        <strong className="sandbox-card-title">{t('sandbox.trialReplay')}</strong>
        <button type="button" data-testid="sandbox-compare" aria-pressed={compare}
          onClick={() => setCompare(!compare)}>{t('sandbox.compare')}</button>
        <button type="button" data-testid="sandbox-restore" disabled={points === saved}
          onClick={() => { setPoints(saved); setCompare(false); }}>{t('sandbox.trialRestore')}</button>
      </div>
      <SandboxPlane shape="right-triangle" points={points} initial={initial} compare={compare} onMove={setPoints} />
    </section>
  );
}
