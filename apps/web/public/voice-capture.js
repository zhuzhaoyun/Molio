// AudioContext converts to 16 kHz. The meter filters a copy of each sample;
// transcription always receives the original, uninterrupted PCM16 stream.
class VoiceCapture extends AudioWorkletProcessor {
  constructor() {
    super();
    this.pcm = new Int16Array(30 * sampleRate);
    this.length = 0;
    this.low = this.low2 = 0;
    this.power = this.peak = this.crossings = this.prev = 0;
    this.floor = 0.002;
    this.envelope = this.attack = 0;
    this.port.onmessage = () => this.finish();
  }

  finish() {
    if (!this.pcm) return;
    const audio = this.pcm.slice(0, this.length).buffer;
    this.pcm = null;
    this.port.postMessage(audio, [audio]);
  }

  updateMeter() {
    // 256 samples = 16 ms. Two consecutive windows to open, short release.
    // Estimate the room floor from quiet windows; don't learn a loud voice.
    const rms = Math.sqrt(this.power / 256);
    // Frequent sign changes at low energy are common in steady room noise.
    // Cap floor learning so soft speech can re-open the display quickly.
    const hiss = this.crossings > 90 || (this.crossings > 36 && rms < 0.016);
    const threshold = Math.max(0.004, this.floor * (this.envelope ? 1.35 : 1.85));
    if (rms < threshold || hiss) {
      const rate = rms < this.floor ? 0.16 : hiss ? 0.12 : 0.05;
      this.floor += rate * (Math.min(0.006, rms) - this.floor);
    }
    const active = rms > threshold && !hiss && this.peak < rms * 9;
    this.attack = active ? this.attack + 1 : 0;
    const target = active && (this.attack >= 2 || this.envelope) ? rms - this.floor : 0;
    this.envelope = Math.max(target, this.envelope * 0.36);
    if (this.envelope < 0.002) this.envelope = 0;
    this.port.postMessage(this.envelope);
    this.power = this.peak = this.crossings = 0;
  }

  process(inputs) {
    if (!this.pcm) return false;
    const frame = inputs[0]?.[0];
    if (!frame) return true;
    for (const value of frame) {
      // Two high-pass stages suppress DC and low-frequency fan rumble.
      this.low += 0.05 * (value - this.low);
      const high = value - this.low;
      this.low2 += 0.05 * (high - this.low2);
      const v = high - this.low2;
      this.power += v * v;
      this.peak = Math.max(this.peak, Math.abs(v));
      if (this.prev * v < 0) this.crossings++;
      this.prev = v;
      this.pcm[this.length++] = Math.round(Math.max(-1, Math.min(1, value)) * 32767);
      if (this.length % 256 === 0) this.updateMeter();
      if (this.length === this.pcm.length) {
        this.finish();
        return false;
      }
    }
    return true;
  }
}
registerProcessor('molio-voice', VoiceCapture);
