import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { reclaimDatabase, reusable } from './database.js';
import { getInflight } from '../vault-search.js';
import type {
  StorageReceipt,
  StorageReport,
  StoragePressure,
  StorageScope,
  LegacyScan,
} from '@molio/contracts';
import { databaseDataRoot, getKv, getVault, listVaults, setKv, type SqliteDb } from '../db.js';
import type { RunManager } from '../RunManager.js';
import { getVecPreload, VEC_MODEL_FILES } from '../vec-preload.js';
import { DAY, freeBytes, diskBytes, regular, Sweep } from './files.js';
import { sweepLogs } from './logs.js';
import { scanLegacy } from './legacy.js';
import { sweepWiki } from './wiki.js';

const MiB = 1024 ** 2;
const AUTO = 'storage.auto';
const HISTORY = 'storage.history';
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
  private running?: Promise<StorageReport['last']>;
  private preview?: Promise<StorageReport>;
  private scope?: StorageScope | 'legacy';
  private manual = false;
  private legacyPreview?: Promise<LegacyScan>;
  private readonly previews = new Map<string, { expires: number; files: Set<string>; database: boolean }>();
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
  private history(): StorageReceipt[] {
    return JSON.parse(getKv(this.db, HISTORY) ?? '[]');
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
      if (await this.pressure()) trigger();
    };
    const tick = () => void check().catch((e) => console.warn('[storage]', e));
    this.timer = setInterval(tick, interval);
    this.timer.unref();
    tick();
  }

  stop() {
    this.stopped = true;
    this.previews.clear();
    clearTimeout(this.debounce);
    clearInterval(this.timer);
    this.runs.onRunFinished = undefined;
  }

  async pressure(): Promise<StoragePressure | null> {
    const paths = new Set([
      this.dir,
      this.home,
      path.dirname(this.db.name),
      ...listVaults(this.db).map((v) => v.path),
    ]);
    if (this.desktop) paths.add(this.desktop);
    let lowest: StoragePressure | null = null;
    for (const path of paths) {
      if (this.stopped) break;
      const free = await freeBytes(path);
      if (free !== null && free < 5120 * MiB && (!lowest || free < lowest.free)) lowest = { path, free };
    }
    return lowest;
  }

  private async scan(sweep: Sweep, scope: StorageScope = 'all') {
    const breakdown = { logs: 0, wiki: 0, downloads: 0 };
    const live = (id: string) => {
      const run = this.runs.getRunInfo(id);
      return !!run && !['succeeded', 'failed', 'canceled'].includes(run.status);
    };
    try {
      if (scope === 'all' || scope === 'logs') await sweepLogs(this.dir, sweep, live);
    } catch {
      sweep.failed++;
    }
    breakdown.logs = sweep.bytes;
    if (!sweep.enabled()) return breakdown;
    if (scope === 'all' || scope === 'wiki')
      for (const v of listVaults(this.db)) {
        if (!sweep.enabled()) return breakdown;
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
    breakdown.wiki = sweep.bytes - breakdown.logs;
    if (scope === 'all' || scope === 'downloads')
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
    breakdown.downloads = sweep.bytes - breakdown.logs - breakdown.wiki;
    return breakdown;
  }

  legacy() {
    return (this.legacyPreview ??= this.reviewLegacy(
      new Sweep(Date.now(), () => !this.stopped && this.db.open, true),
    ).finally(() => {
      this.legacyPreview = undefined;
    }));
  }

  private async reviewLegacy(sweep: Sweep, selected?: Set<string>): Promise<LegacyScan> {
    const result: LegacyScan = { items: [], blocked: 0, retained: 0, failed: 0 };
    for (const v of listVaults(this.db)) {
      if (!sweep.enabled()) break;
      const busy = () => !sweep.enabled() || this.busy() || getVault(this.db, v.id)?.path !== v.path;
      try {
        await scanLegacy(v, busy, result, sweep, selected);
      } catch {
        result.failed++;
      }
    }
    if (selected) sweep.failed += selected.size + result.failed;
    return result;
  }

  clean(
    manual = true,
    now = Date.now(),
    scope: StorageScope = 'all',
    tokens?: string[],
    plan?: Set<string>,
  ): Promise<StorageReport['last']> {
    const requested = tokens ? 'legacy' : scope;
    if (this.running) {
      if (!manual || (!tokens && !plan && this.manual && this.scope === requested)) return this.running;
      // A manual category or legacy selection must never be lost behind another sweep.
      return this.running.then(() => this.clean(manual, now, scope, tokens, plan));
    }
    const sweep = new Sweep(now, () => !this.stopped && this.db.open && (manual || this.enabled), false, plan);
    if (!sweep.enabled()) return Promise.resolve(null);
    this.scope = requested;
    this.manual = manual;
    this.running = this.perform(sweep, manual, scope, tokens).finally(() => {
      this.running = undefined;
      this.preview = undefined;
      this.legacyPreview = undefined;
    });
    return this.running;
  }

  private async perform(sweep: Sweep, manual: boolean, scope: StorageScope, tokens?: string[]) {
    const details: StorageReceipt['details'] = {};
    if (tokens) {
      await this.reviewLegacy(sweep, new Set(tokens));
      details.legacy = sweep.bytes;
    } else Object.assign(details, await this.scan(sweep, scope));
    const fileBytes = sweep.bytes;
    if (!sweep.enabled()) return null;
    if (!tokens && ((!manual && scope === 'all') || scope === 'database'))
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
    if (!sweep.enabled()) return null;
    const last = this.last();
    if (sweep.bytes > fileBytes) details.database = sweep.bytes - fileBytes;
    const receipt = {
      id: randomUUID(),
      manual,
      details,
      at: sweep.now,
      bytes: sweep.bytes,
      total: (last?.total ?? 0) + sweep.bytes,
      failed: sweep.failed,
    };
    if (manual || sweep.bytes || sweep.failed || !last || sweep.now - last.at >= DAY) {
      setKv(this.db, LAST, JSON.stringify(receipt));
      if (manual || sweep.bytes || sweep.failed)
        setKv(this.db, HISTORY, JSON.stringify([receipt, ...this.history()].slice(0, 10)));
    }
    if (sweep.failed) console.warn('[storage] skipped', sweep.failed, 'entries');
    return receipt;
  }

  // A second window can finish a different category during the post-clean scan.
  // Keep this request's own result even if the persisted last entry has changed.
  async cleanAndReport(scope: StorageScope, tokens?: string[], preview?: string) {
    const plan = preview ? this.previews.get(preview) : undefined;
    if (!tokens) {
      if (!plan || plan.expires <= Date.now() || (scope === 'database' && !plan.database)) return null;
      this.previews.delete(preview!);
    }
    const last = await this.clean(true, Date.now(), scope, tokens, plan?.files);
    return { ...(await this.report()), last };
  }

  report() {
    return (this.preview ??= this.measure().finally(() => {
      this.preview = undefined;
    }));
  }

  private async measure(): Promise<StorageReport> {
    await this.running;
    const files = new Set<string>();
    const sweep = new Sweep(Date.now(), () => !this.stopped && this.db.open, true, files);
    const breakdown = await this.scan(sweep);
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
    const preview = randomUUID();
    const idleBytes = reusable(this.db);
    for (const [id, entry] of this.previews) {
      if (entry.expires <= Date.now() || this.previews.size >= 4) this.previews.delete(id);
    }
    this.previews.set(preview, {
      files,
      expires: Date.now() + 600000,
      database: idleBytes > 0 && !this.busy(),
    });
    return {
      preview,
      history: this.history(),
      searchModel: Math.max(
        0,
        (await diskBytes(path.join(this.home, 'models/Xenova/bge-small-zh-v1.5'))) - breakdown.downloads,
      ),
      voiceModel: await diskBytes(path.join(this.home, 'models/voice')),
      breakdown,
      pressure: await this.pressure(),
      dataDir: path.dirname(this.db.name),
      free: await freeBytes(path.dirname(this.db.name)),
      vaults,
      runtimes,
      models: Math.max(0, (await diskBytes(path.join(this.home, 'models'))) - breakdown.downloads),
      logs: await diskBytes(path.join(this.dir, 'runs')),
      database: await sum(['', '-wal', '-shm'].map((s) => this.db.name + s)),
      recovery: this.desktop ? await diskBytes(path.join(this.desktop, 'file-history')) : 0,
      cache: this.desktop ? await sum(['Code Cache', 'logs'].map((d) => path.join(this.desktop!, d))) : 0,
      reusable: idleBytes,
      busy: this.busy(),
      pending: sweep.pending,
      eligible: sweep.bytes,
      skipped: sweep.failed,
      last: this.last(),
      enabled: this.enabled,
    };
  }
}
