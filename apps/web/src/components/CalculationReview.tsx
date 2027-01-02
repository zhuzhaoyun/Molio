import { useI18n } from '../i18n';
import type { CalculationCheck } from '../utils/calculationCheck';
import type { SandboxSource } from '../utils/ruleSandbox';
import type { TrialOwner } from './trialMemory';
import { SandboxSources } from './SandboxSources';

function Comparison({ check }: { check: CalculationCheck }) {
  const { t } = useI18n();
  return <dl className="calculation-comparison">
    <dt>{t('sandbox.claim')}</dt><dd>{check.statement}</dd>
    <dt>{t('sandbox.checkedInput')}</dt><dd>{check.inputs}</dd>
    <dt>{t('sandbox.recalculated')}</dt><dd>{check.outputs.join(' · ')}</dd>
    {check.difference && <><dt>{t('sandbox.absoluteGap')}</dt><dd>{check.difference}</dd></>}
  </dl>;
}

export function CalculationAgreement({ checks }: { checks?: CalculationCheck[] }) {
  const { t } = useI18n();
  if (!checks?.length) return null;
  return <details className="calculation-agreement" data-testid="sandbox-agreement" data-chat-local="">
    <summary>{t('sandbox.agreement', { count: checks.length })}</summary>
    {checks.map((check, i) => <Comparison check={check} key={i} />)}
  </details>;
}

export function CalculationConflict({ check, memory, sources, onAsk }: {
  check: CalculationCheck;
  memory: TrialOwner;
  sources: SandboxSource[];
  onAsk?: (text: string) => void;
}) {
  const { t } = useI18n();
  const prompt = t('sandbox.recheckPrompt', { inputs: check.bindings });
  return <section className="sandbox-card calculation-conflict" data-testid="sandbox-conflict" data-chat-local="">
    <div role="status">
      <strong>{t('sandbox.conflict')}</strong>
      <Comparison check={check} />
    </div>
    {check.formulas.some(Boolean) && <details>
      <summary>{t('sandbox.checkFormula')}</summary>
      {check.formulas.map((line, i) => <div key={i}>{line}</div>)}
    </details>}
    {!memory.message.streaming && <div className="sandbox-footer">
      <SandboxSources sources={sources} evidence={memory} collapsibleQuotes />
      {onAsk && <button className="sandbox-ask" type="button" data-testid="sandbox-recheck"
        title={prompt} onClick={() => onAsk(prompt)}>{t('sandbox.recheck')}</button>}
    </div>}
  </section>;
}
