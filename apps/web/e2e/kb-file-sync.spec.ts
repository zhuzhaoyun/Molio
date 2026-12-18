/**
 * @area kb
 * @priority P0
 */
import { test, expect, type Page } from '@playwright/test';
import { FileReview } from '../../desktop/src/file-review.js';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { createTempVault, cleanupTempVault, type TempVault } from './helpers/cleanup';

const original = '# 安全演示\n\n人工修改：冲突验证。';
const approved = '# 安全演示\n\nAI 冲突测试。';
const subsequent = '\n后续编辑测试。';
let vault: TempVault;
let file: string;
const selector = '.kb-edit-textarea';
const fileUrl = () => '**/api/knowledge/vaults/' + vault.id + '/files/test.md*';

async function notify(page: Page) {
  await page.evaluate(id => (window as any).notifyReview?.(id), vault.id);
}

test.beforeEach(async ({page}) => {
  vault = await createTempVault('approval-sync');
  file = path.join(vault.path, 'test.md');
  fs.writeFileSync(file, original);
  await page.addInitScript(() => {
    (window as any).__electron__ = { fileReview: {
      onChanged: (fn: (vaultId: string) => void) => {
        (window as any).notifyReview = fn;
        return () => { delete (window as any).notifyReview; };
      },
    }};
  });
  // Do not let a watcher hide missing IPC or turn a stale-save test into a reload.
  await page.route('**/api/knowledge/vaults/*/events', route => route.abort());
  await page.goto('/knowledge?vault=' + vault.id + '&file=test.md');
  await expect(page.locator('.kb-main .kb-content-area')).toContainText('人工修改');
});
test.afterEach(async () => { if (vault) await cleanupTempVault(vault); });

test('approved write and restore refresh the same tab, subsequent save keeps approved content', async ({page}, testInfo) => {
  const review = new FileReview(testInfo.outputPath('history'));
  const context = { root: fs.realpathSync(vault.path), vaultId: vault.id, messageId: 'm', owner: 1, runId: 'r' };
  const preview = () => review.preview(context, [{ op: 'write', path: 'test.md', content: approved }]);
  const confirm = async () => true;
  const body = page.locator('.kb-main .kb-content-area');
  const stale = await preview();
  await page.getByTestId('kb-btn-edit').click();
  const editor = page.locator(selector);
  const manual = original + '补充。';
  await editor.fill(manual);
  await editor.press('ControlOrMeta+s');
  await expect.poll(() => fs.readFileSync(file, 'utf8')).toBe(manual);
  await expect(page.locator('.kb-save-toast')).toContainText('已保存');
  await expect(review.decide(context, stale.id, [0], confirm)).rejects.toThrow(/变化/);
  await page.getByTestId('kb-btn-edit').click();
  const first = await review.decide(context, (await preview()).id, [0], confirm);
  await notify(page);
  await expect(body).toContainText('AI 冲突测试');
  await page.getByTestId('kb-btn-edit').click();
  await expect(editor).toHaveValue(approved);
  await review.restore(context, first!.id, confirm);
  await notify(page);
  await expect(editor).toHaveValue(manual);
  context.messageId = 'm2';
  const second = await review.decide(context, (await preview()).id, [0], confirm);
  await notify(page);
  await expect(editor).toHaveValue(approved);
  await editor.fill((await editor.inputValue()) + subsequent);
  await editor.press('ControlOrMeta+s');
  await expect.poll(() => fs.readFileSync(file, 'utf8')).toBe(approved + subsequent);
  await expect(review.restore(context, second!.id, confirm)).rejects.toThrow(/变化/);
  await page.reload();
  await expect(body).toContainText('AI 冲突测试');
  await expect(body).toContainText('后续编辑测试');
});

test('dirty buffer survives notification, view change and rejected save', async ({page}) => {
  await page.getByTestId('kb-btn-edit').click();
  const editor = page.locator(selector);
  await editor.fill(original + subsequent);
  fs.writeFileSync(file, approved);
  await notify(page);
  await expect(page.getByTestId('kb-file-conflict')).toBeVisible();
  await page.getByTestId('kb-btn-edit').click();
  await page.getByTestId('kb-btn-edit').click();
  await expect(editor).toHaveValue(original + subsequent);
  await editor.press('ControlOrMeta+s');
  await expect(page.locator('.kb-save-toast')).toContainText('保存失败');
  expect(fs.readFileSync(file, 'utf8')).toBe(approved);
  await expect(editor).toHaveValue(original + subsequent);
});

test('missed notification and delayed external write are caught by the daemon', async ({page}) => {
  await page.getByTestId('kb-btn-edit').click();
  const editor = page.locator(selector);
  await editor.fill(original + subsequent);
  await page.route(fileUrl(), async route => {
    if (route.request().method() === 'POST') fs.writeFileSync(file, approved);
    await route.continue();
  });
  const pending = page.waitForResponse(r => r.url().includes('/files/test.md') && r.request().method() === 'POST');
  await editor.press('ControlOrMeta+s');
  expect((await pending).status()).toBe(409);
  await expect(page.getByTestId('kb-file-conflict')).toBeVisible();
  expect(fs.readFileSync(file,'utf8')).toBe(approved);
  await expect(editor).toHaveValue(original + subsequent);
});

test('typing during a pending save keeps the newer draft and uses the returned revision', async ({page}) => {
  await page.getByTestId('kb-btn-edit').click();
  const editor = page.locator(selector);
  await editor.fill(original + '1');
  let resume!: () => void;
  const paused = new Promise<void>(r => { resume = r; });
  await page.route(fileUrl(), async route => {
    const res = await route.fetch();
    await paused;
    await route.fulfill({response: res});
  }, {times: 1});
  await editor.press('ControlOrMeta+s');
  await expect.poll(() => fs.readFileSync(file, 'utf8')).toBe(original + '1');
  await editor.fill(original + '12');
  resume();
  await expect(page.locator('.kb-save-toast')).toContainText('已保存');
  await expect(editor).toHaveValue(original + '12');
  await editor.press('ControlOrMeta+s');
  await expect.poll(() => fs.readFileSync(file, 'utf8')).toBe(original + '12');
});

test('a removed file cannot evict a dirty tab or be silently re-created', async ({page}) => {
  await page.getByTestId('kb-btn-edit').click();
  const editor = page.locator(selector);
  await editor.fill(original + subsequent);
  fs.renameSync(file, path.join(vault.path, 'moved.md'));
  // Deliver the updated tree deterministically, independent of watcher debounce.
  await page.route('**/api/knowledge/vaults/*/tree', route => route.fulfill({
    json: { tree: [{ type: 'file', name: 'moved.md', path: 'moved.md' }] },
  }));
  await notify(page);
  await expect(page.locator('.kb-tree-item').filter({ hasText: 'moved.md' })).toBeVisible();
  await expect(page.locator('.kb-wtab.is-active')).toContainText('test.md');
  await expect(page.getByTestId('kb-file-conflict')).toBeVisible();
  await expect(editor).toHaveValue(original + subsequent);
  await editor.press('ControlOrMeta+s');
  await expect(page.locator('.kb-save-toast')).toContainText('保存失败');
  expect(fs.existsSync(file)).toBe(false);
  expect(fs.readFileSync(path.join(vault.path, 'moved.md'), 'utf8')).toBe(original);
});

test('focus reconciles a missed event and a delayed read cannot reset a typeset draft', async ({page}) => {
  await page.getByTestId('kb-btn-typeset').click();
  const editor = page.locator('.kb-typeset-textarea');
  await expect(editor).toHaveValue(original);
  fs.writeFileSync(file, approved);
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await expect(editor).toHaveValue(approved);
  let resume!: () => void;
  const paused = new Promise<void>(r => { resume = r; });
  await page.route(fileUrl(), async route => {
    const res = await route.fetch();
    await paused;
    await route.fulfill({response: res});
  }, {times: 1});
  fs.writeFileSync(file, original);
  const pending = page.waitForRequest(r => r.url().includes('/files/test.md'));
  await notify(page);
  await pending;
  await editor.fill(approved + subsequent);
  resume();
  await expect(page.getByTestId('kb-file-conflict')).toBeVisible();
  await expect(editor).toHaveValue(approved + subsequent);
  expect(fs.readFileSync(file, 'utf8')).toBe(original);
});
