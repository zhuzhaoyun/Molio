import path from 'node:path';
import { mkdirSync, rmdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { FileReview } from './file-review.js';

const verbs = { create: '新增', write: '覆盖', remove: '移入恢复区', move: '移动' };

function scope(files, directories) {
  return files + ' 个文件' + (directories ? '、' + directories + ' 个文件夹' : '');
}

// Follow the renderer's scanFences rule. Only one complete, byte-identical
// proposal in the final persisted assistant turn is eligible, even with prose.
function matchesDraft(content, raw) {
  if (typeof content !== 'string') return false;
  const fence = /```([\w][\w-]*)?\n?/g;
  let found = false;
  let match;
  while ((match = fence.exec(content))) {
    const end = content.indexOf('```', fence.lastIndex);
    if (end < 0) return false;
    if (match[1] === 'molio-files') {
      if (found || match[0] !== '```molio-files\n' || content.slice(fence.lastIndex, end) !== raw) return false;
      found = true;
    }
    fence.lastIndex = end + 3;
  }
  return found;
}

// Never expose a write or approval HTTP endpoint. Native confirmation is
// mandatory even after the user picks items in the renderer.
export function registerFileReview({
  ipcMain,
  dialog,
  BrowserWindow,
  appWindows,
  base,
  origin,
  storage,
  shell,
  Menu,
  isReadOnly,
  onMaintenanceReady,
}) {
  const broker = new FileReview(storage, { isReadOnly });
  onMaintenanceReady?.((audit) => broker.pruneExpired(audit));
  const pending = new Map();

  function windowFor(event) {
    const win = BrowserWindow.fromWebContents(event.sender);
    if (
      !win ||
      !appWindows.has(win) ||
      !event.senderFrame ||
      event.senderFrame !== event.sender.mainFrame ||
      new URL(event.senderFrame.url).origin !== origin()
    ) {
      throw new Error('仅允许 Molio 主窗口执行文件操作。');
    }
    return win;
  }

  async function get(route) {
    const response = await fetch(base + route, {
      headers: { Prefer: 'return=minimal' },
      redirect: 'error',
      signal: AbortSignal.timeout(5000),
    });
    if (!response.ok) throw new Error('无法核实原会话和知识库，操作已暂停。');
    return response.json();
  }

  async function vaultRoot(vaultId) {
    const { vaults, writeSession } = await get('/api/knowledge/vaults');
    const vault = vaults.find((v) => v.id === vaultId);
    if (!vault || vault.pathMissing || typeof vault.path !== 'string' || !path.isAbsolute(vault.path))
      throw new Error('原知识库不可用。');
    if (typeof writeSession !== 'string' || !/^[a-f0-9-]{36}$/.test(writeSession))
      throw new Error('无法核实文件写入会话，请重启 Molio。');
    return { root: path.resolve(vault.path), writeSession };
  }

  // The renderer only identifies the original turn. Resolve the root from
  // persisted conversation metadata, never from the active tab or model text.
  async function contextOf(owner, conversationId, raw) {
    if (
      typeof conversationId !== 'string' ||
      !/^[a-zA-Z0-9-]{1,128}$/.test(conversationId) ||
      typeof raw !== 'string' ||
      raw.length > 4 * 1024 * 1024
    )
      throw new Error('无效的文件草稿。');
    const prefix = '/api/conversations/' + conversationId;
    const [conv, { messages }] = await Promise.all([get(prefix), get(prefix + '/messages')]);
    const last = messages.at(-1);
    if (
      !conv.vaultId ||
      last?.role !== 'assistant' ||
      !last.runId ||
      !matchesDraft(last.content, raw)
    ) {
      throw new Error('只能核对原知识库会话中最后一条已保存的草稿。请刷新会话。');
    }
    const vault = await vaultRoot(conv.vaultId);
    return { owner, ...vault, vaultId: conv.vaultId, runId: last.runId, messageId: last.id };
  }

  async function withWriteLock({ vaultId, writeSession }, run) {
    const lock = path.join(tmpdir(), 'molio-write-' + writeSession);
    let held = false;
    function acquire() {
      try {
        mkdirSync(lock, { mode: 0o700 });
        held = true;
        return true;
      } catch (err) {
        if (err.code === 'EEXIST') throw new Error('文件正在保存，请重新核对。');
        throw err;
      }
    }
    let result;
    try {
      result = await run(acquire);
    } finally {
      if (held) rmdirSync(lock);
    }
    if (result) {
      for (const win of appWindows) {
        try {
          if (new URL(win.webContents.getURL()).origin === origin())
            win.webContents.send('file-review:changed', vaultId);
        } catch {
          // A closing renderer must not turn a committed write into a failed approval.
        }
      }
    }
    return result;
  }

  ipcMain.handle('file-review:preview', async (event, conversationId, raw) => {
    windowFor(event);
    const owner = event.sender.id;
    const context = await contextOf(owner, conversationId, raw);
    const preview = await broker.preview(context, JSON.parse(raw));
    try {
      windowFor(event);
    } catch (error) {
      broker.discard(owner);
      throw error;
    }
    const discard = () => {
      clearTimeout(pending.get(owner)?.timer);
      pending.delete(owner);
      broker.discard(owner);
    };
    if (!pending.has(owner)) event.sender.once('destroyed', discard);
    clearTimeout(pending.get(owner)?.timer);
    const timer = setTimeout(() => {
      if (pending.get(owner)?.id === preview.id) {
        pending.set(owner, null);
        broker.discard(owner);
      }
    }, 15 * 60_000);
    timer.unref();
    pending.set(owner, { context, conversationId, raw, id: preview.id, timer });
    return preview;
  });

  ipcMain.handle('file-review:decide', async (event, id, indexes) => {
    const win = windowFor(event);
    const item = pending.get(event.sender.id);
    if (!item || item.id !== id) throw new Error('预览已失效，请重新核对。');
    clearTimeout(item.timer);
    pending.set(event.sender.id, null);
    return withWriteLock(item.context, (acquire) => broker.decide(item.context, id, indexes, async ({ root, count, groups }) => {
      // Use the trusted scan, never counts or a checkbox supplied by the page.
      const removals = groups.filter(g => g.op === 'remove');
      const files = removals.reduce((n, g) => n + g.files.length, 0);
      const directories = removals.reduce((n, g) => n + (g.directories?.length ?? 0), 0);
      const needsAck = directories > 0 || files > 1;
      const details = groups.map(
        (g) => verbs[g.op] + ' ' + g.path + (g.to ? ' → ' + g.to : '') +
          '（' + scope(g.files.length, g.directories?.length) + '）',
      );
      const result = await dialog.showMessageBox(win, {
        type: 'warning',
        title: 'Molio · AI 文件草稿',
        message: '确认变更 ' + scope(count, directories) + '？',
        ...(needsAck ? {
          checkboxLabel: '我确认将 ' + scope(files, directories) + ' 移入恢复区',
          checkboxChecked: false,
        } : {}),
        detail: [
          root,
          '',
          ...details.slice(0, 10),
          ...(details.length > 10 ? [`另有 ${details.length - 10} 项，请核对完整清单。`] : []),
          '',
          '本次确认仅适用于所选草稿，不改变运行时权限。应用内可恢复 30 天。未核实有相同原件时，副本会继续保留在本机恢复区。',
        ].join('\n'),
        buttons: ['保留原件', '确认本次变更'],
        defaultId: 0,
        cancelId: 0,
        noLink: true,
      });
      if (result.response !== 1) return false;
      if (needsAck && result.checkboxChecked !== true)
        throw new Error('未勾选批量删除确认，已保留原件。');
      windowFor(event);
      const current = await contextOf(event.sender.id, item.conversationId, item.raw);
      if (JSON.stringify(current) !== JSON.stringify(item.context))
        throw new Error('会话已变化，请重新核对。');
      return acquire();
    }));
  });

  async function restore(win, id) {
    const entry = (await broker.history()).find((row) => row.id === id);
    if (!entry || !win || !appWindows.has(win)) throw new Error('未找到文件历史。');
    const { root, writeSession } = await vaultRoot(entry.vaultId);
    const context = { root, writeSession, vaultId: entry.vaultId };
    return withWriteLock(context, (acquire) => broker.restore(context, id, async ({ count, steps }) => {
      const result = await dialog.showMessageBox(win, {
        type: 'warning',
        title: 'Molio · 恢复文件',
        message: '撤销本次变更，恢复 ' + scope(count, steps.filter(s => s.directory).length) + '？',
        detail: [
          root,
          new Date(entry.at).toLocaleString(),
          ...steps.slice(0, 8).map((s) => s.name),
          steps.length > 8 ? '…' : '',
          '本次新增的文件将被撤销。遇到同名或后续编辑将停止。',
        ].join('\n'),
        buttons: ['取消', '确认恢复'],
        defaultId: 0,
        cancelId: 0,
        noLink: true,
      });
      if (result.response !== 1) return false;
      const current = await vaultRoot(entry.vaultId);
      if (!appWindows.has(win) || current.root !== root || current.writeSession !== writeSession)
        throw new Error('知识库已变化，请重新核实。');
      return acquire();
    }));
  }
  ipcMain.handle('file-review:restore', (event, id) => restore(windowFor(event), id));

  return async function showHistory(win) {
    if (!win) return;
    const fail = (e) => dialog.showErrorBox('文件历史', e.message);
    try {
      const states = { committed: '可恢复', restored: '已恢复', expired: '已过期', pastWindow: '已过恢复期，请查看本机恢复区', rolled_back: '已回滚' };
      const items = (await broker.history()).map((row) => {
        const state =
          row.state === 'committed' && Date.now() - row.at >= 30 * 86400000 ? 'pastWindow' : row.state;
        return {
          label: `${new Date(row.at).toLocaleString()} · ${row.root} · ${row.count} 个文件 · ${states[state] ?? '需核对'}`,
          enabled: state === 'committed',
          click: () => restore(win, row.id).catch(fail),
        };
      });
      Menu.buildFromTemplate([
        ...(items.length ? items : [{ label: '暂无文件变更', enabled: false }]),
        { type: 'separator' },
        { label: '查看本机恢复区', click: () => void shell.openPath(storage) },
      ]).popup({ window: win });
    } catch (e) {
      fail(e);
    }
  };
}
