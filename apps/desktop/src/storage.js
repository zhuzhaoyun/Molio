import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';

async function digest(file) {
  const hash = createHash('sha256');
  for await (const chunk of fs.createReadStream(file)) hash.update(chunk);
  return hash.digest('hex');
}

// Called only after native confirmation and a clean daemon exit. Never move
// the entire .molio tree, which may contain a user's vault or a Python venv.
export async function moveDatabase(root, parent) {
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
  fs.mkdirSync(dir, { mode: 0o700 }); // destination must be entirely new
  const file = path.join(dir, 'app.sqlite');
  const temp = pointer + '.' + randomUUID();
  let copied = false,
    staged = false;
  try {
    await fs.promises.copyFile(from, file, fs.constants.COPYFILE_EXCL);
    copied = true;
    const handle = await fs.promises.open(file, 'r+');
    try {
      await handle.sync();
    } finally {
      await handle.close();
    }
    if ((await digest(file)) !== (await digest(from))) throw Error('数据库副本校验失败，已保留原件。');
    const after = fs.lstatSync(from);
    if (sidecars() || before.ino !== after.ino || before.ctimeMs !== after.ctimeMs)
      throw Error('数据库已变化，已保留原件。');
    fs.writeFileSync(temp, JSON.stringify({ dir }), { flag: 'wx', mode: 0o600, flush: true });
    staged = true;
    fs.renameSync(temp, pointer);
  } catch (err) {
    // Never recursively remove a destination selected by the user.
    if (staged) await fs.promises.unlink(temp).catch(() => {});
    if (copied) await fs.promises.unlink(file).catch(() => {});
    await fs.promises.rmdir(dir).catch(() => {});
    throw err;
  }
  try {
    fs.unlinkSync(from);
  } catch {
    return false;
  } // verified copy is now authoritative
  return true;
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
      restarting = true;
      await stop();
      if (!(await moveDatabase(root, parent)))
        dialog.showErrorBox('迁移完成', '原数据库仍被占用，保留了原副本。');
    } catch (e) {
      dialog.showErrorBox('未完成迁移', e.message);
    } finally {
      moving = false;
      if (restarting) {
        app.relaunch();
        app.quit();
      }
    }
  });
}

// Only remove the exact installer for the version already running. A pending
// newer version or rollback package must remain available to electron-updater.
export async function installedUpdate(local, version) {
  if (!local || !/^[0-9]+\.[0-9]+\.[0-9]+(?:-[a-z]+\.\d+)?$/.test(version)) return;
  const filename = 'Molio-Setup-' + version + '-windows.exe';
  for (const name of ['@moliodesktop-updater', 'molio-updater']) {
    const root = path.join(local, name);
    const pending = path.join(root, 'pending');
    const file = path.join(pending, filename);
    if (![root, pending].every((d) => fs.lstatSync(d, { throwIfNoEntry: false })?.isDirectory())) continue;
    if (!fs.lstatSync(file, { throwIfNoEntry: false })?.isFile()) continue;
    const meta = path.join(pending, 'update-info.json');
    if (!fs.lstatSync(meta, { throwIfNoEntry: false })?.isFile()) continue;
    const info = JSON.parse(fs.readFileSync(meta, 'utf8'));
    if (info.fileName !== filename) continue;
    await fs.promises.unlink(file);
  }
}

export function scheduleMaintenance({ base, prune, version, session, log }) {
  const run = async () => {
    const res = await fetch(base + '/api/storage/auto', { signal: AbortSignal.timeout(5000) });
    if (!res.ok || (await res.json()).enabled !== true) return;
    const jobs = [
      prune(),
      (async () => {
        if ((await session.getCacheSize()) > 256 * 1024 ** 2) await session.clearCache();
      })(),
    ];
    if (process.platform === 'win32') jobs.push(installedUpdate(process.env.LOCALAPPDATA, version));
    for (const r of await Promise.allSettled(jobs)) {
      if (r.status === 'rejected') log('warn', 'storage', r.reason?.message);
    }
  };
  const tick = () => void run().catch((e) => log('warn', 'storage', e.message));
  setTimeout(tick, 30_000).unref();
  setInterval(tick, 86_400_000).unref();
}

// Session cache operations are restricted to the app's own top-level frames.
// No caller-supplied files or user-data directories cross this boundary.
export function registerStorageActions({ ipcMain, BrowserWindow, appWindows, base, session, showHistory }) {
  let clearing;
  ipcMain.handle('storage:desktop', async (event, action) => {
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
    return (clearing ??= (async () => {
      const before = await session.getCacheSize();
      await session.clearCache();
      return Math.max(0, before - (await session.getCacheSize()));
    })().finally(() => {
      clearing = undefined;
    }));
  });
}
