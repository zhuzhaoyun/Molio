import { useCallback, useEffect, useLayoutEffect, useRef, useState, type RefObject } from 'react';
import { useI18n } from '../i18n';
import { useActiveVaultId } from '../stores/vaultStore';
import { captureVoice } from './captureVoice';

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
  const [level, setLevel] = useState(0);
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
          setLevel(0);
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
          if (!signal.aborted) setLevel(value);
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

  const panel = phase !== 'idle' && (
    <div className="voice-panel" data-testid="voice-panel">
      <span role="status" className={phase === 'recording' ? 'voice-recording' : undefined}>
        {phase === 'review' || phase === 'error' ? (
          note
        ) : phase === 'recording' ? (
          <>
            {t('voice.recording')} {seconds} / 30 s
            <meter min={0} max={1} value={Math.min(1, level * 5)} aria-label={t('voice.level')} />
            {seconds >= 25 && t('voice.soon')}
          </>
        ) : (
          t('voice.' + phase, { progress })
        )}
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
      {phase === 'recording' && (
        <button type="button" data-testid="voice-finish" onClick={() => stop.current?.()}>
          {t('voice.finish')}
        </button>
      )}
      {phase === 'review' && (
        <button type="button" data-testid="voice-insert" onClick={() => insert(note)}>
          {t('voice.insert')}
        </button>
      )}
      <button
        type="button"
        data-testid="voice-cancel"
        onClick={() => (phase === 'downloading' ? model('cancelDownload') : cancel())}
      >
        {t(phase === 'ready' || phase === 'error' ? 'voice.dismiss' : 'voice.cancel')}
      </button>
    </div>
  );
  const recording = phase === 'recording';
  const label = t(recording ? 'voice.finish' : 'voice.start');
  const button = api && (
    <button
      type="button"
      className="composer-upload-btn"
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
        {recording ? (
          <rect x="4" y="4" width="16" height="16" rx="3" fill="currentColor" />
        ) : (
          <>
            <rect x="9" y="2" width="6" height="13" rx="3" />
            <path d="M5 10v2a7 7 0 0 0 14 0v-2M12 19v3M9 22h6" />
          </>
        )}
      </svg>
    </button>
  );
  return { button, panel, busy, composing, cancel };
}
