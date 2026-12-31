import { Component, useEffect, useState, type ReactNode } from 'react';
import { useTrialVault, type TrialOwner } from '../trialMemory';
import { useI18n } from '../../i18n';
import { SandboxSources } from '../SandboxSources';
import { readDocuments } from './evidence';
import { decodeTrialMarker } from '../../utils/sandboxSnapshot';
import { useOpenUIPreference } from '../../utils/openUIEnabled';
import type { Values } from './profile';
import type { SandboxSource } from '../../utils/ruleSandbox';
import type { CalculationViews } from '../../utils/calculationViews';

// Keep the build flag inline. A guard imported from another module leaves
// the SDK's font assets in opted-out builds even when its JS is removed.
const loadCard = (import.meta.env.VITE_MOLIO_OPENUI ?? '1') === '1' ? () => {
  if (import.meta.env.DEV) {
    // react-lang 1.4.2 tries to fetch Inspect from a CDN on module load.
    // Set its single-mount guard before loading it. Covered by an offline E2E.
    Reflect.set(globalThis, Symbol.for('openui.devtools.autoMount'), true);
  }
  return import('./OpenUICard');
} : null;
export const notePrefix = '<!-- molio-openui-v1 ';

export interface SharedControls {
  code: string;
  values: Values;
  summary: string;
  changed: boolean;
  reset: (restore?: boolean) => void;
  render: (calculation: ReactNode, result: string, inputs?: Record<string, number>) => ReactNode;
}

export interface BlockProps {
  code: string;
  /** For derived panels show the model's original graph, never the generated program. */
  original?: string;
  complete: boolean;
  streaming?: boolean;
  memory?: TrialOwner;
  onAsk?: (text: string) => void;
  replay?: { values: unknown };
  binding?: {
    sources: SandboxSource[];
    group?: CalculationViews;
    render: (controls?: SharedControls) => ReactNode;
  };
}

class Boundary extends Component<{ children: ReactNode; fallback: ReactNode }> {
  state = { failed: false };
  static getDerivedStateFromError() { return { failed: true }; }
  render() { return this.state.failed ? this.props.fallback : this.props.children; }
}

export function Unsupported({ code, binding, memory, onAsk }: BlockProps) {
  const { t } = useI18n();
  const vault = useTrialVault();
  const paths = vault ? [...readDocuments(memory?.message.tools, vault.path).keys()].slice(0, 3) : [];
  return <>{binding?.render()}<div data-testid="openui-invalid" className="sandbox-generating">
    <p>{t('openui.fallback')}</p>
    {!!paths.length && <SandboxSources sources={paths.map(path => ({ path }))} evidence={memory} />}
    {onAsk && <button type="button" className="sandbox-ask" data-testid="openui-plain"
      onClick={() => onAsk(t('openui.plainRequest'))}>{t('openui.plain')}</button>}
    <details><summary>{t('openui.unavailable')}</summary>
      <pre>{code.slice(0, 12000)}</pre>
    </details>
  </div></>;
}

export function OpenUIBlock(props: BlockProps) {
  const { t } = useI18n();
  const { enabled } = useOpenUIPreference();
  const [Renderer, setRenderer] = useState<typeof import('./OpenUICard').default | null>();
  const active = props.complete || !!props.streaming;
  // Let the browser share the module. A Suspense fallback can otherwise
  // stay on screen for several frames after this first control is ready.
  useEffect(() => {
    if (!enabled || !loadCard || !active) return;
    let current = true;
    loadCard().then(
      module => { if (current) setRenderer(() => module.default); },
      () => { if (current) setRenderer(null); },
    );
    return () => { current = false; };
  }, [active, enabled]);

  if (!enabled || !loadCard) {
    if (props.replay) return null;
    // Preserve the standalone calculator in a paired answer. Keep inactive
    // content readable without evaluating a program or fetching its SDK.
    return <>{props.binding?.render()}
      <details className="sandbox-generating openui-disabled" data-testid="openui-disabled">
        <summary>{t('openui.disabled')}</summary>
        <pre>{props.original ?? props.code}</pre>
      </details>
    </>;
  }
  if (!active) return <div data-testid="openui-incomplete">{t('sandbox.incomplete')}</div>;
  if (Renderer === undefined) return <div data-testid="openui-loading">{t('sandbox.generating')}</div>;
  if (Renderer === null) return <Unsupported {...props} />;
  return <Boundary fallback={<Unsupported {...props} />}>
    <Renderer {...props} />
  </Boundary>;
}

export function OpenUINote({ content }: { content: string }) {
  const saved = decodeTrialMarker(notePrefix, content);
  if (!saved || typeof saved !== 'object' || !('code' in saved) || typeof saved.code !== 'string' || !('values' in saved)) return null;
  return <section className="sandbox-replay" data-testid="openui-replay">
    <OpenUIBlock key={content.split('\n', 1)[0]} code={saved.code} complete replay={{ values: saved.values }} />
  </section>;
}
