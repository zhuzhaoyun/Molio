import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { LOG_BUDGET } from '../run-log-budget.js';
import { DAY, UUID, regular, stat, unchanged, type Sweep } from './files.js';
import { errorCode } from './audit.js';

// Verify the entire stream, including the final newline. A single valid header
// cannot justify removing an appended note or a file from another application.
async function diagnostic(file: string, info: fs.Stats) {
  if (!info.size) return;
  const fd = await fs.promises.open(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
  try {
    if (!unchanged(info, await fd.stat())) return;
    const hash = createHash('sha256');
    const buffer = Buffer.alloc(Math.min(info.size, 64 * 1024));
    const decoder = new TextDecoder('utf-8', { fatal: true });
    let tail = '',
      id = 0,
      remaining = info.size;
    while (remaining > 0) {
      const { bytesRead } = await fd.read(buffer, 0, Math.min(buffer.length, remaining));
      if (!bytesRead) return;
      remaining -= bytesRead;
      const chunk = buffer.subarray(0, bytesRead);
      hash.update(chunk);
      const lines = (tail + decoder.decode(chunk, { stream: remaining > 0 })).split('\n');
      tail = lines.pop()!;
      if (tail.length > 32768) return;
      for (const line of lines) {
        const row = JSON.parse(line);
        if (
          row?.id !== ++id ||
          typeof row.event !== 'string' ||
          !Number.isSafeInteger(row.timestamp) ||
          (row.data?.type !== row.event && !Number.isSafeInteger(row.data?.omittedBytes))
        )
          return;
      }
    }
    if (!tail && id && unchanged(info, await fd.stat())) return hash.digest('hex');
  } catch {
    return;
  } finally {
    await fd.close();
  }
}

export async function sweepLogs(
  root: string,
  sweep: Sweep,
  active: (id: string) => boolean,
  budget = LOG_BUDGET,
) {
  const dir = path.join(root, 'runs');
  if (!stat(root)?.isDirectory() || !stat(dir)?.isDirectory()) return;
  const files = [];
  let total = 0;
  for (const id of await fs.promises.readdir(dir)) {
    if (!UUID.test(id)) continue;
    try {
      const file = 'runs/' + id + '/events.jsonl';
      const item = regular(root, file);
      if (!item) continue;
      total += item.info.size;
      if (!active(id)) files.push({ id, file, info: item.info });
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT') sweep.failed++;
    }
  }
  files.sort((a, b) => a.info.mtimeMs - b.info.mtimeMs);
  const verified = [];
  for (const entry of files) {
    if (!sweep.enabled()) return;
    const { file, info } = entry;
    const expired = sweep.now - info.mtimeMs > 7 * DAY;
    if (total <= budget && !expired) break;
    try {
      const item = regular(root, file);
      const hash = item && unchanged(info, item.info) ? await diagnostic(item.file, info) : undefined;
      if (hash) {
        verified.push({ ...entry, hash, expired });
        continue;
      }
      sweep.audit?.write('skipped', { file: path.join(root, file), reason: 'unrecognized-log' });
    } catch {
      sweep.failed++;
    }
    total -= info.size;
  }
  for (const { id, file, info, hash, expired } of verified) {
    if (!sweep.enabled() || (total <= budget && !expired)) return;
    try {
      const folder = path.join(dir, id);
      const before = stat(folder);
      if (!before?.isDirectory()) continue;
      if (
        active(id) ||
        !sweep.remove(root, file, info, {
          hash,
          reason: expired ? 'log-age' : 'log-budget',
          recheck: () => !active(id),
        })
      )
        continue;
      total -= info.size;
      if (sweep.preview || !sweep.enabled()) continue;
      const current = stat(folder);
      if (
        !current?.isDirectory() ||
        current.ino !== before.ino ||
        current.dev !== before.dev ||
        fs.readdirSync(folder).length
      )
        continue;
      sweep.audit?.write('intent', { action: 'rmdir-empty', file: folder });
      try {
        if (active(id) || !unchanged(current, stat(folder))) throw Error('changed');
        fs.rmdirSync(folder);
        sweep.audit?.write('deleted', { action: 'rmdir-empty', file: folder });
      } catch (e) {
        sweep.audit?.write('skipped', { file: folder, code: errorCode(e) });
      }
    } catch {
      sweep.failed++;
    }
  }
}
