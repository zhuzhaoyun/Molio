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
  VaultStorage,
  LegacyScan,
} from '@molio/contracts';
import { databaseDataRoot, getKv, getVault, listVaults, setKv, type SqliteDb } from '../db.js';
import type { RunManager } from '../RunManager.js';
import { getVecPreload, VEC_MODEL_FILES } from '../vec-preload.js';
import {
  DAY,
  freeBytes,
  diskBytes,
  measuredBytes,
  regular,
  stat,
  Sweep,
  unchanged,
  hashFile,
} from './files.js';
import { measureDoclingCache } from '../preload-manager.js';
import { sweepLogs } from './logs.js';
import { scanLegacy } from './legacy.js';
import { sweepWiki } from './wiki.js';
import { auditBlocked, AuditError, CleanupAudit, errorCode, type Initiator, type Trigger } from './audit.js';

const MiB = 1024 ** 2;
const AUTO = 'storage.auto';
const HISTORY = 'storage.history';
const LAST = 'storage.last';
type Runs = Pick<RunManager, 'hasActiveTurn' | 'getRunInfo' | 'onRunFinished'>;
type VaultRef = Pick<VaultStorage, 'id' | 'name' | 'path' | 'eligible'>;
type CleanupPlan = { files: Set<string>; vaults: VaultRef[]; singleVault?: string };

export class StorageCleanupService {
  private readonly dir: string;
  private readonly home: string;
  private readonly desktop = process.env.MOLIO_MAIN_LOG_DIR
    ? path.dirname(process.env.MOLIO_MAIN_LOG_DIR)
    : null;
  private timer?: NodeJS.Timeout;
  private debounce?: NodeJS.Timeout;
  private stopped = false;
  private auditFailed = false;
  private running?: Promise<StorageReport['last']>;
  private preview?: Promise<StorageReport>;
  private scope?: StorageScope | 'legacy';
  private manual = false;
  private legacyPreview?: Promise<LegacyScan>;
  private readonly previews = new Map<string, CleanupPlan & { expires: number; database: boolean }>();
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
    this.configure(value, { trigger: 'manual' });
  }
  configure(value: boolean, actor: Initiator) {
    const audit = new CleanupAudit(this.dir, 'auto-setting', actor);
    try {
      audit.write('begin', { previous: this.enabled, enabled: value });
      setKv(this.db, AUTO, value ? '1' : '0');
      audit.write('completed', { enabled: this.enabled });
      this.auditFailed = false;
    } catch (err) {
      if (!(err instanceof AuditError)) throw err;
      this.auditFailed = true;
      // A full disk or inaccessible log must never prevent an opt-out.
      setKv(this.db, AUTO, '0');
      if (value) throw err;
      console.warn('[storage] automatic cleanup disabled without an audit record');
    }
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
    const trigger = (trigger: Trigger, runId?: string) => {
      if (this.stopped || !this.enabled) return;
      void this.clean(false, Date.now(), 'all', undefined, undefined, { trigger, runId }).catch((e) =>
        console.warn('[storage]', e),
      );
    };
    this.runs.onRunFinished = (id) => {
      if (this.debounce || this.stopped) return;
      this.debounce = setTimeout(() => {
        this.debounce = undefined;
        trigger('run-finished', id);
      }, cooldown);
      this.debounce.unref();
    };
    const check = async () => {
      if (this.stopped || !this.enabled || this.running) return;
      const now = Date.now();
      if (now - this.lastDaily >= DAY) {
        trigger(this.lastDaily ? 'daily' : 'startup');
        this.lastDaily = now;
        return;
      }
      if (await this.pressure()) trigger('low-space');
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

  private async scan(sweep: Sweep, scope: StorageScope = 'all', plan?: CleanupPlan) {
    const breakdown = { logs: 0, wiki: 0, downloads: 0 };
    const vaults: VaultStorage[] = [];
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
    if (!sweep.enabled()) return { breakdown, vaults };
    if (scope === 'all' || scope === 'wiki')
      for (const entry of plan?.vaults ?? listVaults(this.db)) {
        if (!sweep.enabled()) return { breakdown, vaults };
        const { id, name, path: root } = entry;
        sweep.vaultId = id;
        const v: VaultStorage = { id, name, path: root, eligible: 0, bytes: null, free: null };
        vaults.push(v);
        const before = sweep.bytes;
        const failed = sweep.failed;
        const blocked = () => {
          if (!sweep.enabled()) return true;
          if (getVault(this.db, id)?.path !== root) v.reason = 'changed';
          else if (this.busy()) v.reason = 'busy';
          return !!v.reason;
        };
        try {
          if (!stat(root)?.isDirectory()) v.reason = 'unavailable';
          else
            await sweepWiki(root, sweep, blocked, () => {
              v.reason = 'locked';
            });
        } catch {
          v.reason = 'changed';
          sweep.failed++;
        }
        v.eligible = sweep.bytes - before;
        // Revalidation can silently exclude a previously approved file, e.g.
        // a new reference on a published Wiki page. Account for the difference.
        if (('eligible' in entry && v.eligible < entry.eligible) || (sweep.failed > failed && !v.eligible))
          v.reason ??= 'changed';
        if (v.reason) sweep.audit?.write('skipped', { vaultId: id, root, reason: v.reason });
        sweep.vaultId = undefined;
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
            // A filename cannot prove ownership. Only remove bytes already
            // present in the installed model. Preserve an interrupted download.
            const kept = name.slice(0, -5);
            const model = regular(this.home, kept);
            if (!model || model.info.size !== entry.size || !part.info.size || part.info.size > entry.size)
              continue;
            const recheck = () =>
              getVecPreload().status().state !== 'downloading' &&
              unchanged(model.info, regular(this.home, kept)?.info);
            const hash = await hashFile(part.file);
            if (hash !== (await hashFile(model.file, part.info.size)) || !recheck()) continue;
            sweep.remove(this.home, name, part.info, { hash, kept, reason: 'expired-download', recheck });
          }
        } catch {
          sweep.failed++;
        }
      }
    breakdown.downloads = sweep.bytes - breakdown.logs - breakdown.wiki;
    return { breakdown, vaults };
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
      sweep.vaultId = v.id;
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
    plan?: CleanupPlan,
    actor: Initiator = { trigger: manual ? 'manual' : 'automatic' },
  ): Promise<StorageReport['last']> {
    const requested = tokens ? 'legacy' : scope;
    if (this.running) {
      if (!manual || (!tokens && !plan && this.manual && this.scope === requested)) return this.running;
      // A manual category or legacy selection must never be lost behind another sweep.
      return this.running.then(() => this.clean(manual, now, scope, tokens, plan, actor));
    }
    const audit = new CleanupAudit(this.dir, plan?.singleVault ? 'vault' : requested, actor);
    const sweep = new Sweep(
      now,
      () => !audit.failed && !this.stopped && this.db.open && (manual || this.enabled),
      false,
      plan?.files,
      audit,
    );
    if (!sweep.enabled()) return Promise.resolve(null);
    this.scope = requested;
    this.manual = manual;
    this.running = this.perform(sweep, manual, scope, tokens, plan)
      .then(
        (result) => {
          audit.write(result ? 'completed' : 'stopped', {
            bytes: sweep.bytes,
            failed: sweep.failed,
            details: result?.details,
          });
          return result;
        },
        (err) => {
          if (!audit.failed) audit.write('failed', { code: errorCode(err), bytes: sweep.bytes });
          throw err;
        },
      )
      .finally(() => {
        this.auditFailed = audit.failed;
        this.running = undefined;
        this.preview = undefined;
        this.legacyPreview = undefined;
      });
    return this.running;
  }

  private async perform(
    sweep: Sweep,
    manual: boolean,
    scope: StorageScope,
    tokens?: string[],
    plan?: CleanupPlan,
  ) {
    const audit = sweep.audit!;
    audit.write('begin', {
      manual,
      vaultId: plan?.singleVault ? plan.vaults[0]?.id : undefined,
      selected: tokens?.length,
    });
    const details: StorageReceipt['details'] = {};
    const deferred: NonNullable<StorageReceipt['deferred']> = [];
    if (tokens) {
      await this.reviewLegacy(sweep, new Set(tokens));
      details.legacy = sweep.bytes;
    } else {
      const { breakdown, vaults } = await this.scan(sweep, scope, plan);
      Object.assign(details, breakdown);
      for (const { name, reason } of vaults) {
        if (reason) deferred.push({ name, reason });
      }
    }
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
            this.busy() ||
            ids.some((id) => getInflight(this.db, id, 'vec') || getInflight(this.db, id, 'fts')),
        );
      } catch (err) {
        audit.write('failed', { action: 'database', code: errorCode(err) });
        console.warn('[storage] database maintenance skipped', err);
        sweep.failed++;
      }
    if (!sweep.enabled()) return null;
    const last = this.last();
    if (sweep.bytes > fileBytes) details.database = sweep.bytes - fileBytes;
    const receipt = {
      id: audit.id,
      manual,
      vault: plan?.singleVault,
      deferred: deferred.length ? deferred : undefined,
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
  async cleanAndReport(
    scope: StorageScope | 'vault',
    tokens?: string[],
    preview?: string,
    vaultId?: string,
    actor?: Initiator,
  ) {
    const previewPlan = preview ? this.previews.get(preview) : undefined;
    let plan: CleanupPlan | undefined;
    if (!tokens) {
      if (
        !previewPlan ||
        previewPlan.expires <= Date.now() ||
        (scope === 'database' && !previewPlan.database)
      )
        return null;
      if (scope === 'vault') {
        const target = previewPlan.vaults.find((v) => v.id === vaultId);
        if (!target || getVault(this.db, target.id)?.path !== target.path) return null;
        plan = { files: previewPlan.files, vaults: [target], singleVault: target.name };
      } else plan = previewPlan;
      this.previews.delete(preview!);
    }
    const last = await this.clean(true, Date.now(), scope === 'vault' ? 'wiki' : scope, tokens, plan, actor);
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
    const { breakdown, vaults } = await this.scan(sweep);
    for (const v of vaults) {
      if (v.reason === 'unavailable') continue;
      const work = path.join(v.path, '.molio');
      try {
        const dir = stat(work);
        if (!stat(v.path)?.isDirectory() || (dir && !dir.isDirectory())) throw Error('Unavailable workspace');
        v.bytes = dir
          ? (await measuredBytes(path.join(work, 'wiki-build'))) +
            (await measuredBytes(path.join(work, 'docling')))
          : 0;
        v.free = await freeBytes(v.path);
        if (v.free === null && !stat(v.path)?.isDirectory()) throw Error('Disconnected library');
      } catch {
        v.bytes = null;
        v.reason = 'unavailable';
      }
      if (v.reason && v.eligible) {
        breakdown.wiki -= v.eligible;
        sweep.bytes -= v.eligible;
        v.eligible = 0;
      }
    }
    const sum = async (paths: string[]) =>
      (await Promise.all(paths.map(diskBytes))).reduce((a, b) => a + b, 0);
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
      vaults: vaults
        .filter((v) => v.eligible > 0)
        .map(({ id, name, path, eligible }) => ({ id, name, path, eligible })),
      expires: Date.now() + 600000,
      database: idleBytes > 0 && !this.busy(),
    });
    return {
      preview,
      history: this.history(),
      doclingShared: await measureDoclingCache().catch(() => null),
      searchModel: Math.max(
        0,
        (await diskBytes(path.join(this.home, 'models/Xenova/bge-small-zh-v1.5'))) - breakdown.downloads,
      ),
      voiceModel: await diskBytes(path.join(this.home, 'models/voice')),
      breakdown,
      pressure: await this.pressure(),
      dataDir: path.dirname(this.db.name),
      auditDir: path.join(this.dir, 'storage-audit'),
      auditWarning: this.auditFailed || auditBlocked(this.dir),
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
