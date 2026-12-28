// The Electron main process must be able to write evidence with the daemon
// stopped (e.g. database migration). No IPC endpoint accepts paths or log text.
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { randomUUID } from 'node:crypto';

export function desktopAudit(root, trigger, scope, context = {}) {
  const id = randomUUID();
  let seq = 0,
    pinned;
  let stopped = false;
  const write = (event, fields = {}) => {
    if (stopped) throw Error('STORAGE_AUDIT_UNAVAILABLE');
    try {
      const dir = path.join(root, 'storage-audit');
      if (!fs.lstatSync(root).isDirectory()) throw Error();
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      if (!fs.lstatSync(dir).isDirectory()) throw Error();
      const file = path.join(dir, 'desktop.jsonl');
      const before = fs.lstatSync(file, { throwIfNoEntry: false });
      if (before && (!before.isFile() || before.nlink !== 1)) throw Error();
      if (pinned && !before) throw Error();
      const flags = fs.constants.O_RDWR | fs.constants.O_APPEND | (fs.constants.O_NOFOLLOW ?? 0);
      const fd = fs.openSync(
        file,
        before ? flags : flags | fs.constants.O_CREAT | fs.constants.O_EXCL,
        0o600,
      );
      try {
        const info = fs.fstatSync(fd);
        const key = String(info.dev) + ':' + info.ino;
        if (
          !info.isFile() ||
          info.nlink !== 1 ||
          (before && (before.dev !== info.dev || before.ino !== info.ino))
        )
          throw Error();
        if (pinned && (pinned.key !== key || info.size < pinned.end)) throw Error();
        // Reject unexpected files or a torn final line. Never rotate evidence
        // mid-operation. Allow room to record the decision already in flight.
        if (info.size >= 64 * 1024 ** 2 && ['begin', 'intent', 'skipped'].includes(event)) throw Error();
        if (info.size) {
          const lf = Buffer.alloc(1);
          if (fs.readSync(fd, lf, 0, 1, info.size - 1) !== 1 || lf[0] !== 10) throw Error();
          if (!pinned) {
            const tag = Buffer.from('{"schema":"molio-cleanup/1",');
            const head = Buffer.alloc(tag.length);
            if (fs.readSync(fd, head, 0, tag.length, 0) !== tag.length || !head.equals(tag)) throw Error();
          }
        }
        const line =
          JSON.stringify({
            schema: 'molio-cleanup/1',
            ...fields,
            at: new Date().toISOString(),
            id,
            seq: ++seq,
            component: 'desktop',
            scope,
            event,
          }) + '\n';
        fs.writeFileSync(fd, line);
        fs.fsyncSync(fd);
        const end = info.size + Buffer.byteLength(line);
        const after = fs.lstatSync(file);
        if (
          !after.isFile() ||
          after.nlink !== 1 ||
          after.dev !== info.dev ||
          after.ino !== info.ino ||
          after.size < end
        )
          throw Error();
        pinned = { key, end };
      } finally {
        fs.closeSync(fd);
      }
    } catch {
      stopped = true;
      throw Error('STORAGE_AUDIT_UNAVAILABLE');
    }
  };
  write('begin', {
    trigger,
    ...context,
    platform: process.platform,
    pid: process.pid,
    osUser: os.userInfo().username,
  });
  return write;
}

export function failureCode(error) {
  return typeof error?.code === 'string' && /^[A-Z0-9_]+$/.test(error.code) ? error.code : 'ERROR';
}
