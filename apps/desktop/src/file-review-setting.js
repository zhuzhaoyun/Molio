import { lstatSync, unlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';

export const DRAFT_BLOCK_LABEL = '禁止执行 AI 文件草稿（不改变运行时权限）';

// Ask the daemon for its launch policy, not the full config (which can contain
// credentials). Never infer that a running process has changed permissions.
async function runtimeNotice(base) {
  let mode;
  try {
    const response = await fetch(base + '/api/config/ai-permission-mode', {
      redirect: 'error',
      signal: AbortSignal.timeout(2000),
    });
    if (response.ok) mode = (await response.json()).mode;
  } catch {
    // Draft blocking is local and must keep working while the daemon is down.
  }
  switch (mode) {
    case 'full':
      return '新任务使用「完全权限」。AI 可直接修改或删除文件，无需通过草稿确认。';
    case 'readonly':
      return '新任务使用「只读」。不支持只读的助手会拒绝启动。';
    case 'ask':
      return '新任务配置为「询问」。当前版本中 Claude Code 和 Codex 按只读运行，不支持只读的助手会拒绝启动。';
    default:
      return '无法确认新任务的权限。默认的「完全权限」允许 AI 直接修改或删除文件。';
  }
}

export function createDraftSetting({ userData, dialog, base }) {
  // Keep the original marker for upgrades. Only a confirmed absence allows drafts.
  const flag = path.join(userData, 'ai-files-read-only');
  function isBlocked() {
    try {
      lstatSync(flag);
      return true;
    } catch (error) {
      return error.code !== 'ENOENT';
    }
  }

  let revision = 0;
  async function click(item) {
    const current = ++revision;
    const blocked = item.checked;
    try {
      if (blocked) writeFileSync(flag, '1', { flag: 'wx', mode: 0o600 });
      else unlinkSync(flag);
    } catch (error) {
      item.checked = isBlocked();
      dialog.showErrorBox('无法保存 AI 文件草稿设置', error.message);
      return;
    }

    const notice = await runtimeNotice(base);
    if (current !== revision) return;
    await dialog.showMessageBox({
      type: 'info',
      title: 'Molio · AI 文件草稿',
      message: blocked ? '所有窗口已禁止执行 AI 文件草稿' : '所有窗口均可在你确认后执行 AI 文件草稿',
      detail: [
        '此开关只控制草稿的核对与执行，不改变运行时权限。你仍可手动编辑或确认恢复历史变更。',
        notice,
      ].join('\n\n'),
      buttons: ['知道了'],
    });
  }
  return {
    isBlocked,
    menuItem: () => ({ label: DRAFT_BLOCK_LABEL, type: 'checkbox', checked: isBlocked(), click }),
  };
}
