// AudioContext performs the device-rate conversion. Limit at the source even
// when the renderer is too busy to service the wall-clock timer.
class VoiceCapture extends AudioWorkletProcessor {
  constructor() {
    super();
    this.pcm = new Int16Array(30 * sampleRate);
    this.length = 0;
    this.peak = 0;
    this.port.onmessage = () => this.finish();
  }

  finish() {
    if (!this.pcm) return;
    const audio = this.pcm.slice(0, this.length).buffer;
    this.pcm = null;
    this.port.postMessage(audio, [audio]);
  }

  process(inputs) {
    if (!this.pcm) return false;
    const frame = inputs[0]?.[0];
    if (!frame) return true;
    for (const value of frame) {
      this.peak = Math.max(this.peak, Math.abs(value));
      this.pcm[this.length++] = Math.round(Math.max(-1, Math.min(1, value)) * 32767);
      if (this.length === this.pcm.length) {
        this.finish();
        return false;
      }
    }
    if (this.length % 1024 < frame.length) {
      this.port.postMessage(this.peak);
      this.peak = 0;
    }
    return true;
  }
}
registerProcessor('molio-voice', VoiceCapture);
