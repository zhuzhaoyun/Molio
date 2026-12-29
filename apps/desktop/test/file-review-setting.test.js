import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { realpath } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { FileReview } from '../src/file-review.js';
import { createDraftSetting } from '../src/file-review-setting.js';

function fixture(t) {
  const dir = mkdtempSync(path.join(tmpdir(), 'molio-draft-setting-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const flag = path.join(dir, 'ai-files-read-only');
  const notices = [], errors = [];
  const dialog = {
    showMessageBox: async opts => notices.push(opts),
    showErrorBox: (...args) => errors.push(args),
  };
  let mode = 'full';
  const base = 'http://localhost:3947';
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    assert.equal(url, base + '/api/config/ai-permission-mode');
    assert.equal(options.method ?? 'GET', 'GET');
    if (mode === 'offline') throw Error('offline');
    return Response.json({ mode });
  });
  const open = () => createDraftSetting({ userData: dir, dialog, base });
  return { dir, flag, open, notices, errors, setMode: value => { mode = value; } };
}

async function toggle(setting, checked) {
  const item = setting.menuItem();
  item.checked = checked; // Electron toggles the checkbox before invoking click.
  await item.click(item);
  return item.checked;
}

test('menu preserves the old flag across restarts, independently of configured runtime permissions', async t => {
  const { dir, flag, open, notices, setMode } = fixture(t);
  const config = path.join(dir, 'config.json');
  writeFileSync(config, '{"aiPermissionMode":"ask"}');
  const first = open();
  assert.equal(first.menuItem().type, 'checkbox');
  assert.match(first.menuItem().label, /禁止执行 AI 文件草稿.*不改变运行时权限/);
  assert.equal(first.menuItem().checked, false);
  writeFileSync(flag, '1');
  assert.equal(open().menuItem().checked, true);
  assert.equal(first.isBlocked(), true);
  for (const [mode, pattern] of [
    ['full', /完全权限.*直接修改或删除/],
    ['readonly', /只读.*不支持.*拒绝/],
    ['ask', /询问.*只读.*拒绝/],
    ['offline', /无法确认.*完全权限/],
  ]) {
    setMode(mode);
    for (const checked of [false, true]) {
      assert.equal(await toggle(open(), checked), checked);
      assert.equal(open().menuItem().checked, checked);
      assert.equal(existsSync(flag), checked);
      assert.equal(first.isBlocked(), checked);
      assert.match(notices.at(-1).detail, pattern);
      assert.match(notices.at(-1).message, checked ? /禁止执行/ : /确认/);
      assert.equal(readFileSync(config, 'utf8'), '{"aiPermissionMode":"ask"}');
    }
  }
});

test('a failed flag change restores the checkbox to the persisted state', async t => {
  const { flag, open, errors, notices } = fixture(t);
  mkdirSync(flag);
  assert.equal(await toggle(open(), false), true);
  assert.equal(errors.length, 1);
  assert.equal(notices.length, 0);
});

test('turning the menu on during confirmation blocks a real delete, but history remains recoverable', async t => {
  const { dir, open } = fixture(t);
  const setting = open();
  // Match checkRoot's native resolution of Windows TEMP aliases before creating the vault.
  const root = path.join(await realpath(dir), 'vault');
  mkdirSync(root);
  const note = path.join(root, 'note.md');
  writeFileSync(note, 'synthetic');
  const review = new FileReview(path.join(dir, 'history'), { isReadOnly: setting.isBlocked });
  const context = { root, owner: 1, vaultId: 'v', runId: 'r', messageId: 'm' };
  const preview = () => review.preview(context, [{ op: 'remove', path: 'note.md' }]);
  const plan = await preview();
  await assert.rejects(review.decide(context, plan.id, [0], async () => {
    await toggle(setting, true);
    return true;
  }), /禁止执行 AI 文件草稿/);
  assert.equal(readFileSync(note, 'utf8'), 'synthetic');
  await assert.rejects(preview(), /不改变运行时权限/);
  await toggle(setting, false);
  const batch = await review.decide(context, (await preview()).id, [0], async () => true);
  assert.equal(existsSync(note), false);
  await toggle(setting, true);
  await review.restore(context, batch.id, async () => true);
  assert.equal(readFileSync(note, 'utf8'), 'synthetic');
  assert.equal(setting.isBlocked(), true);
});

test('preview still rejects a linked vault root even when drafts are enabled', async t => {
  const { dir, open } = fixture(t);
  const parent = await realpath(dir);
  const vault = path.join(parent, 'vault');
  const root = path.join(parent, 'linked-vault');
  mkdirSync(vault);
  const note = path.join(vault, 'note.md');
  writeFileSync(note, 'synthetic');
  symlinkSync(vault, root, 'junction');
  const review = new FileReview(path.join(dir, 'history'), { isReadOnly: open().isBlocked });
  const context = { root, owner: 1, vaultId: 'v', runId: 'r', messageId: 'm' };
  await assert.rejects(review.preview(context, [{ op: 'remove', path: 'note.md' }]), /知识库根目录不能是链接/);
  assert.equal(readFileSync(note, 'utf8'), 'synthetic');
});

test('the application menu and the review broker share the same draft setting', () => {
  const main = readFileSync(new URL('../src/main.js', import.meta.url), 'utf8');
  assert.match(main, /draftSetting\.menuItem\(\)/);
  assert.match(main, /isReadOnly: draftSetting\.isBlocked/);
  assert.doesNotMatch(main, /AI 文件只读/);
});
