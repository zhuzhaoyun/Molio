import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { randomUUID } from 'node:crypto';

export type Trigger = 'manual' | 'startup' | 'daily' | 'low-space' | 'run-finished' | 'automatic';
export interface Initiator {
  trigger: Trigger;
  runId?: string;
  // This is the daemon's local login snapshot, not a verified caller identity.
  sessionUserId?: string | null;
  sessionStale?: boolean;
  sessionUnavailable?: boolean;
  peer?: string;
}
export class AuditError extends Error {
  constructor() {
    super('Storage audit unavailable');
  }
}

export function errorCode(err: unknown) {
  const code = (err as NodeJS.ErrnoException)?.code;
  return typeof code === 'string' && /^[A-Z0-9_]+$/.test(code) ? code : 'ERROR';
}

const limit = 64 * 1024 ** 2;
// Read-only check for failures that a separate process (Electron) may encounter.
export function auditBlocked(root: string) {
  try {
    const dir = path.join(root, 'storage-audit');
    const folder = fs.lstatSync(dir, { throwIfNoEntry: false });
    if (!folder) return false;
    if (!folder.isDirectory()) return true;
    return ['daemon.jsonl', 'desktop.jsonl'].some((name) => {
      const info = fs.lstatSync(path.join(dir, name), { throwIfNoEntry: false });
      return !!info && (!info.isFile() || info.nlink !== 1 || info.size >= limit);
    });
  } catch {
    return true;
  }
}

// Kept separate from run logs, diagnostics and the 10-entry UI history.
// Never rotate away evidence. Stop mutations when archival is required.
export class CleanupAudit {
  readonly id = randomUUID();
  readonly directory: string;
  private sequence = 0;
  private pinned?: { key: string; end: number };
  failed = false;
  constructor(
    private root: string,
    private scope: string,
    private actor: Initiator,
  ) {
    this.directory = path.join(root, 'storage-audit');
  }

  write(event: string, fields: Record<string, unknown> = {}) {
    if (this.failed) throw new AuditError();
    try {
      if (!fs.lstatSync(this.root).isDirectory()) throw new AuditError();
      fs.mkdirSync(this.directory, { recursive: true, mode: 0o700 });
      if (!fs.lstatSync(this.directory).isDirectory()) throw new AuditError();
      const file = path.join(this.directory, 'daemon.jsonl');
      const before = fs.lstatSync(file, { throwIfNoEntry: false });
      if (before && (!before.isFile() || before.nlink !== 1)) throw Error();
      if (this.pinned && !before) throw Error();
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
        if (this.pinned && (this.pinned.key !== key || info.size < this.pinned.end)) throw Error();
        // Reject unexpected files or a torn final line. Never rotate evidence
        // mid-operation. Allow room to record the decision already in flight.
        if (info.size >= limit && ['begin', 'intent', 'skipped'].includes(event)) throw Error();
        if (info.size) {
          const lf = Buffer.alloc(1);
          if (fs.readSync(fd, lf, 0, 1, info.size - 1) !== 1 || lf[0] !== 10) throw Error();
          if (!this.pinned) {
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
            id: this.id,
            seq: ++this.sequence,
            event,
            component: 'daemon',
            scope: this.scope,
            ...(this.sequence === 1
              ? {
                  ...this.actor,
                  pid: process.pid,
                  platform: process.platform,
                  osUser: os.userInfo().username,
                  version: process.env.MOLIO_APP_VERSION ?? 'dev',
                }
              : {}),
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
        this.pinned = { key, end };
      } finally {
        fs.closeSync(fd);
      }
    } catch {
      this.failed = true;
      throw new AuditError();
    }
  }
}
