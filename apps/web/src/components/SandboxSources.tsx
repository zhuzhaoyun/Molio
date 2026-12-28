import { useEffect, useMemo, useState } from 'react';
import { api } from '../api/client';
import { useTrialVault } from './trialMemory';
import type { ChatMessage } from '../hooks/useChatCore';
import { checkDocument, readDocuments, type SourceStatus } from './openui/evidence';
import { useWikiLinkClick } from '../hooks/useWikiLinkClick';
import { useI18n } from '../i18n';
import { plainAlgebra } from '../utils/markdown';
import type { SandboxSource } from '../utils/ruleSandbox';
import { disambiguateLabels } from '../utils/workSteps';

function groupSources(sources: SandboxSource[]) {
  const byPath = new Map<string, Set<string>>();
  for (const { path, quote } of sources) {
    const quotes = byPath.get(path) ?? new Set<string>();
    if (quote) quotes.add(quote);
    byPath.set(path, quotes);
  }
  const rows = Array.from(byPath, ([path, quotes]) => ({
    path, label: path.split('/').pop() || path, quotes: [...quotes],
  }));
  disambiguateLabels(rows);
  return rows;
}

type Evidence = { message: ChatMessage };
type Row = ReturnType<typeof groupSources>[number];

function SourceCheck({ row, evidence }: { row: Row; evidence: Evidence | null }) {
  const { t } = useI18n();
  const vault = useTrialVault();
  const tools = evidence?.message.tools;
  const [match, setMatch] = useState<{ row: Row; vault: typeof vault; tools: typeof tools; status: SourceStatus }>();
  useEffect(() => {
    if (!tools || !vault) return;
    let current = true;
    const lookup = async (path: string, withText: boolean) => {
      if (withText) return api.readFile(vault.id, path);
      const resolved = await api.resolveFilePath(vault.id, path);
      return resolved ? { path: resolved } : null;
    };
    void checkDocument(row.path, row.quotes, readDocuments(tools, vault.path), lookup).then(status => {
      if (current) setMatch({ row, vault, tools, status });
    });
    return () => { current = false; };
  }, [row, tools, vault]);
  const status = match?.row === row && match.vault === vault && match.tools === tools ? match.status : 'unconfirmed';
  return <span className="sandbox-source-status" data-testid="source-status" data-status={status}>
    {t('openui.' + status)}
  </span>;
}

export function SandboxSources({ sources, evidence, collapsibleQuotes }: {
  sources: SandboxSource[]; evidence?: Evidence | null; collapsibleQuotes?: boolean;
}) {
  const { t } = useI18n();
  const vault = useTrialVault();
  const handleProseClick = useWikiLinkClick({ focusReader: true, vaultId: vault?.id ?? null });
  const rows = useMemo(() => groupSources(sources), [sources]);
  if (!rows.length) return null;
  return (
    <div className="sandbox-sources" data-testid="sandbox-sources" onClick={handleProseClick}>
      <div className="quiz-section-label">{t('quiz.sources')}</div>
      {rows.map(source => (
        <div className="quiz-source-row" key={source.path}>
          <button
            type="button"
            className="kb-wiki-link quiz-source"
            data-testid="sandbox-source"
            data-file-path={source.path}
            disabled={!vault}
            title={vault ? source.path : t('sandbox.trialVaultUnavailable')}
          >
            {source.label.replace(/\.md$/i, '') || source.path}
          </button>
          {evidence !== undefined && <SourceCheck row={source} evidence={evidence} />}
          {collapsibleQuotes && source.quotes.length > 0 ? (
            <details className="sandbox-source-detail">
              <summary data-testid="sandbox-quote-toggle">{t('openui.quotes')}</summary>
              {source.quotes.map(q => <div data-testid="sandbox-quote" className="quiz-source-quote" key={q}>{q}</div>)}
            </details>
          ) : source.quotes.map(quote => <span key={quote} className="quiz-source-quote">{plainAlgebra(quote)}</span>)}
        </div>
      ))}
    </div>
  );
}
