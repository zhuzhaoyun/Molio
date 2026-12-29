import { useCallback, useEffect, useLayoutEffect, useRef, useState, type RefObject } from 'react';
import { useI18n } from '../i18n';
import { useActiveVaultId } from '../stores/vaultStore';
import { voiceSuggestions } from './voiceSuggestions';
import { captureVoice } from './captureVoice';
import { VoiceWaveform, type VoiceMeter } from './VoiceWaveform';
import { refreshVoiceModel, useVoiceModel, VoiceModelPanel } from './VoiceModelPanel';

type Phase =
  | 'idle'
  | 'checking'
  | 'model'
  | 'permission'
  | 'recording'
  | 'processing'
  | 'suggest'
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
  const [dictation, setDictation] = useState<{ prefix: string; text: string; suffix: string } | null>(null);
  const [note, setNote] = useState('');
  const model = useVoiceModel();
  const [hidden, setHidden] = useState(false);
  const transferring = model && ['downloading', 'paused', 'failed'].includes(model.state);
  const showModel = enabled && (phase === 'model' || (phase === 'idle' && transferring && !hidden));
  const [seconds, setSeconds] = useState(0);
  const meter = useRef<VoiceMeter>(null);
  const composing = useRef(false);
  const pendingCaret = useRef<{ draft: string; pos: number } | null>(null);
  const operation = useRef<AbortController | null>(null);
  const stop = useRef<(() => void) | null>(null);
  const busy = ['checking', 'permission', 'recording', 'processing'].includes(phase);

  const cancel = useCallback(() => {
    pendingCaret.current = null;
    operation.current?.abort();
    operation.current = null;
    stop.current = null;
    setPhase('idle');
    setNote('');
    setDictation(null);
  }, []);

  useLayoutEffect(() => {
    setHidden(false);
    return cancel;
  }, [cancel, key, conversationId, vault, enabled]);

  // Restore the caret in the commit that writes the draft. Waiting for a frame
  // could collapse a selection the user has already made in the new text.
  useLayoutEffect(() => {
    const caret = pendingCaret.current;
    if (!caret) return;
    pendingCaret.current = null;
    const el = input.current;
    if (el && el.value === caret.draft) {
      el.focus();
      el.setSelectionRange(caret.pos, caret.pos);
    }
  });

  // Any edit invalidates the recorded offsets, including programmatic changes.
  useLayoutEffect(() => {
    if (dictation && input.current?.value !== dictation.prefix + dictation.text + dictation.suffix) cancel();
  });

  const hideModel = useCallback(() => {
    if (model?.state === 'downloading') window.dispatchEvent(new Event('voice-background'));
    setHidden(true);
    cancel();
  }, [cancel, model?.state]);
  useEffect(() => {
    if (phase === 'idle' && !showModel) return;
    const hidden = () => {
      if (document.hidden) cancel();
    };
    const escape = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !e.isComposing) {
        e.preventDefault();
        e.stopPropagation();
        if (showModel) hideModel();
        else cancel();
      }
    };
    document.addEventListener('visibilitychange', hidden);
    document.addEventListener('keydown', escape, true);
    return () => {
      document.removeEventListener('visibilitychange', hidden);
      document.removeEventListener('keydown', escape, true);
    };
  }, [phase, cancel, showModel, hideModel]);

  function insert(text: string) {
    const el = input.current;
    if (!el || composing.current) return;
    writeDictation(el.value.slice(0, el.selectionStart), text, el.value.slice(el.selectionEnd));
  }

  function writeDictation(prefix: string, text: string, suffix: string) {
    const pos = prefix.length + text.length;
    const draft = prefix + text + suffix;
    cancel();
    pendingCaret.current = { draft, pos };
    setText(draft);
    if (voiceSuggestions(text).length) {
      setDictation({ prefix, text, suffix });
      setPhase('suggest');
    }
  }

  function accept(index: number, from: string, to: string) {
    const el = input.current;
    if (!el || !dictation || composing.current) return;
    const { prefix, text, suffix } = dictation;
    if (el.value !== prefix + text + suffix) return cancel();
    const corrected = text.slice(0, index) + to + text.slice(index + from.length);
    writeDictation(prefix, corrected, suffix);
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
      const status = await refreshVoiceModel();
      if (signal.aborted) return;
      if (manage || transferring || status?.state !== 'ready') return setPhase('model');
      const lock = await api.acquire(id);
      claimed = lock === 'ready';
      if (signal.aborted) return;
      if (lock === 'missing') return setPhase('model');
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

  const recording = phase === 'recording';
  const soon = seconds >= 25;
  const closeLabel = t(phase === 'error' || phase === 'suggest' ? 'voice.dismiss' : 'voice.cancel');
  const close = (
    <button
      type="button"
      className="voice-close"
      data-testid="voice-cancel"
      title={closeLabel + ' (Esc)'}
      aria-label={closeLabel}
      onClick={cancel}
    >
      <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor"
        strokeWidth="1.9" strokeLinecap="round" aria-hidden="true">
        <path d="M6 6l12 12M18 6 6 18" />
      </svg>
    </button>
  );
  const panel = showModel ? (
    <div className="voice-panel" data-testid="voice-panel" data-phase="model">
      <VoiceModelPanel onClose={hideModel} />
    </div>
  ) : phase !== 'idle' && (
    <div className="voice-panel" data-phase={phase} data-testid="voice-panel">
      {phase === 'suggest' && dictation ? (
        <div className="voice-suggestions">
          <div className="voice-options" role="group" aria-label={t('voice.suggest')}>
            <span>{t('voice.suggest')}</span>
            {voiceSuggestions(dictation.text).map(({ index, from, to }) => (
              <button key={index} type="button" data-testid="voice-suggestion"
                onClick={() => accept(index, from, to)}>
                <span>{from}</span> → <strong>{to}</strong>
              </button>
            ))}
          </div>
          {close}
        </div>
      ) : recording ? (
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
            {phase === 'review' || phase === 'error' ? note : t('voice.' + phase)}
          </span>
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
  const label = t(recording ? 'voice.finish' : transferring ? 'voice.settings' : 'voice.start');
  const button = api && (
    <button
      type="button"
      className="composer-upload-btn voice-trigger"
      data-testid="composer-voice"
      title={label}
      aria-label={label}
      aria-pressed={recording}
      disabled={!enabled || (busy && !recording) || phase === 'review'}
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
      {transferring && !showModel && (
        <span className="voice-badge" data-testid="voice-badge">
          {model.state === 'downloading' ? model.progress + '%' : model.state === 'paused' ? 'Ⅱ' : '!'}
        </span>
      )}
    </button>
  );
  return { button, panel, busy, composing, cancel };
}
