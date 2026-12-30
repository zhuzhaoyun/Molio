import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { setImmediate as yieldToLoop } from 'node:timers/promises';
import { DAY, UUID, regular, stat, hashFile, unchanged, type Sweep } from './files.js';

const BASE = '.molio/wiki-build';
const JOBS = BASE + '/jobs';
const LINKPASS_REPORT = 'linkpass-candidates.json';

// Only these disposable outputs can be released, even with a forged manifest.
// In particular, never interpret arbitrary paths or retention times from disk.
function retention(file: string) {
  if (file === LINKPASS_REPORT) return DAY;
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

type Proof = { file: string; hash: string };
type Artifact = Proof & { bytes: number; source?: Proof };
const pageText = /\.(?:md|markdown|mdx|html?|canvas|txt)$/i;
function metadata(root: string, name: string, maxBytes = 8192) {
  const item = regular(root, name);
  if (!item || item.info.size > maxBytes) return;
  return fs.readFileSync(item.file, 'utf8');
}

// Only inspect Wiki text when there are actually expired outputs. Fail closed
// if a page cannot be read. No index freshness assumption during a build.
async function references(
  vault: string,
  jobs: Set<string>,
  images: Map<number, string[]>,
  texts: Map<number, string[]>,
  watched: Map<string, fs.Stats>,
) {
  const root = path.join(vault, 'wiki');
  if (!stat(root)?.isDirectory()) throw Error('Missing Wiki');
  const stack = [root];
  while (stack.length) {
    const dir = stack.pop()!;
    watched.set(dir, await fs.promises.lstat(dir));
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
      } else if (item.isFile() && pageText.test(item.name)) {
        const info = await fs.promises.lstat(file);
        if (!info.isFile() || info.nlink !== 1) throw Error('Linked Wiki page');
        watched.set(file, info);
        if (/\.md$/i.test(item.name))
          texts.get(info.size)?.push(path.relative(vault, file).split(path.sep).join('/'));
        // Preserve a partial UUID across buffers, even in a multi-MiB page.
        let tail = '';
        for await (const chunk of fs.createReadStream(file, { encoding: 'utf8' })) {
          const raw = tail + chunk;
          const text = raw.replace(/%([a-f0-9]{2})/gi, (_, hex) => String.fromCharCode(parseInt(hex, 16)));
          for (const match of text.matchAll(/[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}/gi)) {
            jobs.delete(match[0].toLowerCase());
          }
          if (!jobs.size) return;
          tail = raw.slice(-110);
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
  // Captured text can contain manual corrections. The manifest authenticates
  // a snapshot, never the authorship or the existence of another copy.
  const images = new Map<number, string[]>();
  const texts = new Map<number, string[]>();
  const watched = new Map<string, fs.Stats>();
  const isImage = (name: string) => /\.(png|jpe?g|webp)$/i.test(name);
  for (const { outputs } of candidates.values()) {
    for (const entry of outputs) {
      if (isImage(entry.file)) images.set(entry.bytes, []);
      else if (/\.md$/i.test(entry.file)) texts.set(entry.bytes, []);
    }
  }
  await references(vault, safe, images, texts, watched);
  // Cache verification of a large PDF used for many rendered pages. Recheck
  // identity, timestamps and the entire path synchronously at removal.
  const verified = new Map<string, { hash: string; info: fs.Stats }>();
  const matches = async (name: string, hash: string) => {
    const copy = regular(vault, name);
    if (!copy) return;
    let cached = verified.get(name);
    if (!cached || !unchanged(cached.info, copy.info)) {
      const digest = await hashFile(copy.file);
      if (!unchanged(copy.info, regular(vault, name)?.info)) return;
      cached = { hash: digest, info: copy.info };
      verified.set(name, cached);
    }
    if (cached.hash === hash) return { name, info: cached.info, hash: cached.hash };
  };
  const ready: (() => void)[] = [];
  for (const id of safe) {
    const prefix = JOBS + '/' + id + '/';
    const { outputs, valid } = candidates.get(id)!;
    for (const entry of outputs) {
      try {
        if (locked()) return;
        const item = regular(vault, prefix + entry.file);
        if (!item) continue;
        let kept;
        const source = entry.source;
        if (source && typeof source.file === 'string' && /^[a-f0-9]{64}$/.test(source.hash)) {
          // Never accept a circular "proof" from another disposable output.
          const own = source.file.startsWith(prefix) ? source.file.slice(prefix.length) : '';
          const ordinary = source.file.split('/').every((p) => !p.startsWith('.'));
          const reproducible =
            (entry.file.startsWith('pages/') && ordinary && /\.pdf$/i.test(source.file)) ||
            (/^(transcode|segments|census)-/.test(entry.file) &&
              (ordinary || /^media-[^/]+\.md$/.test(own))) ||
            (entry.file.startsWith('batches/') && /^curation-[^/]+\.tsv$/.test(own));
          if (reproducible) kept = await matches(source.file, source.hash);
        }
        if (!kept) {
          let copies: string[] = [];
          if (entry.file.startsWith('drafts/')) {
            const name = path.basename(entry.file);
            copies = ['wiki/entities/' + name, 'wiki/concepts/' + name];
          } else if (isImage(entry.file)) copies = images.get(entry.bytes) ?? [];
          else if (/\.md$/i.test(entry.file)) copies = texts.get(entry.bytes) ?? [];
          for (const name of copies) {
            kept = await matches(name, entry.hash);
            if (kept) break;
          }
        }
        // The review list is a temporary index of Wiki excerpts. In addition
        // to the sealed digest, require the exact job-specific header emitted
        // by linkpass. Read only the prefix here, even for a multi-MiB list.
        if (entry.file === LINKPASS_REPORT) {
          const header = '{\n  "job": "' + id + '",\n  "cjkGuardSkipped": ';
          if ((await hashFile(item.file, header.length)) !== createHash('sha256').update(header).digest('hex'))
            continue;
        } else if (!kept) continue;
        if ((await hashFile(item.file)) !== entry.hash) continue;
        const proof = kept;
        const recheck = () =>
          !locked() && valid() && (!proof || unchanged(proof.info, regular(vault, proof.name)?.info));
        ready.push(() => {
          if (!recheck()) {
            sweep.failed++;
            return;
          }
          sweep.remove(vault, prefix + entry.file, item.info, {
            hash: entry.hash,
            kept: proof?.name,
            keptHash: proof?.hash,
            reason: !proof
              ? 'expired-linkpass-report'
              : proof.hash === entry.hash ? 'duplicate-wiki-output' : 'verified-source',
            recheck,
          });
        });
      } catch {
        sweep.failed++;
      }
    }
  }
  if (!ready.length || locked()) return;
  // A page may have appeared or started referencing the workspace during
  // hashing. Invalidate the entire library before touching any output.
  for (const [file, info] of watched) {
    if (!unchanged(info, stat(file))) {
      sweep.failed++;
      return;
    }
  }
  let count = 0;
  for (const remove of ready) {
    if (!sweep.preview && ++count % 32 === 0) {
      await yieldToLoop();
      for (const [file, info] of watched) {
        if (!unchanged(info, stat(file))) {
          sweep.failed++;
          return;
        }
      }
    }
    if (locked()) return;
    try {
      remove();
    } catch {
      sweep.failed++;
    }
  }
}
