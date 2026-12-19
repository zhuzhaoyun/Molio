import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { readFileSync, mkdtempSync, mkdirSync, writeFileSync, rmSync, existsSync, readdirSync } from 'node:fs';
import { spawnSync, execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { runInNewContext } from 'node:vm';
import { transformSync } from 'esbuild';
import * as retry from '../../src/retry.js';

const source = readFileSync(new URL('../../src/updater.js', import.meta.url), 'utf8');
const { code } = transformSync(source, { format: 'cjs', target: 'node24' });
const downloaded = { version: '2.0.0', downloadedFile: '/fake/update.zip' };
const flush = () => new Promise(resolve => setImmediate(resolve));

// Run the production IPC handlers with controlled Electron events, timers and subprocesses.
function controller(killDaemon, platform = 'darwin') {
  const launches = [];
  const updater = new EventEmitter();
  const handlers = new Map();
  const timers = new Map();
  const child = Object.assign(new EventEmitter(), { unref() {} });
  let quits = 0;
  let script;
  const modules = {
    electron: {
      app: { isPackaged: true, getVersion: () => '1.0.0', getPath: () => '/fake/Molio.app/Contents/MacOS/Molio', quit: () => quits++ },
      ipcMain: { handle: (name, fn) => handlers.set(name, fn) },
    },
    'electron-updater': { autoUpdater: updater },
    'node:child_process': { spawn: file => { launches.push(file); return child; } },
    'node:path': path, 'node:os': { tmpdir },
    'node:fs': { writeFileSync: (_, body) => { script = body; }, chmodSync() {} },
    './logger.js': { log() {} }, './retry.js': retry,
  };
  const sandbox = {
    module: {}, require: name => modules[name], process: { platform, pid: 123 },
    setTimeout: (fn, ms) => { timers.set(fn, ms); return fn; },
    clearTimeout: fn => timers.delete(fn), setInterval() {}, clearInterval() {},
  };
  runInNewContext(code, sandbox);
  sandbox.module.exports.setupAutoUpdater(() => null, killDaemon);
  return {
    updater, child, timers, launches, get script() { return script; }, get quits() { return quits; },
    check: handlers.get('updater:check'), state: handlers.get('updater:get-state'), install: handlers.get('updater:install'),
    async fire(ms) {
      const fn = [...timers.keys()].find(key => timers.get(key) === ms);
      assert.ok(fn, 'missing timer ' + ms);
      timers.delete(fn);
      fn();
      await flush();
    },
  };
}

test('下载时并发检查不重置进度，下载成功后迟到的事件不能丢掉安装包', async () => {
  const c = controller();
  let checks = 0;
  const pending = Promise.withResolvers();
  c.updater.checkForUpdates = async () => { checks++; return { isUpdateAvailable: true, updateInfo: downloaded }; };
  c.updater.downloadUpdate = () => pending.promise;
  await c.fire(5000);
  c.updater.emit('download-progress', { percent: 62 });
  assert.equal((await c.check()).percent, 62);
  assert.equal(checks, 1);
  c.updater.emit('update-downloaded', downloaded);
  pending.resolve([]);
  await flush();
  c.updater.emit('update-available', downloaded);
  c.updater.emit('download-progress', { percent: 1 });
  c.updater.emit('error', new Error('late event'));
  assert.equal(c.state().status, 'downloaded');
  assert.equal(c.timers.size, 0);
});

test('检查成功但连续下载失败时退避递增，手动恢复后清除旧定时器', async () => {
  const c = controller();
  c.updater.checkForUpdates = async () => ({ isUpdateAvailable: true, updateInfo: downloaded });
  c.updater.downloadUpdate = async () => { throw new Error('network'); };
  await c.fire(5000);
  assert.equal(c.state().status, 'error');
  await c.fire(30000);
  assert.deepEqual([...c.timers.values()], [60000]);
  c.updater.downloadUpdate = async () => { c.updater.emit('update-downloaded', downloaded); return []; };
  await c.check();
  await flush();
  assert.equal(c.state().status, 'downloaded');
  assert.equal(c.timers.size, 0);
});

// A source-length check missed spawn() on CRLF checkouts and could not
// distinguish awaiting shutdown from merely calling the shutdown hook.
test('Windows 安装须等 daemon 退出，重复请求只启动一次，收到 spawn 后才退出', { timeout: 5000 }, async () => {
  const shutdown = Promise.withResolvers();
  let stops = 0;
  const c = controller(() => { stops++; return shutdown.promise; }, 'win32');
  const installer = 'C:/Program Files/Molio/Setup.exe';
  c.updater.emit('update-downloaded', { ...downloaded, downloadedFile: installer });
  const installing = c.install();
  await flush();
  assert.equal((await c.install()).status, 'installing');
  assert.equal(stops, 1);
  assert.deepEqual(c.launches, []);
  assert.equal(c.quits, 0);

  shutdown.resolve();
  await flush();
  assert.deepEqual(c.launches, [installer]);
  assert.equal(c.quits, 0);
  c.child.emit('spawn');
  await installing;
  assert.equal(c.quits, 1);
});

test('停止 daemon 失败可恢复，再次安装等待 macOS 脚本启动，异步启动失败不退出', async () => {
  let attempts = 0;
  const c = controller(async () => { if (!attempts++) throw new Error('daemon busy'); });
  c.updater.emit('update-downloaded', downloaded);
  assert.equal((await c.install()).status, 'error');
  c.updater.emit('update-downloaded', downloaded);
  const installing = c.install();
  await flush();
  assert.equal(c.quits, 0);
  c.child.emit('error', new Error('spawn failed'));
  assert.equal((await installing).status, 'error');
  assert.equal(c.quits, 0);
});

for (const failure of ['replace', 'open', 'invalid', 'none']) {
  test('macOS 更新脚本使用临时应用验证 ' + failure, { skip: process.platform !== 'darwin' }, async t => {
    const root = mkdtempSync(path.join(tmpdir(), 'molio update '));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const c = controller();
    c.updater.emit('update-downloaded', downloaded);
    const installing = c.install();
    await flush();
    c.child.emit('spawn');
    await installing;
    assert.equal(c.quits, 1);

    const app = path.join(root, 'Old Molio.app');
    const exe = 'Contents/MacOS/Molio';
    const zip = path.join(root, 'new.zip');
    for (const dir of [app, path.join(root, 'Molio.app')]) {
      mkdirSync(path.dirname(path.join(dir, exe)), { recursive: true });
      writeFileSync(path.join(dir, 'Contents/Info.plist'), 'fixture');
      if (dir === app || failure !== 'invalid') {
        writeFileSync(path.join(dir, exe), dir === app ? 'old' : 'new', { mode: 0o755 });
      }
    }
    execFileSync('zip', ['-qr', zip, 'Molio.app'], { cwd: root });
    // Stub all process control. Only local temporary directories are moved.
    const stubs = `
      kill() { return 1; }
      xattr() { return 0; }
      open() { [ "$FAULT" != open ]; }
      cp() { [ "$FAULT" != replace ] && command cp "$@"; }
      mv() {
        if [ "$FAULT" = replace ] && [[ "$1" == */Molio.app ]]; then return 1; fi
        command mv "$@"
      }
    `;
    const result = spawnSync('bash', ['-c', stubs + c.script.replace(/^LOG=.*$/m, 'LOG=./test.log'), 'update', zip, app, '123'], {
      cwd: root, encoding: 'utf8', env: { PATH: '/usr/bin:/bin', FAULT: failure, TMPDIR: root }, timeout: 5000,
    });
    assert.equal(readFileSync(path.join(app, exe), 'utf8'), failure === 'none' ? 'new' : 'old');
    assert.equal(result.status === 0, failure === 'none', result.stderr);
    assert.equal(existsSync(zip), failure !== 'none');
    assert.deepEqual(readdirSync(root).filter(name => name.startsWith('.molio-update-')), []);
  });
}
