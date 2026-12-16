import path from 'node:path';
import { FileReview } from './file-review.js';

const verbs = { create: '新增', write: '覆盖', remove: '移入恢复区', move: '移动' };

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
}) {
  const broker = new FileReview(storage, { isReadOnly });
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
    const { vaults } = await get('/api/knowledge/vaults');
    const vault = vaults.find((v) => v.id === vaultId);
    if (!vault || vault.pathMissing || typeof vault.path !== 'string' || !path.isAbsolute(vault.path))
      throw new Error('原知识库不可用。');
    return path.resolve(vault.path);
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
      !last.content.trimEnd().endsWith('```molio-files\n' + raw + '```')
    ) {
      throw new Error('只能核对原知识库会话中最后一条已保存的草稿。请刷新会话。');
    }
    const root = await vaultRoot(conv.vaultId);
    return { owner, root, vaultId: conv.vaultId, runId: last.runId, messageId: last.id };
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
    return broker.decide(item.context, id, indexes, async ({ root, count, groups }) => {
      const details = groups.map(
        (g) => verbs[g.op] + ' ' + g.path + (g.to ? ' → ' + g.to : '') + '（' + g.files.length + ' 个文件）',
      );
      const result = await dialog.showMessageBox(win, {
        type: 'warning',
        title: 'Molio · 文件保护',
        message: `确认变更 ${count} 个文件？`,
        detail: [
          root,
          '',
          ...details.slice(0, 10),
          ...(details.length > 10 ? [`另有 ${details.length - 10} 项，请核对完整清单。`] : []),
          '',
          '恢复副本保留 30 天。仅本次有效。',
        ].join('\n'),
        buttons: ['保留原件', '确认本次变更'],
        defaultId: 0,
        cancelId: 0,
        noLink: true,
      });
      if (result.response !== 1) return false;
      windowFor(event);
      const current = await contextOf(event.sender.id, item.conversationId, item.raw);
      if (JSON.stringify(current) !== JSON.stringify(item.context))
        throw new Error('会话已变化，请重新核对。');
      return true;
    });
  });

  async function restore(win, id) {
    const entry = (await broker.history()).find((row) => row.id === id);
    if (!entry || !win || !appWindows.has(win)) throw new Error('未找到文件历史。');
    const root = await vaultRoot(entry.vaultId);
    return broker.restore({ root, vaultId: entry.vaultId }, id, async ({ count, steps }) => {
      const result = await dialog.showMessageBox(win, {
        type: 'warning',
        title: 'Molio · 恢复文件',
        message: `撤销本次变更，恢复 ${count} 个文件？`,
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
      if (!appWindows.has(win) || root !== (await vaultRoot(entry.vaultId)))
        throw new Error('知识库已变化，请重新核实。');
      return true;
    });
  }
  ipcMain.handle('file-review:restore', (event, id) => restore(windowFor(event), id));

  return async function showHistory(win) {
    if (!win) return;
    const fail = (e) => dialog.showErrorBox('文件历史', e.message);
    try {
      const states = { committed: '可恢复', restored: '已恢复', expired: '已过期', rolled_back: '已回滚' };
      const items = (await broker.history()).map((row) => {
        const state =
          row.state === 'committed' && Date.now() - row.at >= 30 * 86400000 ? 'expired' : row.state;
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
