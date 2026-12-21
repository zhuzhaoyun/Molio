import fs from 'node:fs';
import path from 'node:path';
import { LOG_BUDGET } from '../run-log-budget.js';
import { DAY, UUID, regular, stat, type Sweep } from './files.js';

export async function sweepLogs(
  root: string,
  sweep: Sweep,
  active: (id: string) => boolean,
  budget = LOG_BUDGET,
) {
  const dir = path.join(root, 'runs');
  if (!stat(dir)?.isDirectory()) return;
  const files = [];
  let total = 0;
  for (const id of await fs.promises.readdir(dir)) {
    if (!UUID.test(id)) continue;
    try {
      const file = id + '/events.jsonl';
      const info = await fs.promises.lstat(path.join(dir, file));
      if (!info.isFile() || !regular(dir, file)) continue;
      total += info.size;
      if (!active(id)) files.push({ id, file, info });
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT') sweep.failed++;
    }
  }
  files.sort((a, b) => a.info.mtimeMs - b.info.mtimeMs);
  for (const { id, file, info } of files) {
    if (total <= budget && sweep.now - info.mtimeMs <= 7 * DAY) break;
    try {
      if (active(id) || !sweep.remove(dir, file, info)) continue;
      total -= info.size;
      if (!sweep.preview) await fs.promises.rmdir(path.join(dir, id)).catch(() => {});
    } catch {
      sweep.failed++;
    }
  }
}
