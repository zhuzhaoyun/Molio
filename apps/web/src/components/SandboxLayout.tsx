import type { ReactNode } from 'react';
import { useI18n } from '../i18n';
import { evaluateRuleSandbox, type Sandbox } from '../utils/ruleSandbox';
import { calculate, displayAmount, parameterText } from '../utils/sandboxCalculation';
import { analyzeCurve, coefficientControls, curveStatus } from '../utils/sandboxGeometry';
import type { SandboxLayout as Layout, SandboxSection } from '../utils/sandboxLayout';
import { SandboxTrend } from './SandboxTrend';

type Values = Record<string, number>;
type Parts = { result: ReactNode; formula?: ReactNode; revealSteps?: boolean; plot?: ReactNode };
export type Arrange = (parts: Parts) => ReactNode;

interface Props {
  layout: Layout;
  sandbox: Sandbox;
  values: Values;
  expanded: boolean;
  onAdjust: (targets: string[], value: number) => void;
  controls: ReactNode;
  parts: Parts;
}

// The template owns its controls, result and formula. Layout can position them,
// but has no access to the host's ask, save or navigation callbacks.
export function SandboxLayout({ layout, sandbox, values, expanded, onAdjust, controls, parts }: Props) {
  const { t } = useI18n();
  const sections: Partial<Record<SandboxSection, ReactNode>> = { ...parts, controls };
  const p = 'params' in sandbox && sandbox.params.find(param => param.id === layout.axis);
  if (p && sandbox.template === 'calculation' && layout.order.includes('plot')) {
    sections.plot = <SandboxTrend model={sandbox} axis={p} values={values}
      onChange={v => onAdjust([p.id], v)} />;
  }
  if (p && layout.values) {
    // The model can bind an alias to one or more coefficients. After expanding,
    // only adjust the focused coefficient, just like its independent slider.
    const binding = sandbox.template === 'geometry-2d'
      ? coefficientControls(sandbox).focused[sandbox.params.indexOf(p)] : undefined;
    const keys = binding ? (expanded ? [binding.id] : binding.targets) : [p.id];
    const label = binding && expanded ? t('sandbox.coefficient.' + binding.id) : p.label;
    const preview = (next: Values) => {
      if (sandbox.template === 'threshold-axis') return evaluateRuleSandbox(sandbox, next).title;
      if (sandbox.template === 'geometry-2d') return t('sandbox.' + curveStatus(analyzeCurve(next.a, next.b, next.c)));
      const last = calculate(sandbox, next).at(-1)!;
      return last.result ? displayAmount(last.result) + (last.step.unit ?? '') : '—';
    };
    sections.compare = (
      <div role="group" aria-label={label} className="sandbox-choices">
        <span>{t('sandbox.tryValues', { label })}</span>
        <div>
          {layout.values.map(v => {
            const next = { ...values, ...Object.fromEntries(keys.map(k => [k, v])) };
            return <button type="button" data-testid="sandbox-choice" key={v}
              aria-pressed={keys.every(k => values[k] === v)} onClick={() => onAdjust(keys, v)}>
              <span>{parameterText(p, v)}</span>
              <strong>{preview(next)}</strong>
            </button>;
          })}
        </div>
      </div>
    );
  }
  return (
    <div className="sandbox-layout" data-testid="sandbox-layout">
      {layout.order.map(id => <div key={id} data-section={id}>{sections[id]}</div>)}
      {parts.formula && !layout.order.includes('formula') &&
        <details open={parts.revealSteps || undefined}>
          <summary>{t('sandbox.steps')}</summary>{parts.formula}
        </details>}
    </div>
  );
}
