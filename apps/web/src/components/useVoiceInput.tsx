import { useCallback, useEffect, useLayoutEffect, useRef, useState, type RefObject } from 'react';
import { useI18n } from '../i18n';
import { useActiveVaultId } from '../stores/vaultStore';
import { captureVoice } from './captureVoice';
import { VoiceWaveform, type VoiceMeter } from './VoiceWaveform';
import '../styles/voice.css';

type Phase =
  | 'idle'
  | 'checking'
  | 'install'
  | 'downloading'
  | 'ready'
  | 'manage'
  | 'permission'
  | 'recording'
  | 'processing'
  | 'review'
  | 'error';

export function useVoiceInput(
  input: RefObject<HTMLTextAreaElement | null>,
  setText: (value: string) => void,
  key: string | undefined,
  conversationId: string | null | undefined,
  enabled: boolean,
) {
  const api = window.__electron__?.voice;
  const vault = useActiveVaultId();
  const { t } = useI18n();
  const [phase, setPhase] = useState<Phase>('idle');
  const [note, setNote] = useState('');
  const [progress, setProgress] = useState(0);
  const [seconds, setSeconds] = useState(0);
  const meter = useRef<VoiceMeter>(null);
  const composing = useRef(false);
  const operation = useRef<AbortController | null>(null);
  const stop = useRef<(() => void) | null>(null);
  const busy = ['checking', 'permission', 'recording', 'processing'].includes(phase);

  const cancel = useCallback(() => {
    operation.current?.abort();
    operation.current = null;
    stop.current = null;
    setPhase('idle');
    setNote('');
  }, []);

  useLayoutEffect(() => cancel, [cancel, key, conversationId, vault, enabled]);
  useEffect(() => {
    if (phase === 'idle') return;
    const hidden = () => {
      if (document.hidden) cancel();
    };
    const escape = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !e.isComposing) {
        e.preventDefault();
        e.stopPropagation();
        if (phase === 'downloading') void api?.cancelDownload().catch(() => {});
        cancel();
      }
    };
    document.addEventListener('visibilitychange', hidden);
    document.addEventListener('keydown', escape, true);
    return () => {
      document.removeEventListener('visibilitychange', hidden);
      document.removeEventListener('keydown', escape, true);
    };
  }, [phase, cancel, api]);

  useEffect(() => {
    if (!api || phase !== 'downloading') return;
    let disposed = false;
    let timer: ReturnType<typeof setTimeout>;
    const poll = async () => {
      const status = await api.status().catch(() => null);
      if (disposed) return;
      if (status?.state === 'downloading') {
        setProgress(status.progress);
        timer = setTimeout(poll, 500);
      } else if (status?.state === 'ready') setPhase('ready');
      else {
        setNote(t('voice.downloadFailed'));
        setPhase('error');
      }
    };
    void poll();
    return () => {
      disposed = true;
      clearTimeout(timer);
    };
  }, [api, phase, t]);

  function insert(text: string) {
    const el = input.current;
    if (!el || composing.current) return;
    const pos = el.selectionStart + text.length;
    setText(el.value.slice(0, el.selectionStart) + text + el.value.slice(el.selectionEnd));
    cancel();
    requestAnimationFrame(() => {
      if (el === input.current && el.isConnected) {
        el.focus();
        el.setSelectionRange(pos, pos);
      }
    });
  }

  async function start(manage = false) {
    const el = input.current;
    if (!enabled || !api || !el || busy || composing.current) return;
    cancel();
    const op = new AbortController();
    operation.current = op;
    const { signal } = op;
    const { value, selectionStart, selectionEnd } = el;
    const id = crypto.randomUUID();
    let tick: ReturnType<typeof setInterval> | undefined;
    let claimed = false;
    const release = () => {
      clearInterval(tick);
      if (claimed) void api.release(id).catch(() => {});
      claimed = false;
    };
    setPhase('checking');
    try {
      const status = await api.status();
      if (signal.aborted) return;
      if (status.state === 'downloading') return setPhase('downloading');
      if (status.state !== 'ready') return setPhase('install');
      if (manage) return setPhase('manage');
      const lock = await api.acquire(id);
      claimed = lock === 'ready';
      if (signal.aborted) return;
      if (lock === 'missing') return setPhase('install');
      if (!claimed) throw new Error('busy');
      signal.addEventListener('abort', release, { once: true });
      setPhase('permission');
      const audio = await captureVoice(
        signal,
        (finish) => {
          const started = performance.now();
          setPhase('recording');
          setSeconds(0);
          tick = setInterval(
            () => setSeconds(Math.min(30, Math.floor((performance.now() - started) / 1000))),
            250,
          );
          stop.current = () => {
            stop.current = null;
            finish();
            setPhase('processing');
          };
        },
        (value) => {
          if (!signal.aborted) meter.current?.push(value);
        },
      );
      clearInterval(tick);
      if (signal.aborted) return;
      setPhase('processing');
      if (!audio.byteLength) throw new Error('silent');
      const { text } = await api.transcribe(id, audio);
      if (signal.aborted) return;
      if (!text) throw new Error('silent');
      if (
        el.value !== value ||
        el.selectionStart !== selectionStart ||
        el.selectionEnd !== selectionEnd ||
        composing.current
      ) {
        setNote(text);
        setPhase('review');
      } else insert(text);
    } catch (error) {
      if (signal.aborted) return;
      const reason = error instanceof Error ? error.message : '';
      const denied = error instanceof DOMException && error.name === 'NotAllowedError';
      setNote(
        t(
          denied
            ? 'voice.denied'
            : reason === 'silent'
              ? 'voice.silent'
              : reason === 'busy'
                ? 'voice.busy'
                : 'voice.failed',
        ),
      );
      setPhase('error');
    } finally {
      release();
      signal.removeEventListener('abort', release);
    }
  }

  async function model(action: 'download' | 'cancelDownload' | 'remove') {
    if (!api) return;
    cancel();
    const op = new AbortController();
    operation.current = op;
    try {
      await api[action]();
      if (!op.signal.aborted && action === 'download') {
        setProgress(0);
        setPhase('downloading');
      }
    } catch {
      if (!op.signal.aborted) {
        setNote(t('voice.downloadFailed'));
        setPhase('error');
      }
    }
  }

  const recording = phase === 'recording';
  const soon = seconds >= 25;
  const closeLabel = t(phase === 'ready' || phase === 'error' ? 'voice.dismiss' : 'voice.cancel');
  const close = (
    <button
      type="button"
      className="voice-close"
      data-testid="voice-cancel"
      title={closeLabel + ' (Esc)'}
      aria-label={closeLabel}
      onClick={() => (phase === 'downloading' ? model('cancelDownload') : cancel())}
    >
      <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor"
        strokeWidth="1.9" strokeLinecap="round" aria-hidden="true">
        <path d="M6 6l12 12M18 6 6 18" />
      </svg>
    </button>
  );
  const panel = phase !== 'idle' && (
    <div className="voice-panel" data-phase={phase} data-testid="voice-panel">
      {recording ? (
        <div className="voice-recorder" data-ending={soon}>
          <span className="voice-indicator" role="status">
            <span className="voice-state">{t(soon ? 'voice.soon' : 'voice.recording')}</span>
          </span>
          <span className="voice-time" role="timer" data-testid="voice-time">
            00:{String(seconds).padStart(2, '0')}
            <span className="voice-limit"> / 00:30</span>
          </span>
          <VoiceWaveform ref={meter} label={t('voice.level')} />
          {close}
          <button type="button" className="voice-finish" data-testid="voice-finish"
            aria-label={t('voice.finish')} title={t('voice.finish')} onClick={() => stop.current?.()}>
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor"
              strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <path d="m4 12 5 5L20 6" />
            </svg>
            <span>{t('voice.finish')}</span>
          </button>
        </div>
      ) : (
        <div className="voice-notice">
          {busy && <span className="voice-spinner" aria-hidden="true" />}
          <span role="status" className="voice-message">
            {phase === 'review' || phase === 'error' ? note : t('voice.' + phase, { progress })}
            {phase === 'downloading' && <progress value={progress} max={100} />}
          </span>
          {phase === 'install' && (
            <button type="button" data-testid="voice-download" onClick={() => model('download')}>
              {t('voice.download')}
            </button>
          )}
          {phase === 'manage' && (
            <button type="button" onClick={() => model('remove')}>
              {t('voice.remove')}
            </button>
          )}
          {phase === 'review' && (
            <button type="button" data-testid="voice-insert" onClick={() => insert(note)}>
              {t('voice.insert')}
            </button>
          )}
          {close}
        </div>
      )}
    </div>
  );
  const label = t(recording ? 'voice.finish' : 'voice.start');
  const button = api && (
    <button
      type="button"
      className="composer-upload-btn voice-trigger"
      data-testid="composer-voice"
      title={label}
      aria-label={label}
      aria-pressed={recording}
      disabled={!enabled || (busy && !recording) || phase === 'downloading' || phase === 'review'}
      onClick={() => (recording ? stop.current?.() : start())}
      onContextMenu={(e) => {
        e.preventDefault();
        void start(true);
      }}
    >
      <svg
        width="20"
        height="20"
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.8"
        strokeLinecap="round"
        aria-hidden="true"
      >
        <rect x="8.5" y="2" width="7" height="13" rx="3.5" />
        <path d="M5 10v2a7 7 0 0 0 14 0v-2M12 19v3M9 22h6" />
      </svg>
    </button>
  );
  return { button, panel, busy, composing, cancel };
}
