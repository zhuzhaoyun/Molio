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

test('cancel aborts the active mirror without retrying', async (t) => {
  let calls = 0;
  const started = Promise.withResolvers();
  const { models } = await setup(t, async (_url, { signal }) => {
    calls++;
    started.resolve();
    return new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason)));
  });
  await models.download();
  await started.promise;
  await models.cancel();
  assert.equal(calls, 1);
  assert.equal((await models.status()).state, 'missing');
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
