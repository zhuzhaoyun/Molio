import { useSyncExternalStore } from 'react';
import { useTrialVault, type TrialMemory } from './trialMemory';
import { api } from '../api/client';
import { useFileNavigation } from '../hooks/useFileNavigation';
import { useI18n } from '../i18n';
import { canRestore, encodeTrialMarker, sharedPrefix, snapshotMarker, type Snapshot } from '../utils/sandboxSnapshot';
import { scenarioComparison } from '../utils/sandboxScenarios';
import { evaluateRuleSandbox, type SandboxSource } from '../utils/ruleSandbox';
import type { SharedControls } from './openui/OpenUIBlock';
import { slugifyTitle } from '../utils/exportFileName';

export function plain(text: string) {
  return text.replace(/[\r\n]+/g, ' ').replace(/[&<>\[\]!*_`~|\\]/g, c => '&#' + c.charCodeAt(0) + ';');
}

export function SaveSandbox({ snapshot, before, after, sources, valid, shared, trial }: {
  trial: TrialMemory; shared?: SharedControls;
  snapshot: Snapshot; before: string; after: string; sources: SandboxSource[]; valid: boolean;
}) {
  const { t } = useI18n();
  const { sandbox, ...inputs } = snapshot;
  const scenarios = snapshot.scenarios ?? [];
  return <SaveTrial trial={trial} name={sandbox.title} showPrevious={!!shared}
    inputs={shared ? [inputs, shared.code, shared.values] : inputs} ready={valid && canRestore(snapshot)} build={() => {
    const pinnedSources = sandbox.template === 'threshold-axis'
      ? scenarios.flatMap(s => evaluateRuleSandbox(sandbox, s.values).sources) : [];
    return {
      marker: shared ? encodeTrialMarker(sharedPrefix, {
        calculation: snapshot, code: shared.code, values: shared.values,
      }) : snapshotMarker(snapshot),
      sources: [...sources, ...pinnedSources],
      lines: [
        '**' + t('sandbox.initial') + '**　' + plain(before),
        '**' + t('sandbox.trialSavedState') + '**　' + plain(after),
        ...(shared ? [plain(shared.summary)] : []),
        ...(scenarios.length ? ['## ' + t('sandbox.scenarios'),
          ...scenarioComparison(sandbox, scenarios, t).lines.map(plain)] : []),
      ],
    };
  }} />;
}

/** Shared explicit write and reopen. Builds and encodes a snapshot only on click. */
export function SaveTrial({ trial, name, inputs, ready, build, showPrevious }: {
  trial: TrialMemory; showPrevious?: boolean;
  name: string; inputs: unknown; ready: boolean;
  build: () => { marker: string | null; sources: SandboxSource[]; lines: string[] };
}) {
  const { t } = useI18n();
  const vault = useTrialVault();
  const { openFile } = useFileNavigation();
  const { writing, last, failed } = useSyncExternalStore(trial.subscribe, trial.readSave);
  const key = JSON.stringify([vault?.id, inputs]);
  const current = last?.key === key ? last : undefined;
  const error = failed?.key === key ? failed : undefined;
  const save = async () => {
    if (!vault || !ready || trial.readSave().writing) return;
    if (current?.path) {
      openFile(vault.id, current.path, { focusReader: true });
      return;
    }
    trial.updateSave({ last, writing: true });
    try {
      const { marker, lines, sources } = build();
      if (!marker) {
        trial.updateSave({ last, failed: { key, tooLarge: true } });
        return;
      }
      const title = t('sandbox.trialName') + ' ' + name;
      const id = Array.from(crypto.getRandomValues(new Uint8Array(8)), n => n.toString(16).padStart(2, '0')).join('');
      const path = slugifyTitle(title) + '-' + id + '.md';
      // Only create wiki links for plain relative vault paths. Never embed
      // arbitrary model-authored Markdown, HTML or code in a saved note.
      const links = [...new Set(sources.map(s => s.path))].filter(p =>
        /^[\p{L}\p{N} ._()（）/-]+$/u.test(p) && !p.startsWith('/') && !p.split('/').includes('..'));
      const content = [
        marker, '# ' + plain(title), t('sandbox.trialNote'), ...lines,
        ...(links.length ? ['## ' + t('quiz.sources'), links.map(p => '- [[' + p + ']]').join('\n')] : []),
      ].join('\n\n') + '\n';
      await api.writeFile(vault.id, path, content);
      trial.updateSave({ last: { key, path, vaultId: vault.id } });
    } catch {
      trial.updateSave({ last, failed: { key } });
    }
  };

  return <>
    <button type="button" className="sandbox-ask" data-testid="sandbox-save-trial"
      title={!ready ? t('sandbox.cannotSave') : vault ? current?.path ?? t('sandbox.trialVault', { name: vault.name }) : t('sandbox.trialVaultUnavailable')}
      disabled={!ready || !vault || writing || error?.tooLarge} onClick={save}>
      {t(error?.tooLarge ? 'sandbox.trialTooLarge' : writing ? 'sandbox.trialSaving' : current?.path ? 'sandbox.trialSaved' : error ? 'sandbox.trialFailed' : 'sandbox.saveTrial')}
    </button>
    {showPrevious && !current && vault && last?.vaultId === vault.id &&
      <button type="button" className="sandbox-ask" data-testid="sandbox-open-saved" title={last.path}
        onClick={() => openFile(vault.id, last.path, { focusReader: true })}>
        {t('sandbox.openLastTrial')}
      </button>}
  </>;
}
