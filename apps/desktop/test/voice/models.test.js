import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, rm, writeFile, readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createVoiceModels } from '../../src/voice/models.js';

const files = [
  {
    name: 'model',
    size: 5,
    urls: ['first', 'second'],
    sha: createHash('sha256').update('hello').digest('hex'),
  },
];
async function setup(t, request) {
  const dir = await mkdtemp(join(tmpdir(), 'voice-test-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return { dir, models: createVoiceModels(dir, files, request) };
}
async function wait(models, expected) {
  await assert.doesNotReject(async () => {
    for (let i = 0; i < 300; i++) {
      const { state } = await models.status();
      if (state === expected) return;
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    assert.fail(JSON.stringify(await models.status()));
  });
}
test('partial download resumes from mirror, verifies and only removes owned files', async (t) => {
  const urls = [];
  const { dir, models } = await setup(t, async (url, { headers }) => {
    urls.push(url);
    if (url === 'first') return new Response('he');
    assert.equal(headers.Range, 'bytes=2-');
    return new Response('llo', { status: 206, headers: { 'Content-Range': 'bytes 2-4/5' } });
  });
  await writeFile(join(dir, 'other'), 'keep');
  await Promise.all([models.download(), models.download()]);
  await wait(models, 'ready');
  assert.deepEqual(urls, ['first', 'second']);
  assert.equal(await readFile(join(dir, 'model'), 'utf8'), 'hello');
  await models.remove();
  assert.deepEqual(await readdir(dir), ['other']);
  assert.equal((await models.status()).state, 'missing');
});

test('same-size corruption is rejected, server ignoring range replaces partial', async (t) => {
  let valid = false;
  const { dir, models } = await setup(t, async () => new Response(valid ? 'hello' : 'wrong'));
  await writeFile(join(dir, 'model'), 'wrong');
  assert.equal((await models.status()).state, 'missing');
  await models.download();
  await wait(models, 'failed');
  valid = true;
  await writeFile(join(dir, 'model.part'), 'he');
  await models.download();
  await wait(models, 'ready');
  assert.equal(await readFile(join(dir, 'model'), 'utf8'), 'hello');
});

test('pause aborts the active mirror without retrying', async (t) => {
  let calls = 0;
  const started = Promise.withResolvers();
  const { models } = await setup(t, async (_url, { signal }) => {
    calls++;
    started.resolve();
    return new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason)));
  });
  await models.download();
  await started.promise;
  await models.pause();
  assert.equal(calls, 1);
  assert.equal((await models.status()).state, 'paused');
});

test('external deletion after verification invalidates ready state and allows repair', async (t) => {
  const { dir, models } = await setup(t, async () => new Response('hello'));
  await models.download();
  await wait(models, 'ready');
  await rm(join(dir, 'model'));
  assert.equal((await models.status()).state, 'missing');
  await models.download();
  await wait(models, 'ready');
});

test('pause preserves bytes and survives restart, resume skips bytes and clears the intent', async t => {
  const ready = Promise.withResolvers();
  const { models, dir } = await setup(t, async (_url, { signal }) => new Response(new ReadableStream({
    start(stream) {
      stream.enqueue(Buffer.from('he'));
      signal.addEventListener('abort', () => stream.error(signal.reason));
      ready.resolve();
    },
  })));
  await models.download();
  await ready.promise;
  for (let i = 0; i < 100 && (await readFile(join(dir, 'model.part')).catch(() => [] )).length < 2; i++)
    await new Promise(r => setTimeout(r, 5));
  await models.pause();
  let calls = 0;
  const restarted = createVoiceModels(dir, files, async (_url, { headers }) => {
    calls++;
    assert.equal(headers.Range, 'bytes=2-');
    return new Response('llo', {status: 206, headers: {'Content-Range': 'bytes 2-4/5'}});
  });
  const status = await restarted.status();
  assert.equal(status.state, 'paused');
  assert.equal(status.bytes, 2);
  assert.equal(status.progress, 40);
  assert.equal(calls, 0);
  await restarted.download();
  await wait(restarted, 'ready');
  assert.equal(calls, 1);
  assert.deepEqual(await readdir(dir), ['model']);
});

test('only previously active transfers restart automatically, even if quit before first byte', async t => {
  const started = Promise.withResolvers();
  const { dir, models } = await setup(t, async (_url, { signal }) => {
    started.resolve();
    return new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason)));
  });
  await models.download();
  await started.promise;
  await models.shutdown();
  let calls = 0;
  const restored = createVoiceModels(dir, files, async () => { calls++; return new Response('hello'); });
  await wait(restored, 'ready');
  assert.equal(calls, 1);
});

test('legacy partial files require confirmation, and a complete partial is verified locally', async t => {
  let calls = 0;
  const { dir, models } = await setup(t, async () => { calls++; throw Error('offline'); });
  await writeFile(join(dir, 'model.part'), 'hello');
  assert.equal((await models.status()).state, 'paused');
  await models.download();
  await wait(models, 'ready');
  assert.equal(calls, 0);
});

test('network failure retains actual byte count, retry and delete are deliberate', async t => {
  let count = 0;
  const { dir, models } = await setup(t, async () => {
    if (!count++) return new Response('he');
    throw new TypeError('fetch failed');
  });
  await models.download();
  await wait(models, 'failed');
  const restarted = createVoiceModels(dir, files, async () => { throw Error('unexpected retry'); });
  const status = await restarted.status();
  assert.equal(status.state, 'failed');
  assert.equal(status.error, 'network');
  assert.equal(status.bytes, 2);
  await restarted.remove();
  assert.deepEqual(await readdir(dir), []);
  assert.equal((await restarted.status()).state, 'missing');
});

test('pause closes the response body even if no more bytes arrive', async t => {
  const started = Promise.withResolvers();
  const cancelled = t.mock.fn();
  const { models, dir } = await setup(t, async () => new Response(new ReadableStream({
    start(stream) {
      stream.enqueue(Buffer.from('he'));
      started.resolve();
    },
    cancel: cancelled,
  })));
  await models.download();
  await started.promise;
  for (let i = 0; i < 100 && (await readFile(join(dir, 'model.part')).catch(() => [])).length < 2; i++)
    await new Promise(resolve => setTimeout(resolve, 5));
  await models.pause();
  assert.equal(cancelled.mock.callCount(), 1);
  assert.equal((await models.status()).bytes, 2);
});

test('a stalled mirror times out, retries once and exposes a useful failure', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const first = Promise.withResolvers(), second = Promise.withResolvers(), failed = Promise.withResolvers();
  const { models } = await setup(t, async (url, { signal }) => {
    (url === 'first' ? first : second).resolve();
    return new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason)));
  });
  const unsubscribe = models.subscribe(s => { if (s.state === 'failed') failed.resolve(s); });
  await models.download();
  await first.promise;
  t.mock.timers.tick(30001);
  await second.promise;
  t.mock.timers.tick(30001);
  assert.equal((await failed.promise).error, 'timeout');
  unsubscribe();
  assert.equal((await models.status()).state, 'failed');
});

test('disk errors are not retried on another mirror and bad data never becomes ready', async t => {
  let calls = 0;
  const { models } = await setup(t, async () => {
    if (!calls++) throw Object.assign(new Error('full'), { code: 'ENOSPC' });
    return new Response('wrong');
  });
  await models.download();
  await wait(models, 'failed');
  assert.equal((await models.status()).error, 'space');
  assert.equal(calls, 1);
  await models.download();
  await wait(models, 'failed');
  assert.equal((await models.status()).error, 'integrity');
  assert.equal((await models.status()).bytes, 0);
});

test('a malformed partial response cannot corrupt a resumable partial', async t => {
  const { dir, models } = await setup(t, async () => new Response('llo', {
    status: 206, headers: { 'Content-Range': 'bytes 0-2/5' },
  }));
  await writeFile(join(dir, 'model.part'), 'he');
  await models.download();
  await wait(models, 'failed');
  assert.equal(await readFile(join(dir, 'model.part'), 'utf8'), 'he');
  assert.equal((await models.status()).bytes, 2);
});

test('offline install gets both small files from the package and resumes only the large model', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'voice-offline-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const calls = [];
  const models = createVoiceModels(dir, undefined, async (url, { headers }) => {
    calls.push([new URL(url).pathname.split('/').pop(), headers.Range]);
    throw new TypeError('offline');
  });
  await writeFile(join(dir, 'model.int8.onnx.part'), 'abc');
  await models.download();
  await wait(models, 'failed');
  assert.deepEqual(calls, Array(3).fill(['model.int8.onnx', 'bytes=3-']));
  assert.equal((await models.status()).bytes, 315894 + 2327524 + 3);
  assert.equal((await models.status()).error, 'network');
  await models.remove();
  assert.deepEqual(await readdir(dir), []);
});

test('corrupt bundled data never replaces a valid partial or bypasses verification', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'voice-fallback-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const bundled = join(dir, 'bad');
  await writeFile(bundled, 'wrong');
  await writeFile(join(dir, 'model.part'), 'he');
  const calls = [];
  const models = createVoiceModels(dir, [{ ...files[0], bundled }], async (url, { headers }) => {
    calls.push([url, headers.Range]);
    return new Response('llo', { status: 206, headers: { 'Content-Range': 'bytes 2-4/5' } });
  });
  await models.download();
  await wait(models, 'ready');
  assert.deepEqual(calls, [['first', 'bytes=2-']]);
  assert.equal(await readFile(join(dir, 'model'), 'utf8'), 'hello');
});

test('low disk prevents a new voice download without discarding partial data', async t=>{
  const fs=(await import('node:fs')).default;
  t.mock.method(fs.promises,'statfs',async()=>({bavail:500,bsize:1024**2}));
  let requests=0;
  const {dir,models}=await setup(t,async()=>{requests++;return new Response('hello');});
  await writeFile(join(dir,'model.part'),'he');
  await models.download();
  await wait(models,'failed');
  assert.equal((await models.status()).error,'space');
  assert.equal(requests,0);
  assert.equal(await readFile(join(dir,'model.part'),'utf8'),'he');
});
