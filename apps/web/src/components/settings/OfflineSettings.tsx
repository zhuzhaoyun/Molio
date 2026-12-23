import { useCallback, useEffect, useState, type ReactNode } from 'react';
import { useLocation } from 'react-router-dom';
import { api } from '../../api/client';
import { useI18n } from '../../i18n';
import { ExternalLinkIcon } from '../icons';
import { VoiceModelPanel } from '../VoiceModelPanel';

type Resource = { state: string; progress?: number; path?: string | null };
const docling = ['docling'];

async function readDocling(): Promise<Resource> {
  const item: { status: string; progress?: number; path?: string | null } | undefined = (
    await api.getPreloadStatus()
  ).docling;
  if (!item) throw Error('Docling status unavailable');
  // The daemon remembers dismissal across restarts, including an intervening manual install.
  const state = item.status === 'dismissed' && item.path ? 'installed' : item.status;
  return { state, progress: item.progress, path: item.path };
}

// Wait for the first SSE event, not the entire installation. The daemon
// continues the transfer after navigation and status polling controls pause.
function startDocling() {
  return new Promise<void>((resolve, reject) => {
    api.startPreload(docling, () => resolve()).then(resolve, reject);
  });
}

// Read each resource independently. A failed request must never look like a missing install.
function useResource(read: () => Promise<Resource>) {
  const [item, setItem] = useState<Resource>({ state: 'checking' });
  const [pending, setPending] = useState(false);
  const [failed, setFailed] = useState(false);
  const [revision, setRevision] = useState(0);
  const refresh = useCallback(() => setRevision((n) => n + 1), []);
  useEffect(() => {
    if (pending) return;
    let alive = true;
    let timer: ReturnType<typeof setTimeout>;
    async function poll() {
      try {
        const next = await read();
        if (!alive) return;
        setItem(next);
        if (['downloading', 'preloading', 'unchecked'].includes(next.state)) timer = setTimeout(poll, 1200);
      } catch {
        if (alive) setItem({ state: 'unavailable' });
      }
    }
    void poll();
    window.addEventListener('focus', refresh);
    return () => {
      alive = false;
      clearTimeout(timer);
      window.removeEventListener('focus', refresh);
    };
  }, [pending, read, refresh, revision]);

  async function act(run: () => Promise<void>) {
    setPending(true);
    setFailed(false);
    try {
      await run();
    } catch {
      setFailed(true);
    } finally {
      setPending(false);
      refresh();
    }
  }
  return { item, pending, failed, act, refresh };
}

type Footprint = { environment: number; python: number; shared: number };
function DoclingSpace() {
  const { t } = useI18n();
  const [space, setSpace] = useState<Footprint>();
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    const controller = new AbortController();
    fetch('/api/preload/footprint', { signal: controller.signal })
      .then(async (res) => {
        if (!res.ok) throw Error();
        const data: Footprint = await res.json();
        if (!controller.signal.aborted) setSpace(data);
      })
      .catch(() => {
        if (!controller.signal.aborted) setFailed(true);
      });
    return () => controller.abort();
  }, []);
  if (failed) return <p role="alert">{t('offline.spaceFailed')}</p>;
  if (!space) return <p>{t('offline.measuring')}</p>;
  return (
    <dl className="offline-space">
      {(['environment', 'python', 'shared'] as const).map((key) => (
        <div key={key}>
          <dt>{t('offline.' + key)}</dt>
          <dd data-testid={'docling-' + key}>
            {space[key] >= 1e9
              ? Number((space[key] / 1e9).toFixed(2)) + ' GB'
              : Number((space[key] / 1e6).toFixed(2)) + ' MB'}
          </dd>
        </div>
      ))}
    </dl>
  );
}

const references = {
  search: [
    ['BAAI · BGE', 'https://huggingface.co/BAAI/bge-small-zh-v1.5'],
    ['Xenova · ONNX', 'https://huggingface.co/Xenova/bge-small-zh-v1.5'],
  ],
  voice: [
    ['SenseVoice', 'https://github.com/FunAudioLLM/SenseVoice'],
    ['sherpa-onnx', 'https://huggingface.co/csukuangfj/sherpa-onnx-sense-voice-zh-en-ja-ko-yue-2024-07-17'],
    ['Silero VAD', 'https://github.com/snakers4/silero-vad'],
  ],
  docling: [
    ['Docling', 'https://github.com/docling-project/docling'],
    ['PyPI', 'https://pypi.org/project/docling/'],
  ],
} as const;

function Source({ kind, children }: { kind: 'search' | 'voice' | 'docling'; children?: ReactNode }) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  return (
    <details className="offline-details" onToggle={(e) => setOpen(e.currentTarget.open)}>
      <summary>{t(kind === 'docling' ? 'offline.spaceSource' : 'offline.source')}</summary>
      <div>
        <p>{t('offline.' + kind + 'Origin')}</p>
        <p>{t('offline.' + kind + 'Network')}</p>
        <div className="offline-links">
          {references[kind].map(([name, url]) => (
            <a key={url} href={url} rel="noopener noreferrer" target="_blank">
              {name} <ExternalLinkIcon size={12} />
            </a>
          ))}
        </div>
        {open && children}
      </div>
    </details>
  );
}

function ResourceRow({ kind }: { kind: 'search' | 'docling' }) {
  const { t } = useI18n();
  const search = kind === 'search';
  const { item, pending, failed, act, refresh } = useResource(search ? api.getVecPreloadStatus : readDocling);
  const { state, progress, path } = item;
  const busy = state === 'downloading' || state === 'preloading';
  const installed = state === 'installed' || state === 'downloaded';
  const hint = search
    ? state === 'disabled' || state === 'dismissed'
      ? 'offline.searchOffHint'
      : 'offline.searchHint'
    : installed
      ? 'offline.installedHint'
      : 'offline.doclingHint';
  const button = (id: string, action: () => Promise<void>, label = id) => (
    <button
      type="button"
      className="rt-btn"
      data-testid={kind + '-' + id}
      disabled={pending}
      onClick={() =>
        void act(async () => {
          if (!search) window.dispatchEvent(new Event('molio:preload-managed'));
          await action();
        })
      }
    >
      {t('offline.' + label)}
    </button>
  );
  function actions() {
    if (state === 'unavailable')
      return (
        <button type="button" className="rt-btn" onClick={refresh}>
          {t('offline.retry')}
        </button>
      );
    if (search) {
      if (!['dismissed', 'ready', 'idle', 'failed', 'downloading'].includes(state)) return null;
      if (state === 'dismissed') return button('enable', api.undismissVecPreload);
      return (
        <>
          {(state === 'idle' || state === 'failed') &&
            button('start', api.startVecPreload, state === 'idle' ? 'download' : 'retry')}
          {button('disable', api.dismissVecPreload)}
        </>
      );
    }
    const reveal = window.__electron__?.showItemInFolder;
    if (installed && path && reveal) {
      return (
        <button className="rt-btn" type="button" disabled={pending} data-testid="docling-reveal"
          onClick={() => void act(() => reveal(path))}>
          {t('offline.reveal')}
        </button>
      );
    }
    if (state === 'preloading') return button('pause', () => api.pausePreload(docling));
    if (state === 'dismissed') return button('remind', () => api.undismissPreload(docling));
    if (state === 'missing' || state === 'paused' || state === 'failed')
      return (
        <>
          {state === 'missing' && button('dismiss', () => api.dismissPreload(docling))}
          {button(
            'start',
            startDocling,
            state === 'paused' ? 'resume' : state === 'failed' ? 'retry' : 'install',
          )}
        </>
      );
    return null;
  }
  return (
    <section data-testid={'offline-' + kind} data-state={state}>
      <div className="preference-row">
        <div>
          <h3>
            {t('offline.' + kind)}{' '}
            <span className="offline-state" role="status">
              {t('offline.' + kind + '.' + state)}
              {busy && ' ' + Math.round(progress ?? 0) + '%'}
            </span>
          </h3>
          <p className="settings-choice-hint">{t(hint)}</p>
          {busy && <progress value={progress ?? 0} max={100} aria-label={t('offline.' + kind)} />}
          {failed && <p role="alert">{t('offline.actionFailed')}</p>}
        </div>
        <div className="offline-actions">{actions()}</div>
      </div>
      <Source kind={kind}>
        {!search && (
          <>
            {path && (
              <p>
                {t('offline.location')} <code>{path}</code>
              </p>
            )}
            <DoclingSpace key={state} />
            <p>{t('offline.sharedHint')}</p>
          </>
        )}
      </Source>
    </section>
  );
}

export function OfflineSettings() {
  const { t } = useI18n();
  const { hash } = useLocation();
  useEffect(() => {
    if (hash === '#offline-resources')
      document.getElementById('offline-resources')?.scrollIntoView({ block: 'start' });
  }, [hash]);
  return (
    <section className="settings-section offline-resources" id="offline-resources">
      <h2 className="rt-section-title">{t('offline.title')}</h2>
      <div className="preferences-group">
        <ResourceRow kind="search" />
        {window.__electron__?.voice && (
          <section data-testid="voice-settings">
            <div className="voice-panel">
              <VoiceModelPanel inSettings />
            </div>
            <Source kind="voice" />
          </section>
        )}
        <ResourceRow kind="docling" />
      </div>
    </section>
  );
}
