import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import childProcess from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { checkRoot, identity } from '../src/file-manifest.js';

test('macOS checks the APFS volume by name even when its type number differs', {
  skip: process.platform !== 'darwin',
}, async (t) => {
  const root = await fs.realpath(await fs.mkdtemp(path.join(tmpdir(), 'Molio 文件测试 ')));
  t.after(() => fs.rmdir(root));
  const st = await fs.lstat(root, { bigint: true });
  // The same APFS volume type has been reported as both 25 and 26 across Macs.
  const stub = t.mock.method(fs, 'statfs', async () => ({ type: 25 }));
  syncBuiltinESMExports();
  try {
    assert.equal(await checkRoot(root), identity(st));
  } finally {
    stub.mock.restore();
    syncBuiltinESMExports();
  }
});

test('macOS refuses a root if APFS cannot be verified, even for type 26', {
  skip: process.platform !== 'darwin',
}, async (t) => {
  const root = await fs.realpath(await fs.mkdtemp(path.join(tmpdir(), 'molio-unverified-')));
  t.after(() => fs.rmdir(root));
  const original = childProcess.execFile;
  const volume = t.mock.method(fs, 'statfs', async () => ({ type: 26 }));
  // Replace the function itself so promisify cannot call its original custom implementation.
  const probe = t.mock.fn((_bin, _args, _options, done) => {
    done(new Error('volume unavailable'));
  });
  childProcess.execFile = probe;
  syncBuiltinESMExports();
  try {
    await assert.rejects(checkRoot(root), /APFS/);
    assert.equal(probe.mock.callCount(), 1);
    assert.deepEqual(probe.mock.calls[0].arguments.slice(0, 2), ['/bin/df', ['-P', '-t', 'apfs', root]]);
  } finally {
    childProcess.execFile = original;
    volume.mock.restore();
    syncBuiltinESMExports();
  }
});
