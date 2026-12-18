import { useImperativeHandle, useRef, useState, type Ref } from 'react';

export type VoiceMeter = { push: (level: number) => void };

// Keep level changes local to this component. A new utterance draws on its
// first active frame; while speaking combine pairs to scroll at 32 ms/bar.
export function VoiceWaveform({ ref, label }: { ref: Ref<VoiceMeter>; label: string }) {
  const [samples, setSamples] = useState<number[]>([]);
  const quiet = useRef(12);
  const pending = useRef<number | null>(null);
  useImperativeHandle(ref, () => ({
    push(level) {
      const onset = level > 0 && quiet.current > 0;
      quiet.current = level ? 0 : quiet.current + 1;
      if (quiet.current >= 12) {
        if (quiet.current === 12) setSamples([]);
        pending.current = null;
        return;
      }
      if (!onset && pending.current === null) {
        pending.current = level;
        return;
      }
      const peak = Math.max(pending.current ?? 0, level);
      pending.current = null;
      setSamples((prev) => [peak, ...prev.slice(0, 255)]);
    },
  }), []);

  const path = samples.map((level, i) => {
    const height = Math.min(13, Math.round(32 * Math.sqrt(level)));
    return height ? `M${-2 - i * 4} ${16 - height}v${2 * height}` : '';
  }).join('');
  return (
    <div className="voice-wave" data-testid="voice-wave">
      <svg width="100%" height="32" aria-hidden="true">
        <path d={path} stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" />
      </svg>
      <meter aria-label={label} min={0} max={1} value={Math.min(1, (samples[0] ?? 0) * 8)} />
    </div>
  );
}
