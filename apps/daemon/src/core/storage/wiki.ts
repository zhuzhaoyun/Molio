import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { setImmediate as yieldToLoop } from 'node:timers/promises';
import { DAY, UUID, regular, stat, hashFile, unchanged, type Sweep } from './files.js';

const BASE = '.molio/wiki-build';
const JOBS = BASE + '/jobs';

// Only these disposable outputs can be released, even with a forged manifest.
// In particular, never interpret arbitrary paths or retention times from disk.
function retention(file: string) {
  if (/^pages\/[^/]+\/page-\d+\.png$/.test(file)) return 0;
  // Only the canonical directory is managed, even on case-insensitive volumes.
  if (file.startsWith('docling/') && /\/[^/]+\.(?:md|png|jpe?g|webp)$/i.test(file)) return 0;
  if (
    /^(?:transcode-[^/]+\.txt|(?:segments|census)-[^/]+\.json|batches\/(?:batch-\d+\.tsv|summary\.json))$/.test(
      file,
    )
  )
    return DAY;
  if (/^(?:drafts\/[^/]+|digests\/R\d+)\.md$/.test(file)) return 7 * DAY;
  return Infinity;
}

type Artifact = { file: string; hash: string; bytes: number };
function metadata(root: string, name: string, maxBytes = 8192) {
  const item = regular(root, name);
  if (!item || item.info.size > maxBytes) return;
  return fs.readFileSync(item.file, 'utf8');
}

// Only inspect Wiki text when there are actually expired outputs. Fail closed
// if a page cannot be read. No index freshness assumption during a build.
async function references(vault: string, jobs: Set<string>, images: Map<number, string[]>) {
  const root = path.join(vault, 'wiki');
  if (!stat(root)?.isDirectory()) throw Error('Missing Wiki');
  const stack = [root];
  while (stack.length) {
    const dir = stack.pop()!;
    for (const item of await fs.promises.readdir(dir, { withFileTypes: true })) {
      if (item.isSymbolicLink()) throw Error('Linked Wiki entry');
      const file = path.join(dir, item.name);
      if (item.isDirectory()) stack.push(file);
      else if (
        images.size &&
        item.isFile() &&
        /\.(png|jpe?g|webp)$/i.test(item.name) &&
        file.startsWith(path.join(root, 'images') + path.sep)
      ) {
        const info = await fs.promises.lstat(file);
        images.get(info.size)?.push(path.relative(vault, file).split(path.sep).join('/'));
      } else if (item.isFile() && /\.(md|html?)$/i.test(item.name)) {
        // Preserve a partial UUID across buffers, even in a multi-MiB page.
        let tail = '';
        for await (const chunk of fs.createReadStream(file, { encoding: 'utf8' })) {
          const text = tail + chunk;
          for (const match of text.matchAll(/[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}/gi)) {
            jobs.delete(match[0].toLowerCase());
          }
          if (!jobs.size) return;
          tail = text.slice(-35);
        }
      }
    }
  }
}

export async function sweepWiki(vault: string, sweep: Sweep, busy: () => boolean, onLock: () => void) {
  const locked = () => {
    if (busy()) return true;
    if (!stat(path.join(vault, BASE, 'LOCK'))) return false;
    onLock();
    return true;
  };
  if (![vault, path.join(vault, '.molio'), path.join(vault, BASE)].every((dir) => stat(dir)?.isDirectory()))
    return;
  // Keep counting old unfinished checkpoints while cleanup is paused.
  const paused = locked();
  if (!stat(path.join(vault, JOBS))?.isDirectory()) return;
  const candidates = new Map<string, { outputs: Artifact[]; valid: () => boolean }>();
  let inspected = 0;
  for (const id of await fs.promises.readdir(path.join(vault, JOBS))) {
    if (++inspected % 128 === 0) {
      await yieldToLoop();
      if (!sweep.enabled()) return;
    }
    if (!UUID.test(id)) continue;
    try {
      const prefix = JOBS + '/' + id + '/';
      const markers = ['job.json', 'complete.json', 'generated.jsonl'].map((name) => ({
        name: prefix + name,
        info: regular(vault, prefix + name)?.info,
      }));
      const valid = () =>
        markers.every(({ name, info }) => !!info && unchanged(info, regular(vault, name)?.info));
      const job = JSON.parse(metadata(vault, prefix + 'job.json') ?? 'null');
      if (job?.job !== id || !Number.isFinite(Date.parse(job.started))) continue;
      const seal = JSON.parse(metadata(vault, prefix + 'complete.json') ?? 'null');
      if (!seal) {
        if (sweep.now - Date.parse(job.started) > 30 * DAY) sweep.pending++;
        continue;
      }
      if (
        seal.job !== id ||
        !Number.isSafeInteger(seal.completedAt) ||
        seal.completedAt > sweep.now ||
        seal.completedAt < Date.parse(job.started)
      )
        continue;
      if (paused || locked()) continue;
      const manifest = regular(vault, prefix + 'generated.jsonl');
      if (!manifest || manifest.info.size > 8 * 1024 * 1024) continue;
      const list = await fs.promises.readFile(manifest.file, 'utf8');
      if (
        !seal.manifestHash ||
        createHash('sha256').update(list).digest('hex') !== seal.manifestHash ||
        !valid()
      ) {
        sweep.failed++;
        continue;
      }
      const entries = new Map<string, Artifact>();
      for (const line of list.trim().split('\n')) {
        const entry: Artifact = JSON.parse(line);
        if (typeof entry.file !== 'string' || !/^[a-f0-9]{64}$/.test(entry.hash)) continue;
        entries.set(entry.file, entry);
      }
      const outputs: Artifact[] = [];
      for (const entry of entries.values()) {
        if (++inspected % 128 === 0) {
          await yieldToLoop();
          if (locked()) return;
        }
        if (sweep.now - seal.completedAt < retention(entry.file)) continue;
        const item = regular(vault, prefix + entry.file);
        if (item && item.info.size === entry.bytes && Math.floor(item.info.mtimeMs) <= seal.completedAt)
          outputs.push(entry);
      }
      if (outputs.length) candidates.set(id, { outputs, valid });
    } catch {
      sweep.failed++;
    }
  }
  if (!candidates.size || locked()) return;
  const safe = new Set(candidates.keys());
  // A Docling image may be the only extracted copy. Only discard it when
  // an identical image exists in the published tree.
  const isImage = (name: string) => name.startsWith('docling/') && !/\.md$/i.test(name);
  const images = new Map<number, string[]>();
  for (const { outputs } of candidates.values()) {
    for (const entry of outputs) if (isImage(entry.file)) images.set(entry.bytes, []);
  }
  await references(vault, safe, images);
  const matches = async (name: string, hash: string) => {
    const copy = regular(vault, name);
    if (!copy || (await hashFile(copy.file)) !== hash) return false;
    const after = regular(vault, name);
    return unchanged(copy.info, after?.info);
  };
  for (const id of safe) {
    const prefix = JOBS + '/' + id + '/';
    const { outputs, valid } = candidates.get(id)!;
    for (const entry of outputs) {
      try {
        if (locked() || !sweep.enabled()) return;
        const item = regular(vault, prefix + entry.file);
        if (!item || (await hashFile(item.file)) !== entry.hash) continue;
        if (isImage(entry.file)) {
          let copied = false;
          for (const name of images.get(entry.bytes) ?? []) {
            if (await matches(name, entry.hash)) {
              copied = true;
              break;
            }
          }
          if (!copied) continue;
        }
        if (entry.file.startsWith('drafts/')) {
          const name = path.basename(entry.file);
          if (
            !(await matches('wiki/entities/' + name, entry.hash)) &&
            !(await matches('wiki/concepts/' + name, entry.hash))
          )
            continue;
        }
        if (!locked() && valid()) sweep.remove(vault, prefix + entry.file, item.info);
      } catch {
        sweep.failed++;
      }
    }
  }
}
