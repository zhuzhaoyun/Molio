import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';

// Run the actual worker message loop with deterministic VAD and ASR substitutes.
// The native package and the 240 MB model aren't needed for these regressions.
function worker(detections, recognize) {
  const proc = Object.assign(new EventEmitter(), { argv: ['', '', 'fixture'] });
  const calls = [];
  let result;
  proc.send = ({ text }) => { result = text; };
  class Vad {
    reset() { this.queue = []; }
    acceptWaveform() {}
    flush() {
      this.queue = detections.shift().map(([a, b]) => ({
        start: a * 16000, samples: new Float32Array((b - a) * 16000),
      }));
    }
    isEmpty() { return !this.queue.length; }
    front(external = true) {
      if (external) throw new Error('External buffers are not allowed');
      return this.queue[0];
    }
    pop() { this.queue.shift(); }
  }
  class OfflineRecognizer {
    createStream() {
      return { acceptWaveform({ samples }) { this.samples = samples; } };
    }
    decode(stream) { calls.push(stream.samples); }
    getResult(stream) { return recognize(stream.samples, calls.length); }
  }
  runInNewContext(readFileSync(new URL('../../src/voice/worker.cjs', import.meta.url), 'utf8'), {
    process: proc,
    require: name => name === 'node:path' ? { join: () => '' } : { Vad, OfflineRecognizer },
  });
  return {
    calls,
    run(audio) {
      proc.emit('message', Buffer.from(audio.buffer));
      return result;
    },
  };
}

const speech = (text, start = 0.1) => ({
  text, lang: '<|zh|>', event: '<|Speech|>', timestamps: [start, start + 0.3, start + 0.6, start + 0.9],
});

test('multiple pauses preserve the initial samples, last samples and intentional repeats in order', () => {
  const audio = new Int16Array(16000 * 9);
  audio[0] = 1234;
  audio[audio.length - 1] = -5678;
  const w = worker([[[0.3, 2], [3, 5], [6, 8.9]], []], (_, n) =>
    speech(['开头。', '重复。', '重复。'][n - 1]));
  assert.equal(w.run(audio), '开头。重复。重复。');
  assert.equal(w.calls[0][0] * 32768, 1234);
  assert.equal(w.calls.at(-1).at(-1) * 32768, -5678);
  assert.equal(w.calls.reduce((n, chunk) => n + chunk.length, 0), audio.length);
  assert.equal(w.run(new Int16Array(32000)), '');
  assert.equal(w.calls.length, 3);
});

test('quiet speech before the first strong VAD onset is recovered exactly once', () => {
  const audio = new Int16Array(16000 * 6);
  for (let i = 0; i < 32000; i++) audio[i] = (i % 6400 < 3600 ? 300 : 100) * Math.sin(i / 12);
  const w = worker([[[3, 5.8]]], samples =>
    samples.length < 3 * 16000 ? speech('先开会。') : speech('接着整理反馈。', 3.1));
  assert.equal(w.run(audio), '先开会。接着整理反馈。');
  assert.equal(w.calls.length, 2);
  assert.ok(w.calls[0].length < 3 * 16000);
  assert.equal(w.calls[0].length + w.calls[1].length, audio.length);
});

test('silence, steady noise and continuous speech at the proposed cut never cause extra transcription', () => {
  const w = worker([[[3, 5]], [[3, 5]], [[3, 5]]], (_, n) =>
    n === 3 ? speech('前后都在。') : speech('正文。', 3));
  const audio = new Int16Array(96000);
  assert.equal(w.run(audio), '正文。');
  audio.fill(200);
  assert.equal(w.run(audio), '正文。');
  audio.fill(5000, 16000, 48000);
  assert.equal(w.run(audio), '前后都在。');
  assert.equal(w.calls.length, 3);
});

test('short pauses stay together and an empty segment falls back to the intact recording', () => {
  const w = worker([[[0, 2], [2.1, 4]], [[0, 2], [3, 4]]], samples =>
    speech(samples.length === 80000 ? '完整句子。' : ''));
  const audio = new Int16Array(80000);
  assert.equal(w.run(audio), '完整句子。');
  assert.equal(w.calls.length, 1);
  assert.equal(w.run(audio), '完整句子。');
  assert.equal(w.calls.at(-1).length, audio.length);
  assert.ok(w.calls.length > 2);
});

test('an uncertain opening never adds a made-up word or drops the rest of the audio', () => {
  const audio = new Int16Array(96000);
  audio.fill(800, 16000, 32000);
  const w = worker([[[3, 5]], [[3, 5]]], (samples, n) => {
    if (samples.length === audio.length) return speech('正文。');
    if (n === 1) return { ...speech('噪声'), timestamps: [0.1] };
    return { ...speech('test'), lang: n === 3 ? '<|en|>' : '<|zh|>' };
  });
  assert.equal(w.run(audio), '正文。');
  assert.equal(w.run(audio), '正文。');
  assert.equal(w.calls.length, 5);
});
