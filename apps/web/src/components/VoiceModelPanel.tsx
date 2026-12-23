import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { useI18n } from '../i18n';
import type { VoiceModelStatus } from '../types/electron';
import '../styles/voice.css';

let current: VoiceModelStatus | undefined;
let revision = 0;
const listeners = new Set<() => void>();
function publish(status: VoiceModelStatus) {
  revision++;
  current = status;
  for (const notify of listeners) notify();
}

export async function refreshVoiceModel() {
  const api = window.__electron__?.voice;
  if (!api) return;
  const start = revision;
  const status = await api.status();
  if (revision === start) publish(status);
  return current;
}

function subscribe(notify: () => void) {
  listeners.add(notify);
  return () => { listeners.delete(notify); };
}

export function useVoiceModel() {
  return useSyncExternalStore(subscribe, () => current);
}

// One listener per renderer stays mounted when the user leaves the chat.
export function VoiceModelNotice() {
  const { t } = useI18n();
  const [message, setMessage] = useState('');
  useEffect(() => {
    const api = window.__electron__?.voice;
    if (!api) return;
    let timer: ReturnType<typeof setTimeout>;
    function flash(key: string) {
      clearTimeout(timer);
      setMessage(key);
      timer = setTimeout(() => setMessage(''), 3500);
    }
    const background = () => flash('backgroundHint');
    window.addEventListener('voice-background', background);
    const unsubscribe = api.onModelChanged?.((next) => {
      const previous = current?.state;
      publish(next);
      if (previous === 'downloading' && (next.state === 'ready' || next.state === 'failed')) {
        flash(next.state === 'ready' ? 'ready' : 'failedHint');
      } else if (next.state !== previous) {
        clearTimeout(timer);
        setMessage('');
      }
    });
    void refreshVoiceModel().catch(() => {});
    return () => {
      window.removeEventListener('voice-background', background);
      unsubscribe?.();
      clearTimeout(timer);
    };
  }, []);
  return message ? (
    <div role="status" className="voice-toast" data-testid="voice-model-toast">{t('voice.' + message)}</div>
  ) : null;
}

function mb(bytes: number) {
  return Math.round(bytes / 100000) / 10;
}

export function VoiceModelPanel({ onClose, inSettings }: { onClose?: () => void; inSettings?: boolean }) {
  const { t } = useI18n();
  const model = useVoiceModel();
  const [confirm, setConfirm] = useState(false);
  const [issue, setIssue] = useState('');
  const [pending, setPending] = useState(false);
  const mounted = useRef(false);
  const state = model?.state;
  const wasRunning = useRef(false);
  useEffect(() => {
    if (wasRunning.current && state === 'ready') onClose?.();
    wasRunning.current = state === 'downloading';
  }, [state, onClose]);
  useEffect(() => {
    mounted.current = true;
    void refreshVoiceModel().catch(() => setIssue('downloadFailed'));
    return () => { mounted.current = false; };
  }, []);
  useEffect(() => { setConfirm(false); setIssue(''); }, [state]);

  async function run(action: 'download' | 'pauseDownload' | 'remove') {
    const api = window.__electron__?.voice;
    if (pending || !api) return;
    setIssue('');
    setPending(true);
    try {
      await api[action]();
      await refreshVoiceModel();
      if (mounted.current && action === 'remove') onClose?.();
    } catch (err) {
      if (mounted.current) {
        setIssue(String(err).includes('BUSY') ? 'busy' : 'downloadFailed');
        setConfirm(false);
      }
    } finally {
      if (mounted.current) setPending(false);
    }
  }

  const running = state === 'downloading';
  const paused = state === 'paused';
  const failed = state === 'failed';
  const installed = state === 'ready';
  const transfer = running || paused || failed;
  const title = confirm ? 'manage' : !model ? 'checking' : installed ? 'installed' :
    running ? 'downloading' : paused ? 'paused' : failed ? 'interrupted' : 'setup';
  const bytes = model?.bytes ?? 0;
  const total = model?.total ?? 0;
  const detail = confirm ? 'removeHint' : installed ? 'ready' : failed ?
    (model?.error ? 'error.' + model.error : 'downloadFailed') : state === 'missing' ? 'install' : '';
  const closeLabel = t(running ? 'voice.background' : 'voice.dismiss');
  return (
    <div className="voice-model" data-testid="voice-model" data-state={state} data-confirm={confirm}>
      <div className="voice-model-body">
        <div className="voice-model-title" role="status">
          {inSettings && !confirm ? (
            <h3>
              {t('voice.settings')}
              <span className="offline-state">
                {t(state === 'missing' ? 'offline.search.idle' : installed ? 'offline.voiceInstalled' : 'voice.' + title, { progress: model?.progress ?? 0 })}
              </span>
            </h3>
          ) : t('voice.' + title, { progress: model?.progress ?? 0 })}
        </div>
        {!confirm && transfer && (
          <>
            <progress aria-label={t('voice.settings')} value={model?.progress ?? 0} max={100} />
            <div className="voice-model-size">
              {mb(bytes)} / {mb(total)} MB · {t('voice.remaining', { size: mb(total - bytes) })}
            </div>
          </>
        )}
        {(issue || detail) && (
          <div className="voice-model-detail" role={issue || failed ? 'alert' : undefined}>
            {t('voice.' + (issue || detail))}
          </div>
        )}
      </div>
      <div className="voice-model-actions">
        {confirm ? (
          <>
            <button type="button" disabled={pending} data-testid="voice-keep"
              onClick={() => setConfirm(false)}>{t('voice.cancel')}</button>
            <button type="button" className="voice-danger" disabled={pending} data-testid="voice-confirm-remove"
              onClick={() => run('remove')}>{t('voice.confirmRemove')}</button>
          </>
        ) : (
          <>
            {(installed || paused || failed) && (
              <button type="button" disabled={pending} data-testid="voice-remove"
                onClick={() => setConfirm(true)}>{t('voice.remove')}</button>
            )}
            {running ? (
              <button type="button" disabled={pending} data-testid="voice-pause"
                onClick={() => run('pauseDownload')}>{t('voice.pause')}</button>
            ) : model && !installed ? (
              <button type="button" className="voice-primary" disabled={pending} data-testid="voice-download"
                onClick={() => run('download')}>
                {t(paused ? 'voice.resume' : failed ? 'voice.retry' : 'voice.download')}
              </button>
            ) : issue && !model ? (
              <button type="button" onClick={() => void refreshVoiceModel().catch(() => {})}>{t('voice.retry')}</button>
            ) : null}
            {onClose && (
              <button type="button" key={running ? 'background' : 'dismiss'} className={running ? 'voice-primary' : 'voice-close'}
                data-testid="voice-cancel" title={closeLabel + ' (Esc)'} aria-label={closeLabel}
                onClick={onClose}>
                {running ? closeLabel : <span aria-hidden="true">×</span>}
              </button>
            )}
          </>
        )}
      </div>
    </div>
  );
}
