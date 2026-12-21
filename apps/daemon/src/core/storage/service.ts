import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { reclaimDatabase, reusable } from './database.js';
import { getInflight } from '../vault-search.js';
import type { StorageReport } from '@molio/contracts';
import { databaseDataRoot, getKv, getVault, listVaults, setKv, type SqliteDb } from '../db.js';
import type { RunManager } from '../RunManager.js';
import { getVecPreload, VEC_MODEL_FILES } from '../vec-preload.js';
import { DAY, freeBytes, diskBytes, regular, Sweep } from './files.js';
import { sweepLogs } from './logs.js';
import { sweepWiki } from './wiki.js';

const MiB = 1024 ** 2;
const AUTO = 'storage.auto';
const LAST = 'storage.last';
type Runs = Pick<RunManager, 'hasActiveTurn' | 'getRunInfo' | 'onRunFinished'>;

export class StorageCleanupService {
  private readonly dir: string;
  private readonly home: string;
  private readonly desktop = process.env.MOLIO_MAIN_LOG_DIR
    ? path.dirname(process.env.MOLIO_MAIN_LOG_DIR)
    : null;
  private timer?: NodeJS.Timeout;
  private debounce?: NodeJS.Timeout;
  private stopped = false;
  private running?: Promise<void>;
  private preview?: Promise<StorageReport>;
  private lastDaily = 0;

  constructor(
    private db: SqliteDb,
    private runs: Runs,
    home?: string,
  ) {
    this.dir = databaseDataRoot(db);
    this.home =
      home ?? (process.env.MOLIO_DATA_DIR && !this.desktop ? this.dir : path.join(os.homedir(), '.molio'));
  }

  get enabled() {
    return getKv(this.db, AUTO) !== '0';
  }
  set enabled(value: boolean) {
    setKv(this.db, AUTO, value ? '1' : '0');
  }
  private last(): StorageReport['last'] {
    return JSON.parse(getKv(this.db, LAST) ?? 'null');
  }
  private busy = () => this.runs.hasActiveTurn();

  start(interval = 15 * 60_000, cooldown = 5000) {
    if (this.timer || this.stopped) return;
    const trigger = () => {
      if (this.stopped || !this.enabled) return;
      void this.clean(false).catch((e) => console.warn('[storage]', e));
    };
    this.runs.onRunFinished = () => {
      if (this.debounce || this.stopped) return;
      this.debounce = setTimeout(() => {
        this.debounce = undefined;
        trigger();
      }, cooldown);
      this.debounce.unref();
    };
    const check = async () => {
      if (this.stopped || !this.enabled || this.running) return;
      const now = Date.now();
      if (now - this.lastDaily >= DAY) {
        this.lastDaily = now;
        trigger();
        return;
      }
      for (const dir of [this.dir, path.dirname(this.db.name), ...listVaults(this.db).map((v) => v.path)]) {
        if (this.stopped) return;
        const free = await freeBytes(dir);
        if (free !== null && free < 5120 * MiB) {
          trigger();
          return;
        }
      }
    };
    const tick = () => void check().catch((e) => console.warn('[storage]', e));
    this.timer = setInterval(tick, interval);
    this.timer.unref();
    tick();
  }

  stop() {
    this.stopped = true;
    clearTimeout(this.debounce);
    clearInterval(this.timer);
    this.runs.onRunFinished = undefined;
  }

  private async scan(sweep: Sweep) {
    const live = (id: string) => {
      const run = this.runs.getRunInfo(id);
      return !!run && !['succeeded', 'failed', 'canceled'].includes(run.status);
    };
    try {
      await sweepLogs(this.dir, sweep, live);
    } catch {
      sweep.failed++;
    }
    if (!sweep.enabled()) return;
    for (const v of listVaults(this.db)) {
      if (!sweep.enabled()) return;
      try {
        await sweepWiki(
          v.path,
          sweep,
          () => !sweep.enabled() || this.busy() || getVault(this.db, v.id)?.path !== v.path,
        );
      } catch {
        sweep.failed++;
      }
    }
    for (const entry of VEC_MODEL_FILES) {
      try {
        const name = 'models/Xenova/bge-small-zh-v1.5/' + entry.path + '.part';
        const part = regular(this.home, name);
        if (
          part &&
          sweep.now - part.info.mtimeMs > 7 * DAY &&
          getVecPreload().status().state !== 'downloading'
        ) {
          sweep.remove(this.home, name, part.info);
        }
      } catch {
        sweep.failed++;
      }
    }
  }

  clean(manual = true, now = Date.now()): Promise<void> {
    if (this.running) return this.running;
    const sweep = new Sweep(now, () => !this.stopped && this.db.open && (manual || this.enabled));
    if (!sweep.enabled()) return Promise.resolve();
    this.running = this.perform(sweep, manual).finally(() => {
      this.running = undefined;
    });
    return this.running;
  }

  private async perform(sweep: Sweep, manual: boolean) {
    await this.scan(sweep);
    if (!sweep.enabled()) return;
    try {
      const ids = listVaults(this.db).map((v) => v.id);
      await reclaimDatabase(
        this.db,
        sweep,
        manual,
        () =>
          this.busy() || ids.some((id) => getInflight(this.db, id, 'vec') || getInflight(this.db, id, 'fts')),
      );
    } catch (err) {
      console.warn('[storage] database maintenance skipped', err);
      sweep.failed++;
    }
    if (!sweep.enabled()) return;
    const last = this.last();
    if (manual || sweep.bytes || sweep.failed || !last || sweep.now - last.at >= DAY) {
      setKv(
        this.db,
        LAST,
        JSON.stringify({
          at: sweep.now,
          bytes: sweep.bytes,
          total: (last?.total ?? 0) + sweep.bytes,
          failed: sweep.failed,
        }),
      );
    }
    if (sweep.failed) console.warn('[storage] skipped', sweep.failed, 'entries');
  }

  report() {
    return (this.preview ??= this.measure().finally(() => {
      this.preview = undefined;
    }));
  }

  private async measure(): Promise<StorageReport> {
    await this.running;
    const sweep = new Sweep(Date.now(), () => !this.stopped && this.db.open, true);
    await this.scan(sweep);
    const vaults = [];
    for (const { id, name, path: root } of listVaults(this.db)) {
      const work = path.join(root, '.molio');
      const bytes = (await fs.promises.lstat(work).catch(() => null))?.isDirectory()
        ? (await diskBytes(path.join(work, 'wiki-build'))) + (await diskBytes(path.join(work, 'docling')))
        : 0;
      vaults.push({ id, name, path: root, bytes, free: await freeBytes(root) });
    }
    const sum = async (paths: string[]) => (await Promise.all(paths.map(diskBytes))).reduce((a, b) => a + b, 0);
    const runtimes = await sum(
      ['bin', 'node', 'runtimes', 'python', 'venv']
        .map((d) => path.join(this.home, d))
        .concat(path.join(this.dir, 'codex-runtime')),
    );
    return {
      dataDir: path.dirname(this.db.name),
      free: await freeBytes(path.dirname(this.db.name)),
      vaults,
      runtimes,
      models: await diskBytes(path.join(this.home, 'models')),
      logs: await diskBytes(path.join(this.dir, 'runs')),
      database: await sum(['', '-wal', '-shm'].map((s) => this.db.name + s)),
      recovery: this.desktop ? await diskBytes(path.join(this.desktop, 'file-history')) : 0,
      cache: this.desktop
        ? await sum(['Cache', 'Code Cache', 'logs'].map((d) => path.join(this.desktop!, d)))
        : 0,
      reusable: reusable(this.db),
      busy: this.busy(),
      pending: sweep.pending,
      eligible: sweep.bytes,
      skipped: sweep.failed,
      last: this.last(),
      enabled: this.enabled,
    };
  }
}
