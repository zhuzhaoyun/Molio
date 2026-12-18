import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';

const desktop = resolve(import.meta.dirname, '../..');
const pkg = JSON.parse(readFileSync(join(desktop, 'package.json'), 'utf8'));
const resources = join(desktop, 'resources');

test('macOS bundle declares microphone purpose', () => {
  assert.ok(pkg.build.mac.extendInfo.NSMicrophoneUsageDescription.length > 0);
});

test(
  'packaged worker resolves native speech and VAD with embedded Electron Node',
  {
    skip:
      !['win32', 'darwin'].includes(process.platform) ||
      !existsSync(join(resources, 'daemon', 'daemon.mjs')),
  },
  () => {
    const dir = join(resources, 'voice');
    assert.ok(existsSync(join(dir, 'worker.cjs')));
    const require = createRequire(import.meta.url);
    const result = spawnSync(
      require('electron'),
      [
        '-e',
        `
    const path = require('node:path');
    const local = path.join(process.cwd(), 'node_modules');
    const speech = require(path.join(local, 'sherpa-onnx-node'));
    const platform = process.platform === 'win32' ? 'win' : process.platform;
    const native = path.join(local, 'sherpa-onnx-' + platform + '-' + process.arch, 'sherpa-onnx.node');
    if (!require.cache[native] || !speech.Vad || !speech.OfflineRecognizer) throw Error('native package missing');
    console.log(speech.version);
  `,
      ],
      { cwd: dir, env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }, timeout: 15000, encoding: 'utf8' },
    );
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout.trim(), pkg.devDependencies['sherpa-onnx-node']);
  },
);
