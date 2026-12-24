import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';

export const DAY = 86_400_000;
export const UUID = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/;
export const stat = (file: string) => fs.lstatSync(file, { throwIfNoEntry: false });

// Do not follow symlinks, junctions or alternate streams inside an owned root.
// Recheck every component synchronously immediately before unlink.
export function regular(root: string, relative: string) {
  const parts = relative.split('/');
  if (!stat(root)?.isDirectory() || parts.some((p) => !p || /[\\:\x00-\x1f]|[. ]$/.test(p))) return;
  let dir = root;
  for (const part of parts.slice(0, -1)) {
    dir = path.join(dir, part);
    if (!stat(dir)?.isDirectory()) return;
  }
  const file = path.join(dir, parts.at(-1)!);
  const info = stat(file);
  if (info?.isFile() && info.nlink === 1) return { file, info };
}

export async function hashFile(file: string): Promise<string> {
  const hash = createHash('sha256');
  for await (const chunk of fs.createReadStream(file)) hash.update(chunk);
  return hash.digest('hex');
}

export async function diskBytes(root: string): Promise<number> {
  return countBytes(root, false);
}

// Missing optional workspace directories are normal. Permission and drive
// errors must not be presented as an empty library or an empty shared cache.
export async function measuredBytes(root: string): Promise<number> {
  return countBytes(root, true);
}

async function countBytes(root: string, strict: boolean): Promise<number> {
  const missing = (error: NodeJS.ErrnoException) => {
    if (strict && error.code !== 'ENOENT') throw error;
    return undefined;
  };
  const info = await fs.promises.lstat(root).catch(missing);
  if (!info) return 0;
  if (info.isFile()) return info.size;
  if (!info.isDirectory()) return 0;
  let total = 0;
  const stack = [root];
  while (stack.length) {
    const dir = stack.pop()!;
    const entries = await fs.promises.readdir(dir, { withFileTypes: true }).catch(missing);
    for (const e of entries ?? []) {
      const file = path.join(dir, e.name);
      if (e.isDirectory()) stack.push(file);
      else if (e.isFile()) total += (await fs.promises.lstat(file).catch(missing))?.size ?? 0;
    }
  }
  return total;
}

export function unchanged(a: fs.Stats, b?: fs.Stats) {
  return (
    !!b &&
    a.dev === b.dev &&
    a.ino === b.ino &&
    a.size === b.size &&
    a.ctimeMs === b.ctimeMs &&
    a.mtimeMs === b.mtimeMs
  );
}

export class Sweep {
  bytes = 0;
  failed = 0;
  pending = 0;
  constructor(
    readonly now: number,
    readonly enabled: () => boolean,
    readonly preview = false,
    private readonly plan?: Set<string>,
  ) {}

  remove(root: string, relative: string, original: fs.Stats): boolean {
    const next = regular(root, relative);
    if (!next || !this.enabled()) return false;
    const { info, file } = next;
    if (!unchanged(original, info)) return false;
    if (this.plan) {
      const key = createHash('sha256')
        .update(JSON.stringify([file, info.dev, info.ino, info.size, info.ctimeMs, info.mtimeMs]))
        .digest('base64');
      if (this.preview) {
        if (this.plan.size >= 50000) {
          this.failed++;
          return false;
        }
        this.plan.add(key);
      } else if (!this.plan.delete(key)) {
        // A new or replaced file must wait for another explicit preview.
        this.failed++;
        return false;
      }
    }
    if (!this.preview) fs.unlinkSync(file);
    this.bytes += info.size;
    return true;
  }
}

export async function freeBytes(dir: string) {
  try {
    const s = await fs.promises.statfs(dir);
    return s.bavail * s.bsize;
  } catch {
    return null;
  }
}
