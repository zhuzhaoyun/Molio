import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const SCRIPTS_DIR = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = dirname(SCRIPTS_DIR);
const SCRIPT_PATH = join(SCRIPTS_DIR, 'clean-e2e-temp.mjs');
const SANDBOX_PARENT = join(REPO_ROOT, 'node_modules', '.cache');
const DAY_MS = 24 * 60 * 60 * 1000;

function withSandbox(fn) {
  mkdirSync(SANDBOX_PARENT, { recursive: true });
  const dir = mkdtempSync(join(SANDBOX_PARENT, 'clean-e2e-temp-'));
  try {
    return fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function runScript(args, tempDir, nodeArgs = []) {
  return spawnSync(process.execPath, [...nodeArgs, SCRIPT_PATH, ...args], {
    encoding: 'utf8',
    env: {
      ...process.env,
      TEMP: tempDir,
      TMP: tempDir,
      TMPDIR: tempDir,
    },
  });
}

function setMtime(path, ms) {
  const d = new Date(ms);
  utimesSync(path, d, d);
}

test('invalid or duplicate --days arguments exit with code 1', () => {
  withSandbox((sandbox) => {
    for (const args of [['--days='], ['--days=abc'], ['--days=7', '--days=0']]) {
      const res = runScript(args, sandbox);
      assert.equal(res.status, 1, `args ${JSON.stringify(args)} stderr=${res.stderr}`);
    }
  });
});

test('deletes old dir, keeps fresh dir and dir with fresh direct child, ignores other prefixes', () => {
  withSandbox((sandbox) => {
    const now = Date.now();
    const tenDaysAgo = now - 10 * DAY_MS;
    const oneHourAgo = now - 60 * 60 * 1000;

    const oldDir = join(sandbox, 'molio-e2e-old');
    mkdirSync(oldDir);
    writeFileSync(join(oldDir, 'data.txt'), 'old');
    setMtime(join(oldDir, 'data.txt'), tenDaysAgo);
    setMtime(oldDir, tenDaysAgo);

    const freshDir = join(sandbox, 'molio-e2e-fresh');
    mkdirSync(freshDir);
    writeFileSync(join(freshDir, 'data.txt'), 'fresh');

    const oldParentFreshChild = join(sandbox, 'molio-e2e-mixed');
    mkdirSync(oldParentFreshChild);
    const childFile = join(oldParentFreshChild, 'active.log');
    writeFileSync(childFile, 'active');
    setMtime(childFile, oneHourAgo);
    setMtime(oldParentFreshChild, tenDaysAgo);

    const otherDir = join(sandbox, 'other-old-dir');
    mkdirSync(otherDir);
    writeFileSync(join(otherDir, 'keep.txt'), 'keep');
    setMtime(join(otherDir, 'keep.txt'), tenDaysAgo);
    setMtime(otherDir, tenDaysAgo);

    const res = runScript(['--days=7'], sandbox);
    assert.equal(res.status, 0, res.stderr);
    assert.equal(existsSync(oldDir), false, '10-day-old molio-e2e-* dir should be deleted');
    assert.equal(existsSync(freshDir), true, 'newly created dir should be kept');
    assert.equal(existsSync(oldParentFreshChild), true, 'dir with fresh direct child should be kept');
    assert.equal(existsSync(otherDir), true, 'non-molio-e2e- prefixed dir must stay untouched');
  });
});

test('an in-place edit deep inside a reused vault protects the entire tree until it expires', () => {
  withSandbox((sandbox) => {
    const vault = join(sandbox, 'molio-e2e-fixture-vault');
    const wiki = join(vault, 'wiki');
    const nested = join(wiki, 'notes');
    const file = join(nested, 'current.md');
    mkdirSync(nested, { recursive: true });
    writeFileSync(file, 'old');
    const now = Date.now();
    for (const path of [file, nested, wiki, vault]) setMtime(path, now - 10 * DAY_MS);
    writeFileSync(file, 'active');

    for (const args of [['--dry-run'], []]) {
      const res = runScript(args, sandbox);
      assert.equal(res.status, 0, res.stderr);
      assert.equal(existsSync(file), true, 'must keep the active vault');
      assert.match(res.stdout, /保留 1 个/);
    }

    setMtime(file, now - 8 * DAY_MS);
    const preview = runScript(['--dry-run'], sandbox);
    assert.match(preview.stdout, /\[dry-run\] molio-e2e-fixture-vault\s+8\.0 天/);
    assert.equal(existsSync(file), true);
    const expired = runScript([], sandbox);
    assert.equal(expired.status, 0, expired.stderr);
    assert.equal(existsSync(vault), false);
  });
});

test('an incomplete scan skips the whole candidate and still cleans other directories', () => {
  withSandbox((sandbox) => {
    const keep = join(sandbox, 'molio-e2e-keep', 'wiki', 'unreadable');
    mkdirSync(keep, { recursive: true });
    const file = join(keep, 'note.md');
    writeFileSync(file, 'keep');
    const other = join(sandbox, 'molio-e2e-other');
    mkdirSync(other);

    // Simulate a read error even on Windows or when tests run with elevated permissions.
    const preload = join(sandbox, 'deny-read.cjs');
    writeFileSync(preload, `
      const fs = require('node:fs');
      const read = fs.readdirSync;
      fs.readdirSync = (path, ...args) => {
        if (path === ${JSON.stringify(keep)}) throw Object.assign(new Error('denied'), { code: 'EACCES' });
        return read(path, ...args);
      };
      require('node:module').syncBuiltinESMExports();
    `);
    const res = runScript(['--days=0'], sandbox, ['--require', preload]);
    assert.equal(res.status, 0, res.stderr);
    assert.equal(existsSync(file), true, 'scan failure must prevent deletion');
    assert.match(res.stdout, /跳过 molio-e2e-keep.*EACCES/);
    assert.equal(existsSync(other), false);
  });
});

test('skips symlink / NTFS Junction and leaves target intact', () => {
  withSandbox((sandbox) => {
    const targetDir = join(sandbox, 'real-target');
    mkdirSync(targetDir);
    const sentinel = join(targetDir, 'sentinel.txt');
    writeFileSync(sentinel, 'do-not-delete');

    const linkPath = join(sandbox, 'molio-e2e-link');
    symlinkSync(targetDir, linkPath, process.platform === 'win32' ? 'junction' : 'dir');
    const expired = join(sandbox, 'molio-e2e-expired');
    mkdirSync(expired);
    symlinkSync(targetDir, join(expired, 'nested-link'), process.platform === 'win32' ? 'junction' : 'dir');
    setMtime(sentinel, Date.now() + 2 * DAY_MS);

    const res = runScript(['--days=0'], sandbox);
    assert.equal(res.status, 0, res.stderr);
    assert.equal(existsSync(linkPath), true, 'symlink/junction itself should be kept');
    assert.equal(existsSync(expired), false, 'must not inspect future timestamps through a nested link');
    assert.equal(existsSync(sentinel), true, 'target contents must remain intact');
    assert.match(res.stdout, /跳过链接 molio-e2e-link/);
  });
});

test('--days=0 keeps directories with future timestamps', () => {
  withSandbox((sandbox) => {
    const futureDir = join(sandbox, 'molio-e2e-future');
    mkdirSync(futureDir);
    writeFileSync(join(futureDir, 'f.txt'), 'future');
    const futureMs = Date.now() + 2 * DAY_MS;
    setMtime(join(futureDir, 'f.txt'), futureMs);
    setMtime(futureDir, futureMs);

    const res = runScript(['--days=0'], sandbox);
    assert.equal(res.status, 0, res.stderr);
    assert.equal(existsSync(futureDir), true, 'future-timestamp dir should be kept under --days=0');
  });
});

test('--dry-run and -- --dry-run exit 0 without deleting files', () => {
  withSandbox((sandbox) => {
    const tenDaysAgo = Date.now() - 10 * DAY_MS;
    const oldDir = join(sandbox, 'molio-e2e-dry');
    mkdirSync(oldDir);
    writeFileSync(join(oldDir, 'keep.txt'), 'dry');
    setMtime(join(oldDir, 'keep.txt'), tenDaysAgo);
    setMtime(oldDir, tenDaysAgo);

    for (const args of [['--dry-run'], ['--', '--dry-run']]) {
      const res = runScript(args, sandbox);
      assert.equal(res.status, 0, `args ${JSON.stringify(args)} stderr=${res.stderr}`);
      assert.equal(existsSync(oldDir), true, `args ${JSON.stringify(args)} must not delete dir`);
      assert.match(res.stdout, /\[dry-run\] molio-e2e-dry/);
    }
  });
});

test('non-existent TEMP directory exits with code 1', () => {
  withSandbox((sandbox) => {
    const missing = join(sandbox, 'does-not-exist');
    const res = runScript([], missing);
    assert.equal(res.status, 1, `expected exit 1, got ${res.status}, stderr=${res.stderr}`);
  });
});
