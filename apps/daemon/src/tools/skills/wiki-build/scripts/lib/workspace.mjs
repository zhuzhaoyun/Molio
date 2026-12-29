// Only files produced inside an isolated managed build can become eligible.
// Legacy workspaces, shared image numbering and editorial rules stay in place.
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';

export const baseDir = (vault) => path.join(vault, '.molio', 'wiki-build');
export function workspace(vault) {
  const base = baseDir(vault);
  const lock = path.join(base, 'LOCK');
  if (!fs.existsSync(lock)) return base;
  const { job } = JSON.parse(fs.readFileSync(lock, 'utf8'));
  if (!job) return base;
  if (!/^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/.test(job)) throw Error('Invalid job id');
  const dir = path.join(base, 'jobs', job);
  if (fs.existsSync(path.join(dir, 'complete.json'))) throw Error('Job already sealed');
  return dir;
}

// Record the exact input used by deterministic generators. No absolute paths
// from outside this library are needed to authorize a cleanup.
export function sourceProof(vault, source, bytes) {
  const file = path.relative(vault, path.resolve(source)).split(path.sep).join('/');
  if (!file || file.startsWith('..') || path.isAbsolute(file)) return;
  const hash = createHash('sha256');
  if (bytes) hash.update(bytes);
  else {
    const fd = fs.openSync(source, 'r');
    try {
      const chunk = Buffer.alloc(128 * 1024);
      for (let n; (n = fs.readSync(fd, chunk)) > 0;) hash.update(chunk.subarray(0, n));
    } finally {
      fs.closeSync(fd);
    }
  }
  return { file, hash: hash.digest('hex') };
}

export function recordGenerated(vault, files, firstOnly = false, source) {
  const dir = workspace(vault);
  if (dir === baseDir(vault)) return;
  const manifest = path.join(dir, 'generated.jsonl');
  const seen = new Set();
  if (firstOnly && fs.existsSync(manifest)) {
    for (const line of fs.readFileSync(manifest, 'utf8').trim().split('\n')) {
      if (line) seen.add(JSON.parse(line).file);
    }
  }
  for (const file of files) {
    const relative = path.relative(dir, file).split(path.sep).join('/');
    if (relative.startsWith('..') || path.isAbsolute(relative)) throw Error('Not a job output');
    if (seen.has(relative)) continue;
    const info = fs.lstatSync(file);
    if (!info.isFile() || info.nlink !== 1) continue;
    const hash = createHash('sha256');
    const fd = fs.openSync(file, 'r');
    try {
      const buffer = Buffer.alloc(128 * 1024);
      for (let n; (n = fs.readSync(fd, buffer)) > 0; ) hash.update(buffer.subarray(0, n));
    } finally {
      fs.closeSync(fd);
    }
    fs.appendFileSync(
      manifest,
      JSON.stringify({
        file: relative,
        bytes: info.size,
        hash: hash.digest('hex'),
        source,
      }) + '\n',
    );
  }
}
