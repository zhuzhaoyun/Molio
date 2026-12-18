import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';

function recorder() {
  const levels: number[] = [];
  let pcm: Int16Array | undefined;
  let processor: any;
  runInNewContext(readFileSync(new URL('../public/voice-capture.js', import.meta.url), 'utf8'), {
    sampleRate: 16000,
    AudioWorkletProcessor: class {
      port = { postMessage(data: number | ArrayBuffer) {
        if (typeof data === 'number') levels.push(data);
        else {
          assert.equal(pcm, undefined);
          pcm = new Int16Array(data);
        }
      } };
    },
    registerProcessor(_: string, Capture: any) { processor = new Capture(); },
  });
  let n = 0;
  function feed(ms: number, sample: (i: number) => number) {
    const before = levels.length;
    const samples = new Int16Array(ms * 16);
    for (let i = 0; i < ms * 16; i += 128) {
      const frame = Float32Array.from({ length: 128 }, () => sample(n++));
      frame.forEach((s, j) => { samples[i + j] = Math.round(s * 32767); });
      processor.process([[frame]]);
    }
    return { samples, levels: levels.slice(before) };
  }
  return { feed, finish() { processor.finish(); return pcm; } };
}

const tone = (amplitude: number, hz = 260) => (i: number) =>
  amplitude * Math.sin(i * 2 * Math.PI * hz / 16000);

test('meter responds to soft speech-like tones within 32 ms and releases after silence', () => {
  const mic = recorder();
  mic.feed(480, () => 0);
  assert.ok(mic.feed(32, tone(0.014)).levels.some(v => v > 0));
  mic.feed(240, tone(0.08));
  assert.equal(mic.feed(96, () => 0).levels.at(-1), 0);
});

test('meter suppresses single spikes, rumble and broadband noise without modifying PCM', () => {
  const mic = recorder();
  let seed = 17;
  const noise = () => ((seed = seed * 16807 % 2147483647) / 2147483647 - 0.5) * 0.028;
  const click = mic.feed(160, i => i === 90 ? 0.9 : 0);
  const hum = mic.feed(320, tone(0.018, 50));
  const hiss = mic.feed(800, noise);
  const speech = mic.feed(160, i => tone(0.045)(i) + noise());
  assert.ok(click.levels.every(v => v === 0));
  assert.ok(hum.levels.every(v => v === 0));
  assert.ok(hiss.levels.every(v => v === 0));
  assert.ok(speech.levels.some(v => v > 0));
  assert.deepEqual(Array.from(mic.finish()!), [click, hum, hiss, speech].flatMap(x => Array.from(x.samples)));
});

test('steady indoor-like colored noise stays quiet, with immediate feedback on a voiced onset', () => {
  const mic = recorder();
  let seed = 93;
  let last = 0;
  const room = () => {
    seed = seed * 16807 % 2147483647;
    last = last * 0.86 + (seed / 2147483647 - 0.5) * 0.016;
    return last;
  };
  const steady = mic.feed(3200, room).levels;
  assert.ok(steady.filter(v => v > 0).length <= steady.length * 0.02);
  const voice = tone(0.038, 240);
  assert.ok(mic.feed(32, i => room() + voice(i)).levels.some(v => v > 0));
  assert.equal(mic.feed(128, room).levels.at(-1), 0);
});

test('sample cap still emits the final 30-second PCM buffer only once', () => {
  const mic = recorder();
  mic.feed(30000, () => 0);
  assert.equal(mic.finish()?.byteLength, 960000);
});
