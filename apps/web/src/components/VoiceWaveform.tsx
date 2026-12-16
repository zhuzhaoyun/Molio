import { useImperativeHandle, useState, type Ref } from 'react';

export type VoiceMeter = { push: (level: number) => void };

// One sample every 64 ms. Keep the high-frequency updates inside the meter
// so that typing, the file picker and the rest of the composer don't rerender.
export function VoiceWaveform({ ref, label }: { ref: Ref<VoiceMeter>; label: string }) {
  const [samples, setSamples] = useState<number[]>([]);
  useImperativeHandle(ref, () => ({
    push(level) {
      setSamples((prev) => [level, ...prev.slice(0, 255)]);
    },
  }), []);

  // Draw from the right edge at a fixed pitch. The SVG clips older samples
  // automatically when the same composer is shown in a narrow side panel.
  const path = samples.map((level, i) => {
    const height = Math.min(13, Math.round(23 * Math.sqrt(Math.max(0, level - 0.003))));
    return height ? `M${-2 - i * 4} ${16 - height}v${2 * height}` : '';
  }).join('');
  return (
    <div className="voice-wave" data-testid="voice-wave">
      <svg width="100%" height="32" aria-hidden="true">
        <path d={path} stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" />
      </svg>
      <meter aria-label={label} min={0} max={1} value={Math.min(1, (samples[0] ?? 0) * 5)} />
    </div>
  );
}
