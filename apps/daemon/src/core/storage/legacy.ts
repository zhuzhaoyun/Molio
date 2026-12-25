import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import type { LegacyScan } from '@molio/contracts';
import { regular, stat, hashFile, unchanged, type Sweep } from './files.js';

const base = '.molio/wiki-build';
const conversions = '.molio/docling';

// No generated manifest exists in these old directories. A matching name alone
// never authorizes removal. Only offer verified duplicates for explicit review.
async function* files(root: string, start: string, skipJobs = false): AsyncGenerator<string> {
  const stack = [start];
  while (stack.length) {
    const dir = stack.pop()!;
    if (!stat(path.join(root, dir))?.isDirectory()) continue;
    for (const entry of await fs.promises.readdir(path.join(root, dir), { withFileTypes: true })) {
      const file = dir + '/' + entry.name;
      if (skipJobs && file === base + '/jobs') continue;
      if (entry.isDirectory()) stack.push(file);
      else if (entry.isFile()) yield file;
      else if (start === 'wiki' && entry.isSymbolicLink()) throw Error('Linked wiki entry');
    }
  }
}

async function textMetadata(root: string, name: string) {
  const item = regular(root, name);
  if (!item || item.info.size > 2 * 1024 ** 2) throw Error('Invalid legacy metadata');
  return fs.promises.readFile(item.file, 'utf8');
}

async function sourceCopy(root: string, file: string) {
  const stem = path.basename(file).slice('transcode-'.length, -4);
  const metadata = JSON.parse(await textMetadata(root, base + '/segments-' + stem + '.json'));
  if (
    metadata.generatedBy !== 'wiki-build/prep.js' ||
    typeof metadata.source !== 'string' ||
    !path.isAbsolute(metadata.source)
  )
    return;
  const relative = path.relative(root, metadata.source).split(path.sep).join('/');
  if (!relative.startsWith('.') && regular(root, relative)) return relative;
}

export async function scanLegacy(
  vault: { id: string; name: string; path: string },
  busy: () => boolean,
  report: LegacyScan,
  sweep: Sweep,
  selected?: Set<string>,
) {
  const root = vault.path;
  const locked = () => busy() || !!stat(path.join(root, base, 'LOCK'));
  if (!stat(root)?.isDirectory() || !stat(path.join(root, '.molio'))?.isDirectory()) return;
  if (locked()) {
    report.blocked++;
    return;
  }
  const candidates = new Map<string, { bytes: number; copies: string[] }>();
  let unfinished = false;
  for (const folder of [base, conversions]) {
    for await (const file of files(root, folder, true)) {
      const item = regular(root, file);
      if (!item) continue;
      report.retained += item.info.size;
      if (/^\.molio\/wiki-build\/(progress|candidates)-[^/]+\.md$/.test(file)) {
        const text = await textMetadata(root, file);
        if (
          /^- \[ \] R\d+/m.test(text) ||
          (file.startsWith(base + '/candidates-') && /^- \[ \] /m.test(text))
        )
          unfinished = true;
      }
      if (!item.info.size) continue;
      const copies: string[] = [];
      if (/^\.molio\/wiki-build\/transcode-[^/]+\.txt$/.test(file)) {
        const copy = await sourceCopy(root, file).catch(() => undefined);
        if (!copy) continue;
        copies.push(copy);
      } else if (
        !/^\.molio\/wiki-build\/drafts(?:-concept)?\/[^/]+\.md$/.test(file) &&
        !(file.startsWith(conversions + '/') && /\.(md|png|jpe?g|webp)$/i.test(file))
      )
        continue;
      candidates.set(file, { bytes: item.info.size, copies });
    }
  }
  if (!candidates.size) return;
  if (unfinished || locked()) {
    report.blocked++;
    return;
  }
  // Avoid repeatedly comparing every pair of same-sized thumbnails.
  const sizes = new Set<number>();
  for (const { bytes, copies } of candidates.values()) if (!copies.length) sizes.add(bytes);
  const matchedSizes = new Set<number>();
  const published = new Map<string, { file: string; info: fs.Stats }>();
  const key = (file: string, digest: string) => (/\.md$/i.test(file) ? 'text:' : 'image:') + digest;
  const wiki = stat(path.join(root, 'wiki'));
  if (wiki && !wiki.isDirectory()) throw Error('Invalid Wiki root');
  // Refuse cleanup when the Wiki still refers to either old workspace.
  // Retaining an entire referenced folder avoids interpreting ambiguous links.
  const protectedDirs = new Set<string>();
  for await (const file of files(root, 'wiki')) {
    if (!/\.(md|markdown|mdx|txt|canvas|html?|png|jpe?g|webp)$/i.test(file)) continue;
    const item = regular(root, file);
    if (!item) throw Error('Linked Wiki entry');
    if (sizes.has(item.info.size) && /\.(md|png|jpe?g|webp)$/i.test(file)) {
      const hash = await hashFile(item.file);
      published.set(key(file, hash), { file, info: item.info });
      matchedSizes.add(item.info.size);
    }
    if (!/\.(md|markdown|mdx|txt|canvas|html?)$/i.test(file)) continue;
    let tail = '';
    for await (const chunk of fs.createReadStream(item.file, { encoding: 'utf8' })) {
      const raw = tail + chunk;
      const text = raw
        .replace(/%([a-f0-9]{2})/gi, (_, hex) => String.fromCharCode(parseInt(hex, 16)))
        .toLowerCase()
        .replace(/\\/g, '/');
      for (const dir of [base, conversions]) if (text.includes(dir + '/')) protectedDirs.add(dir);
      tail = raw.slice(-80);
    }
  }

  for (const [file, { bytes, copies }] of candidates) {
    if (locked()) {
      report.blocked++;
      return;
    }
    if (protectedDirs.has(file.startsWith(base + '/') ? base : conversions)) continue;
    if (!copies.length && !matchedSizes.has(bytes)) continue;
    const original = regular(root, file);
    if (!original || original.info.size !== bytes) continue;
    const digest = await hashFile(original.file);
    const retained = published.get(key(file, digest));
    const source = copies[0];
    const copy = source ?? retained?.file;
    if (!copy) continue;
    const before = source ? regular(root, source)?.info : retained?.info;
    if (!before) continue;
    if (source) {
      const h = createHash('sha256');
      for await (const part of fs.createReadStream(path.join(root, source))) h.update(part);
      // prep appends a final LF when the UTF-8 input had none.
      if (bytes === before.size + 1) h.update('\n');
      if (h.digest('hex') !== digest) continue;
    }
    const token = createHash('sha256')
      .update(JSON.stringify([vault.id, root, file, copy, digest, original.info.ino, original.info.ctimeMs]))
      .digest('hex');
    const current = regular(root, copy);
    if (!unchanged(before, current?.info) || !unchanged(original.info, regular(root, file)?.info)) continue;
    if (selected) {
      const recheck = () => !locked() && unchanged(before, regular(root, copy)?.info);
      if (
        selected.has(token) &&
        recheck() &&
        sweep.remove(root, file, original.info, {
          reason: 'reviewed-duplicate',
          kept: copy,
          hash: digest,
          recheck,
        })
      )
        selected.delete(token);
    } else {
      report.items.push({ token, vault: vault.name, file, copy, bytes });
      report.retained -= bytes;
    }
  }
}
