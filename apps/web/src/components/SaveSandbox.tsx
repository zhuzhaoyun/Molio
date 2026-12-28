import { useState } from 'react';
import { api } from '../api/client';
import { useFileNavigation } from '../hooks/useFileNavigation';
import { useI18n } from '../i18n';
import { useActiveVault } from '../stores/vaultStore';
import { snapshotMarker, type Snapshot } from '../utils/sandboxSnapshot';
import { scenarioComparison } from '../utils/sandboxScenarios';
import { evaluateRuleSandbox, type SandboxSource } from '../utils/ruleSandbox';
import { slugifyTitle } from '../utils/exportFileName';

function plain(text: string) {
  return text.replace(/[\r\n]+/g, ' ').replace(/[&<>\[\]!*_`~|\\]/g, c => '&#' + c.charCodeAt(0) + ';');
}

export function SaveSandbox({ snapshot, before, after, sources, valid }: {
  snapshot: Snapshot; before: string; after: string; sources: SandboxSource[]; valid: boolean;
}) {
  const { t } = useI18n();
  const vault = useActiveVault();
  const { openFile } = useFileNavigation();
  const [writing, setWriting] = useState(false);
  const [result, setResult] = useState<{ key: string; path?: string; tooLarge?: boolean }>();
  const { sandbox, values, points, expanded, compare, scenarios = [] } = snapshot;
  const key = JSON.stringify([vault?.id, values, points, expanded, compare, scenarios]);
  const current = result?.key === key ? result : undefined;
  const available = vault && !vault.pathMissing;
  const save = async () => {
    if (!available || !valid || writing) return;
    if (current?.path) {
      openFile(vault.id, current.path);
      return;
    }
    setWriting(true);
    try {
      const marker = snapshotMarker(snapshot);
      if (!marker) {
        setResult({ key, tooLarge: true });
        return;
      }
      const title = t('sandbox.trialName') + ' ' + sandbox.title;
      const id = Array.from(crypto.getRandomValues(new Uint8Array(8)), n => n.toString(16).padStart(2, '0')).join('');
      const path = slugifyTitle(title) + '-' + id + '.md';
      // Only create wiki links for plain relative vault paths. Never embed
      // arbitrary model-authored Markdown, HTML or code in a saved note.
      const pinnedSources = sandbox.template === 'threshold-axis'
        ? scenarios.flatMap(s => evaluateRuleSandbox(sandbox, s.values).sources) : [];
      const links = [...new Set([...sources, ...pinnedSources].map(s => s.path))].filter(p =>
        /^[\p{L}\p{N} ._()（）/-]+$/u.test(p) && !p.startsWith('/') && !p.split('/').includes('..'));
      const content = [
        marker, '# ' + plain(title), t('sandbox.trialNote'),
        '**' + t('sandbox.initial') + '**　' + plain(before),
        '**' + t('sandbox.trialSavedState') + '**　' + plain(after),
        ...(scenarios.length ? ['## ' + t('sandbox.scenarios'),
          ...scenarioComparison(sandbox, scenarios, t).lines.map(plain)] : []),
        ...(links.length ? ['## ' + t('quiz.sources'), links.map(p => '- [[' + p + ']]').join('\n')] : []),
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
      title={!valid ? t('sandbox.cannotSave') : available ? current?.path ?? t('sandbox.trialVault', { name: vault.name }) : t('sandbox.noVault')}
      disabled={!valid || !available || writing || current?.tooLarge} onClick={save}>
      {t(current?.tooLarge ? 'sandbox.trialTooLarge' : writing ? 'sandbox.trialSaving' : current?.path ? 'sandbox.trialSaved' : current ? 'sandbox.trialFailed' : 'sandbox.saveTrial')}
    </button>
  );
}
