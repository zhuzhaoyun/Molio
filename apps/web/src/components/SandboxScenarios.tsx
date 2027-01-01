import { useId, useState } from 'react';
import { useI18n } from '../i18n';
import type { Sandbox } from '../utils/ruleSandbox';
import { sameInputs, scenarioIds, type Inputs, type Scenario } from '../utils/sandboxSnapshot';
import { scenarioComparison } from '../utils/sandboxScenarios';

interface Props {
  sandbox: Sandbox;
  current: Inputs;
  scenarios: Scenario[];
  valid: boolean;
  onChange: (next: Scenario[]) => void;
  onApply: (state: Inputs) => void;
  onAsk?: (text: string) => void;
}

export function SandboxScenarios({ sandbox, current, scenarios, valid, onChange, onApply, onAsk }: Props) {
  const { t } = useI18n();
  const [changesOnly, setChangesOnly] = useState(false);
  const title = useId();
  const active = scenarios.find(s => sameInputs(s, current));
  const free = scenarioIds.find(id => !scenarios.some(s => s.id === id));
  const canPin = valid && !!free && !active;
  const pin = (
    <button type="button" className="sandbox-ask" data-testid="sandbox-pin" disabled={!canPin}
      title={!valid ? t('sandbox.cannotSave') : active ? t('sandbox.pinned', { id: active.id })
        : !free ? t('sandbox.full') : t('sandbox.pinHint')}
      onClick={() => {
        if (free && canPin) onChange([...scenarios, { id: free, ...current }]);
      }}>
      {active ? t('sandbox.pinned', { id: active.id }) : !free ? t('sandbox.limit')
        : scenarios.length ? t('sandbox.pinNext', { id: free }) : t('sandbox.pin')}
    </button>
  );
  if (!scenarios.length) return pin;

  // A live preview never replaces a pinned column. Only the pinned states are persisted.
  const preview = canPin ? current : undefined;
  const { columns, rows, lines } = scenarioComparison(sandbox, scenarios, t, preview);
  const multiple = columns.length > 1;
  const baseline = scenarios[0].id;
  return (
    <section className="sandbox-scenarios" data-testid="sandbox-scenarios" aria-labelledby={title}>
      <div className="scenario-bar">
        <strong id={title}>{t('sandbox.scenarios')}</strong>
        {scenarios.length > 1 && (
          <label>{t('sandbox.baseline')}
            <select data-testid="sandbox-baseline-select" value={baseline} onChange={e => {
              const selected = scenarios.find(s => s.id === e.target.value);
              if (selected) onChange([selected, ...scenarios.filter(s => s !== selected)]);
            }}>
              {columns.filter(c => c.id !== 'current').map(c => <option key={c.id}>{c.id}</option>)}
            </select>
          </label>
        )}
        {pin}
      </div>
      {(!multiple || (!free && !active)) && <div className="scenario-hint">
        {t(!multiple ? 'sandbox.nextHint' : 'sandbox.full')}
      </div>}
      <table aria-labelledby={title}>
        <thead><tr>
          <th scope="col">{multiple ? t('sandbox.relativeTo', { id: baseline }) : t('sandbox.item')}</th>
          {columns.map(c => <th scope="col" key={c.id} data-reference={c.id === baseline} data-testid={'sandbox-scenario-' + c.id}>
            <div className="scenario-head">
              <span>{c.id === 'current' ? c.name : c.id}</span>
              {c.id !== 'current' && <button type="button" data-testid={'sandbox-remove-' + c.id}
                aria-label={t('sandbox.remove', { name: c.name })} title={t('sandbox.remove', { name: c.name })}
                onClick={() => onChange(scenarios.filter(s => s.id !== c.id))}>×</button>}
            </div>
          </th>)}
        </tr></thead>
        <tbody>
          {rows.map(({ label, cells }, index) => {
            if (multiple && changesOnly && !cells.some(c => c.changed)) return null;
            return <tr key={index}>
              <th scope="row">{label}</th>
              {cells.map((cell, i) => <td key={columns[i].id} data-changed={cell.changed}>
                <div>{cell.text}</div>
                {cell.verdict && <small>{cell.verdict}</small>}
                {cell.delta && <small>{cell.delta}</small>}
              </td>)}
            </tr>;
          })}
        </tbody>
        <tfoot><tr><td />
          {columns.map(c => {
            const saved = scenarios.find(s => s.id === c.id);
            return <td key={c.id}>{saved && <button type="button" data-testid={'sandbox-apply-' + c.id}
              disabled={saved === active} aria-label={t('sandbox.applyName', { name: c.name })}
              onClick={() => onApply(saved)}>{t(saved === active ? 'sandbox.current' : 'sandbox.apply')}</button>}</td>;
          })}
        </tr></tfoot>
      </table>
      {multiple && <div className="scenario-bar">
        <label><input type="checkbox" data-testid="sandbox-diff-only" checked={changesOnly}
          onChange={e => setChangesOnly(e.currentTarget.checked)} />{t('sandbox.diffOnly')}</label>
        {onAsk && <button type="button" className="sandbox-ask" data-testid="sandbox-ask-scenarios"
          onClick={() => onAsk([sandbox.title, ...lines, t('sandbox.askScenariosPrompt')].join('\n'))}>
          {t('sandbox.askScenarios')}
        </button>}
      </div>}
    </section>
  );
}
