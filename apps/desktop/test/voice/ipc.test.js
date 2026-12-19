import test from 'node:test';
import assert from 'node:assert/strict';
import { copyFile, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { registerVoice } from '../../src/voice/ipc.js';

function bridge(t, dir) {
  const origin = 'http://localhost:3100';
  const handlers = new Map();
  const session = {
    setPermissionRequestHandler(fn) {
      this.request = fn;
    },
    setPermissionCheckHandler(fn) {
      this.check = fn;
    },
  };
  const contents = (id) => ({
    id,
    send: t.mock.fn(),
    isDestroyed: () => false,
    getURL: () => origin + '/chat',
    mainFrame: { url: origin + '/chat' },
  });
  const a = contents(1),
    b = contents(2);
  const engine = { run: t.mock.fn(async () => ({ text: 'ok' })), close: t.mock.fn() };
  const models = {
    status: async () => ({ state: 'ready' }),
    subscribe(fn) {
      this.emit = fn;
      return () => { this.emit = undefined; };
    },
    shutdown: t.mock.fn(async () => {}),
    pause: t.mock.fn(async () => {}),
    remove: t.mock.fn(),
  };
  const api = registerVoice({
    origin,
    windows: [a, b].map(webContents => ({ webContents, isDestroyed: () => false })),
    engine,
    models: dir ? undefined : models,
    dir,
    session,
    ipcMain: { handle: (name, fn) => handlers.set(name, fn) },
    isApp: (wc) => wc === a || wc === b,
  });
  const invoke = async (wc, action, ...args) =>
    handlers.get('voice:' + action)({ sender: wc, senderFrame: wc.mainFrame }, ...args);
  const permission = (wc, extra = {}) =>
    new Promise((resolve) =>
      session.request(wc, 'media', resolve, {
        isMainFrame: true,
        requestingUrl: wc.getURL(),
        mediaTypes: ['audio'],
        ...extra,
      }),
    );
  t.after(() => api.close());
  return { a, b, contents, session, api, engine, models, invoke, permission, handlers };
}

test('only a claimed, trusted app window may request microphone-only access', async (t) => {
  const { a, b, contents, invoke, permission, session, handlers } = bridge(t);
  assert.equal(await permission(a), false);
  await assert.rejects(invoke(contents(3), 'acquire', 'x'), /FORBIDDEN/);
  assert.throws(
    () => handlers.get('voice:status')({ sender: a, senderFrame: { url: a.getURL() } }),
    /FORBIDDEN/,
  );
  assert.equal(await invoke(a, 'acquire', 'first'), 'ready');
  assert.equal(await permission(a), true);
  assert.equal(session.check(a, 'media', a.getURL(), { isMainFrame: true, mediaType: 'audio' }), true);
  assert.equal(await permission(a, { mediaTypes: ['audio', 'video'] }), false);
  assert.equal(await permission(a, { requestingUrl: 'https://example.com' }), false);
  assert.equal(await permission(a, { isMainFrame: false }), false);
  assert.equal(await permission(b), false);
  assert.equal(await invoke(b, 'acquire', 'second'), 'busy');
  await assert.rejects(invoke(b, 'remove'), /BUSY/);
  await assert.rejects(invoke(b, 'transcribe', 'first'), /INVALID/);
  await invoke(a, 'transcribe', 'first', new ArrayBuffer(4));
  await assert.rejects(invoke(a, 'transcribe', 'first'), /INVALID/);
  assert.equal(await permission(a), false);
  await invoke(a, 'release', 'first');
  assert.equal(await invoke(b, 'acquire', 'second'), 'ready');
});

test('closing the recording window cancels only its request', async (t) => {
  const { a, b, api, invoke, engine } = bridge(t);
  const deferred = Promise.withResolvers();
  engine.run = () => deferred.promise;
  await invoke(a, 'acquire', 'old');
  const pending = invoke(a, 'transcribe', 'old', new ArrayBuffer(4));
  api.release(b.id);
  assert.equal(engine.close.mock.callCount(), 0);
  api.release(a.id);
  assert.equal(engine.close.mock.callCount(), 1);
  assert.equal(await invoke(a, 'acquire', 'new'), 'ready');
  await invoke(a, 'release', 'old');
  deferred.resolve({ text: 'late' });
  await pending;
  assert.equal(await invoke(b, 'acquire', 'other'), 'busy');
});

test('losing the window during model verification cannot leave a stale microphone owner', async (t) => {
  const { a, b, api, invoke, models } = bridge(t);
  const checking = Promise.withResolvers();
  models.status = () => checking.promise;
  const lock = invoke(a, 'acquire', 'old');
  api.release(a.id);
  checking.resolve({ state: 'ready' });
  assert.notEqual(await lock, 'ready');
  assert.equal(await invoke(b, 'acquire', 'new'), 'ready');
});

test('model updates follow app windows across chat closure and stop at application shutdown', async (t) => {
  const { a, b, models, api, invoke } = bridge(t);
  const progress = { state: 'downloading', progress: 32 };
  api.release(a.id);
  assert.equal(models.pause.mock.callCount(), 0);
  models.emit(progress);
  for (const wc of [a, b]) {
    assert.deepEqual(wc.send.mock.calls[0].arguments, ['voice:modelChanged', progress]);
  }
  b.getURL = () => 'https://example.com';
  models.emit({ state: 'paused', progress: 33 });
  assert.equal(b.send.mock.callCount(), 1);
  assert.equal(a.send.mock.callCount(), 2);
  await invoke(a, 'pauseDownload');
  assert.equal(models.pause.mock.callCount(), 1);
  api.close();
  assert.equal(models.emit, undefined);
  assert.equal(models.shutdown.mock.callCount(), 1);
});

test('retry at 0.3 MB skips inaccessible VAD hosts and uses the Electron session for model downloads', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'voice-retry-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await copyFile(new URL('../../src/voice/assets/tokens.txt', import.meta.url), join(dir, 'tokens.txt'));
  await writeFile(join(dir, 'download.json'), JSON.stringify({ intent: 'failed', error: 'network' }));
  const direct = t.mock.method(globalThis, 'fetch', async () => { throw Error('no direct connection'); });
  const { a, invoke, session } = bridge(t, dir);
  const calls = [];
  session.fetch = async (url, options) => {
    calls.push([new URL(url).hostname, options.credentials]);
    throw Error('offline');
  };
  assert.equal((await invoke(a, 'status')).bytes, 315894);
  const done = Promise.withResolvers();
  a.send.mock.mockImplementation((_, status) => {
    if (status.state === 'failed') done.resolve(status);
  });
  await invoke(a, 'download');
  const status = await done.promise;
  assert.equal(status.bytes, 315894 + 2327524);
  assert.equal(direct.mock.callCount(), 0);
  assert.deepEqual(calls, [
    ['molio-releases.oss-cn-guangzhou.aliyuncs.com', 'omit'],
    ['hf-mirror.com', 'omit'],
    ['huggingface.co', 'omit'],
  ]);
});
