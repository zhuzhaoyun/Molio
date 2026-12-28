import { desktopAudit, failureCode } from './storage-audit.js';
import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';

async function digest(file, algorithm = 'sha256', encoding = 'hex') {
  const hash = createHash(algorithm);
  for await (const chunk of fs.createReadStream(file)) hash.update(chunk);
  return hash.digest(encoding);
}

// Called only after native confirmation and a clean daemon exit. Never move
// the entire .molio tree, which may contain a user's vault or a Python venv.
export async function moveDatabase(root, parent, context = {}) {
  const pointer = path.join(root, 'database-location.json');
  const config = fs.lstatSync(pointer, { throwIfNoEntry: false });
  if (config && !config.isFile()) throw Error('数据库位置配置无效');
  const previous = config ? JSON.parse(fs.readFileSync(pointer, 'utf8')).dir : root;
  if (
    config &&
    (!path.isAbsolute(previous) ||
      path.basename(previous) !== 'Molio-Database' ||
      !fs.lstatSync(previous).isDirectory())
  )
    throw Error('数据库位置配置无效');
  const from = path.join(previous, 'app.sqlite');
  const before = fs.lstatSync(from);
  if (!before.isFile() || before.nlink !== 1 || !before.size) throw Error('数据库不可用');
  const sidecars = () => ['-wal', '-shm', '-journal'].some((s) => fs.existsSync(from + s));
  if (sidecars()) throw Error('数据库仍在使用，请稍后重试。');
  const dir = path.join(fs.realpathSync(parent), 'Molio-Database');
  const registry = path.join(root, 'vaults.json');
  if (fs.existsSync(registry)) {
    for (const vault of JSON.parse(fs.readFileSync(registry, 'utf8')).vaults) {
      const source = fs.existsSync(vault.path) ? fs.realpathSync(vault.path) : path.resolve(vault.path);
      const rel = path.relative(source, dir);
      if (!path.isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + path.sep)) {
        throw Error('请在知识库之外选择存放数据库的位置。');
      }
    }
  }
  const file = path.join(dir, 'app.sqlite');
  const audit = desktopAudit(root, 'manual', 'database-move', context);
  const details = { file: from, kept: file, bytes: before.size };
  audit('intent', { action: 'copy-database', ...details });
  fs.mkdirSync(dir, { mode: 0o700 }); // destination must be entirely new
  const temp = pointer + '.' + randomUUID();
  let copied, staged, verified;
  try {
    await fs.promises.copyFile(from, file, fs.constants.COPYFILE_EXCL);
    copied = fs.lstatSync(file);
    const handle = await fs.promises.open(file, 'r+');
    try {
      await handle.sync();
    } finally {
      await handle.close();
    }
    const hash = await digest(file);
    if (hash !== (await digest(from))) throw Error('数据库副本校验失败，已保留原件。');
    verified = { ...details, hash };
    audit('verified', verified);
    audit('intent', { action: 'switch-database', ...verified });
    if (sidecars() || !matches(from, before) || !matches(file, copied))
      throw Error('数据库已变化，已保留原件。');
    fs.writeFileSync(temp, JSON.stringify({ dir }), { flag: 'wx', mode: 0o600, flush: true });
    staged = fs.lstatSync(temp);
    fs.renameSync(temp, pointer);
  } catch (err) {
    // Never recursively remove a destination selected by the user. Only
    // roll back files created here while their identities remain unchanged.
    audit('failed', { action: 'copy-or-switch', code: failureCode(err) });
    for (const [target, info] of [
      [temp, staged],
      [file, copied],
    ]) {
      if (!info) continue;
      audit('intent', { action: 'rollback-copy', file: target });
      if (!matches(target, info)) {
        audit('skipped', { reason: 'changed', file: target });
        continue;
      }
      fs.unlinkSync(target);
      audit('deleted', { file: target });
    }
    audit('intent', { action: 'rmdir-empty', file: dir });
    try {
      fs.rmdirSync(dir);
      audit('deleted', { file: dir });
    } catch (e) {
      audit('skipped', { file: dir, code: failureCode(e) });
    }
    throw err;
  }
  // After publishing the pointer, never roll back the authoritative copy.
  try {
    audit('switched', verified);
    audit('intent', { action: 'remove-previous-database', ...verified });
    if (
      sidecars() ||
      !matches(from, before) ||
      !matches(file, copied) ||
      JSON.parse(fs.readFileSync(pointer, 'utf8')).dir !== dir
    ) {
      audit('skipped', { file: from, reason: 'changed' });
      return false;
    }
    try {
      fs.unlinkSync(from);
    } catch (err) {
      audit('failed', { file: from, code: failureCode(err) });
      return false;
    }
    audit('deleted', verified);
    audit('completed');
    return true;
  } catch (err) {
    throw Object.assign(
      new Error('数据库已切换到新位置。原库清理或审计记录未完成，请核对两处文件和日志。', { cause: err }),
      { databaseSwitched: true },
    );
  }
}

// Read the local session at confirmation time, even when monitoring is disabled.
// Never accept an account identifier from the renderer or reuse a stale poll.
async function sessionSnapshot(base) {
  try {
    const response = await fetch(base + '/api/auth/status', {
      signal: AbortSignal.timeout(2500),
      redirect: 'error',
    });
    if (response.ok) {
      const status = await response.json();
      if (status.loggedIn === true && typeof status.user?.id === 'string')
        return { sessionUserId: status.user.id, sessionStale: status.stale === true };
      if (status.loggedIn === false) return { sessionUserId: null };
    }
  } catch {
    /* Offline: do not attribute this action to a previous account. */
  }
  return { sessionUserId: null, sessionUnavailable: true };
}

export function registerDatabaseMove({ app, ipcMain, dialog, BrowserWindow, appWindows, base, stop, root }) {
  let moving = false;
  ipcMain.handle('storage:move', async (event) => {
    const win = BrowserWindow.fromWebContents(event.sender);
    if (
      !app.isPackaged ||
      !win ||
      !appWindows.has(win) ||
      !event.senderFrame ||
      event.senderFrame !== event.sender.mainFrame ||
      new URL(event.senderFrame.url).origin !== base ||
      moving
    )
      return;
    moving = true;
    let restarting = false;
    try {
      const choice = await dialog.showOpenDialog(win, {
        properties: ['openDirectory', 'createDirectory'],
        title: '选择数据库存放位置',
      });
      const parent = choice.filePaths[0];
      if (choice.canceled || !parent) return;
      const target = path.join(parent, 'Molio-Database');
      if (fs.existsSync(target)) throw Error('目标目录已存在，请选择其他位置。');
      const answer = await dialog.showMessageBox(win, {
        type: 'warning',
        title: '迁移数据库',
        message: '迁移对话及索引数据库并重启 Molio？',
        detail: `请先保存工作。校验副本后会移除原数据库。知识库、模型、日志和配置留在原处。请使用始终连接的本地磁盘。\n\n${target}`,
        buttons: ['取消', '迁移并重启'],
        defaultId: 0,
        cancelId: 0,
      });
      if (answer.response !== 1) return;
      const res = await fetch(base + '/api/health');
      if (!res.ok || (await res.json()).activeRuns !== 0) throw Error('请等待运行中的任务完成。');
      const context = { version: app.getVersion(), windowId: win.id, ...(await sessionSnapshot(base)) };
      restarting = true;
      await stop();
      if (!(await moveDatabase(root, parent, context)))
        dialog.showErrorBox('迁移完成', '原数据库未通过删除前检查，已保留原副本。');
    } catch (e) {
      dialog.showErrorBox(
        e.databaseSwitched ? '数据库已迁移，请核对' : '未完成迁移',
        e.message === 'STORAGE_AUDIT_UNAVAILABLE'
          ? '无法写入审计日志，已停止迁移。请检查数据目录和本机剩余空间。'
          : e.message,
      );
    } finally {
      moving = false;
      if (restarting) {
        app.relaunch();
        app.quit();
      }
    }
  });
}

// Verify both the updater's metadata and the actual package. Unknown or
// replaced files are never treated as disposable by name alone.
function matches(file, stat) {
  const current = fs.lstatSync(file, { throwIfNoEntry: false });
  return (
    current?.isFile() &&
    current.nlink === 1 &&
    current.dev === stat.dev &&
    current.ino === stat.ino &&
    current.size === stat.size &&
    current.ctimeMs === stat.ctimeMs &&
    current.mtimeMs === stat.mtimeMs
  );
}

export async function installedUpdate(local, version, audit) {
  if (!local || !/^[0-9]+\.[0-9]+\.[0-9]+(?:-[a-z]+\.\d+)?$/.test(version)) return;
  const filename = 'Molio-Setup-' + version + '-windows.exe';
  for (const name of ['@moliodesktop-updater', 'molio-updater']) {
    const root = path.join(local, name);
    const pending = path.join(root, 'pending');
    const file = path.join(pending, filename);
    const dirsOk = () =>
      [local, root, pending].every((d) => fs.lstatSync(d, { throwIfNoEntry: false })?.isDirectory());
    if (!dirsOk()) continue;
    const meta = path.join(pending, 'update-info.json');
    const original = fs.lstatSync(file, { throwIfNoEntry: false });
    const metadata = fs.lstatSync(meta, { throwIfNoEntry: false });
    if (
      !original?.isFile() ||
      original.nlink !== 1 ||
      !metadata?.isFile() ||
      metadata.nlink !== 1 ||
      metadata.size > 65536
    )
      continue;
    audit ??= desktopAudit(local, 'automatic', 'updates', { version });
    const info = JSON.parse(fs.readFileSync(meta, 'utf8'));
    if (
      info.fileName !== filename ||
      typeof info.sha512 !== 'string' ||
      !original.size ||
      (await digest(file, 'sha512', 'base64')) !== info.sha512
    ) {
      audit('skipped', { file, reason: 'unverified-installer' });
      continue;
    }
    const details = { action: 'remove-installed-update', file, bytes: original.size, sha512: info.sha512 };
    audit('intent', details);
    try {
      if (!dirsOk() || !matches(file, original) || !matches(meta, metadata)) {
        audit('skipped', { file, reason: 'changed' });
        continue;
      }
      fs.unlinkSync(file);
    } catch (err) {
      audit('failed', { file, code: failureCode(err) });
      throw err;
    }
    audit('deleted', details);
  }
}

const clearing = new WeakSet();
async function clearCache(session, audit, automatic) {
  if (clearing.has(session)) {
    audit('skipped', { action: 'clear-http-cache', reason: 'already-clearing' });
    return 0;
  }
  clearing.add(session);
  try {
    return await measureAndClear(session, audit, automatic);
  } finally {
    clearing.delete(session);
  }
}

async function measureAndClear(session, audit, automatic) {
  const action = 'clear-http-cache';
  const before = await session.getCacheSize();
  if (automatic && before <= 256 * 1024 ** 2) {
    audit('skipped', { action, before, reason: 'below-limit' });
    return 0;
  }
  audit('intent', { action, before });
  try {
    await session.clearCache();
  } catch (err) {
    audit('failed', { action, code: failureCode(err) });
    throw err;
  }
  // A measurement failure after clearCache must not be reported as a failed deletion.
  const after = await session.getCacheSize().catch(() => null);
  const bytes = after === null ? null : Math.max(0, before - after);
  audit('cleared', { action, before, after, bytes });
  if (after === null) throw Error('Cache size unavailable');
  return bytes;
}

export function scheduleMaintenance({ base, prune, version, session, log, auditRoot }) {
  const run = async (trigger) => {
    const res = await fetch(base + '/api/storage/auto', { signal: AbortSignal.timeout(5000) });
    if (!res.ok || (await res.json()).enabled !== true) return;
    const audit = desktopAudit(auditRoot, trigger, 'maintenance', { version });
    const jobs = [
      ['recovery', () => prune(audit)],
      ['http-cache', () => clearCache(session, audit, true)],
    ];
    if (process.platform === 'win32')
      jobs.push(['updates', () => installedUpdate(process.env.LOCALAPPDATA, version, audit)]);
    let failed = 0;
    for (const [action, job] of jobs) {
      try {
        await job();
      } catch (err) {
        audit('failed', { action, code: failureCode(err) });
        failed++;
        log('warn', 'storage', err.message);
      }
    }
    audit('completed', { failed });
  };
  const tick = (trigger) => void run(trigger).catch((e) => log('warn', 'storage', e.message));
  setTimeout(() => tick('startup'), 30_000).unref();
  setInterval(() => tick('daily'), 86_400_000).unref();
}

// Session cache operations are restricted to the app's own top-level frames.
// No caller-supplied files or user-data directories cross this boundary.
export function registerStorageActions({
  ipcMain,
  BrowserWindow,
  appWindows,
  base,
  session,
  showHistory,
  auditRoot,
  version,
}) {
  ipcMain.handle('storage:desktop', async (event, action, relatedId) => {
    const win = BrowserWindow.fromWebContents(event.sender);
    if (
      !win ||
      !appWindows.has(win) ||
      !event.senderFrame ||
      event.senderFrame !== event.sender.mainFrame ||
      new URL(event.senderFrame.url).origin !== base
    )
      throw Error('Invalid storage sender');
    if (action === 'history') return showHistory(win);
    if (action === 'size') return session.getCacheSize();
    if (action !== 'clear') throw Error('Invalid storage action');
    const audit = desktopAudit(auditRoot, 'manual', 'http-cache', {
      version,
      windowId: win.id,
      ...(await sessionSnapshot(base)),
      relatedId:
        typeof relatedId === 'string' && /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(relatedId)
          ? relatedId
          : undefined,
    });
    try {
      const bytes = await clearCache(session, audit, false);
      audit('completed', { bytes });
      return bytes;
    } catch (err) {
      audit('failed', { code: failureCode(err) });
      throw err;
    }
  });
}
