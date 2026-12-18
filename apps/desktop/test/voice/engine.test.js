import test from 'node:test';
import { fork } from 'node:child_process';
import { createRequire } from 'node:module';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { join } from 'node:path';
import { readFileSync } from 'node:fs';
import { createVoiceEngine } from '../../src/voice/engine.js';

function fixture(t, options = {}) {
  const children = [];
  const engine = createVoiceEngine({
    spawn() {
      const child = Object.assign(new EventEmitter(), {
        send() {},
        kill() {
          this.killed = true;
        },
      });
      children.push(child);
      return child;
    },
    ...options,
  });
  t.after(() => engine.close());
  return { engine, children };
}
const pcm = new ArrayBuffer(32000);

test('rejects bad input and concurrent work, reuses child, then evicts it', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { engine, children } = fixture(t, { idleMs: 5 });
  for (const invalid of [{}, new ArrayBuffer(0), new ArrayBuffer(11), new ArrayBuffer(960002)]) {
    await assert.rejects(engine.run(invalid), /INVALID/);
  }
  assert.equal(children.length, 0);
  const request = engine.run(pcm);
  await assert.rejects(engine.run(pcm), /BUSY/);
  children[0].emit('message', { text: '测试' });
  assert.deepEqual(await request, { text: '测试' });
  const retry = engine.run(pcm);
  t.mock.timers.tick(10);
  assert.ok(!children[0].killed);
  children[0].emit('message', { text: '' });
  await retry;
  t.mock.timers.tick(5);
  assert.equal(children.length, 1);
  assert.ok(children[0].killed);
});

test('timeout, delayed old exit, crash and cancellation never leak into the next request', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { engine, children } = fixture(t, { timeoutMs: 12 });
  const first = engine.run(pcm);
  t.mock.timers.tick(12);
  await assert.rejects(first, /TIMEOUT/);
  assert.ok(children[0].killed);
  const second = engine.run(pcm);
  children[0].emit('message', { text: 'late' });
  children[0].emit('exit');
  children[1].emit('exit');
  await assert.rejects(second, /UNAVAILABLE/);
  const third = engine.run(pcm);
  engine.close();
  await assert.rejects(third, /CANCELLED/);
  t.mock.timers.tick(90000);
  assert.equal(children.length, 3);
  assert.ok(children[2].killed);
});

const dir = process.env.MOLIO_TEST_VOICE_DIR;
test(
  'real Silero + SenseVoice: silence, Chinese then background noise',
  { skip: !dir, timeout: 30000 },
  async (t) => {
    const engine = createVoiceEngine({ dir, entry: process.env.MOLIO_TEST_VOICE_ENTRY });
    t.after(() => engine.close());
    const wav = readFileSync(join(dir, 'test_wavs', 'zh.wav'));
    const sample = wav.buffer.slice(wav.byteOffset + 44, wav.byteOffset + wav.length);
    const noise = new Int16Array(48000);
    for (let i = 0; i < noise.length; i++) noise[i] = ((i * 2731) % 1000) - 500;
    for (const audio of [noise.buffer, sample, noise.buffer, new ArrayBuffer(96000)]) {
      const { text } = await engine.run(audio);
      if (audio === sample) assert.match(text, /时间.*早上/);
      else assert.equal(text, '');
    }

    // Pauses and a quieter first utterance must not erase either copy.
    const utterance = new Int16Array(sample);
    const pair = new Int16Array(2 * utterance.length + 16000);
    pair.set(utterance.map(x => x * 0.1));
    pair.set(utterance, utterance.length + 16000);
    const { text } = await engine.run(pair.buffer);
    assert.match(text, /时间.*早上.*时间.*早上/s);
    assert.equal((await engine.run(noise.buffer)).text, '');
  },
);

test(
  'Electron worker can read VAD segments without external buffers',
  { skip: !dir || !['darwin', 'win32'].includes(process.platform), timeout: 30000 },
  async (t) => {
    const execPath = createRequire(import.meta.url)('electron');
    const engine = createVoiceEngine({
      dir, entry: process.env.MOLIO_TEST_VOICE_ENTRY,
      spawn: (path, args, options) => fork(path, args, { ...options, execPath }),
    });
    t.after(() => engine.close());
    const wav = readFileSync(join(dir, 'test_wavs', 'zh.wav'));
    const result = await engine.run(wav.buffer.slice(wav.byteOffset + 44, wav.byteOffset + wav.length));
    assert.match(result.text, /时间.*早上/);
  },
);
