import { test, expect, type Page } from '@playwright/test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createTempVault, cleanupTempVault, type TempVault } from './helpers/cleanup';

/**
 * @area kb
 * @priority P1
 */

async function openKb(page: Page, vaultId?: string) {
  await page.goto(`/knowledge${vaultId ? `?vault=${vaultId}` : ''}`);
  await expect(page.locator('.kb-file-panel')).toBeVisible({ timeout: 10_000 });
}
async function openManager(page: Page) {
  await page.locator('.kb-vault-bar').first().click();
  await expect(page.locator('.vm-list')).toBeVisible({ timeout: 5_000 });
}
const rowNames = (page: Page) => page.locator('.vm-vault-item .vm-vault-name').evaluateAll((els) => els.map((e) => e.textContent ?? ''));
const asVault = (v: TempVault) => ({ id: v.id, name: v.name, path: v.path, createdAt: 1 });
/** 造库、跑用例，无论成败都清掉。 */
async function withVaults<T>(names: string[], body: (made: TempVault[]) => Promise<T>): Promise<T> {
  const made: TempVault[] = [];
  try {
    for (const n of names) made.push(await createTempVault(n));
    return await body(made);
  } finally {
    for (const v of made) await cleanupTempVault(v);
  }
}

const DAEMON_API = `http://localhost:${process.env.MOLIO_E2E_DAEMON_PORT ?? '3100'}/api`;
const idOf = (made: TempVault[], name: string) => made.find((v) => v.name === name)!.id;
/** 造够「库多」的库：要压过环境里残留的库，所以固定造 14 个。 */
async function withManyVaults<T>(body: (made: TempVault[]) => Promise<T>): Promise<T> {
  const names = ['Alpha-vls', 'beta-vls', '数学笔记-vls', '高中数学-vls', ...Array.from({ length: 10 }, (_, i) => `e2e-vls-${String(i).padStart(2, '0')}`)];
  return withVaults(names, async (made) => {
    // 路径里带「数学」、名字里不带的库，用来验证第三档
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'molio-e2e-vls-'));
    try {
      const target = path.join(dir, '数学');
      fs.mkdirSync(target);
      fs.writeFileSync(path.join(target, 'test.md'), '# Test\n');
      const res = await fetch(`${DAEMON_API}/knowledge/vaults`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name: 'path-hit-vls', path: target }) });
      const pathHit = { id: (await res.json()).id, path: target, name: 'path-hit-vls' } as TempVault;
      try { return await body([...made, pathHit]); } finally { await cleanupTempVault(pathHit); }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
}
async function openMany(page: Page, made: TempVault[]) {
  await openKb(page, idOf(made, 'e2e-vls-00'));
  await openManager(page);
}

test('列表按字母序，每行只有名字和所在文件夹', async ({ page }) => withVaults(['ZZZ 最后建', 'aaa-vls', '数学-vls'], async (made) => {
  await openKb(page);
  await openManager(page);
  const names = await rowNames(page);
  expect(names.indexOf('aaa-vls')).toBeLessThan(names.indexOf('ZZZ 最后建'));
  expect(names.indexOf('ZZZ 最后建')).toBeLessThan(names.indexOf('数学-vls'));
  const row = page.locator('.vm-vault-item').filter({ hasText: '数学-vls' });
  await expect(row).toHaveAttribute('title', made[2]!.path);
  await expect(row.locator('.vm-vault-folder')).toHaveText(path.basename(os.tmpdir()));
  await expect(page.locator('.vm-vault-path')).toHaveCount(0);
}));

test('右栏显示当前库的完整路径', async ({ page }) => withVaults(['e2e-vls-甲', 'e2e-vls-乙', 'e2e-vls-丙'], async (made) => {
  await page.addInitScript(() => localStorage.setItem('molio.vaultSwitchWindow', 'reuse'));
  await page.route('**/api/knowledge/vaults', (route) => route.fulfill({ json: { vaults: made.map(asVault) } }));
  await openKb(page);
  await expect(page.locator('.kb-vault-bar__name')).toHaveText('e2e-vls-甲');
  await openManager(page);
  await expect(page.getByTestId('external-root-scope-path')).toHaveText(made[0]!.path);
  await page.locator('.vm-vault-item').filter({ hasText: 'e2e-vls-乙' }).click();
  await expect(page.getByTestId('external-root-scope-path')).toHaveText(made[1]!.path);
  await expect(page.getByTestId('external-root-scope')).toHaveText('e2e-vls-乙');
}));

test('库多：搜索框出现并获得焦点，全部一段按字母序', async ({ page }) => withManyVaults(async (made) => {
  await openMany(page, made);
  await expect(page.getByTestId('vault-search-input')).toBeFocused();
  await expect(page.locator('.vm-list-header')).toHaveCount(0);
  await expect(page.locator('.vm-vault-item.is-cursor')).toHaveCount(0);
  await expect(page.locator('.vm-sec').filter({ hasText: '最近使用' })).toHaveCount(0);
  const names = await rowNames(page);
  expect(names.indexOf('Alpha-vls')).toBeLessThan(names.indexOf('beta-vls'));
  expect(names.indexOf('beta-vls')).toBeLessThan(names.indexOf('高中数学-vls'));
  expect(names.indexOf('高中数学-vls')).toBeLessThan(names.indexOf('数学笔记-vls'));
}));

test('输入即筛，分三档；无匹配显示空状态；清空后回到全部', async ({ page }) => withManyVaults(async (made) => {
  await openMany(page, made);
  const input = page.getByTestId('vault-search-input');
  await input.fill('数学');
  await expect(page.locator('.vm-sec')).toContainText('找到');
  const names = await rowNames(page);
  expect(names[0]).toBe('数学笔记-vls');
  expect(names.indexOf('高中数学-vls')).toBeGreaterThan(0);
  expect(names.indexOf('path-hit-vls')).toBeGreaterThan(names.indexOf('高中数学-vls'));
  await input.fill('zz-no-such-vault');
  await expect(page.getByTestId('vault-search-empty')).toContainText('没有找到匹配「zz-no-such-vault」的知识库');
  await expect(page.locator('.vm-vault-item')).toHaveCount(0);
  // 清空受控输入必须用真实键盘
  await input.click();
  await page.keyboard.press('ControlOrMeta+a');
  await page.keyboard.press('Backspace');
  await expect(page.locator('.vm-sec').filter({ hasText: '全部知识库' })).toBeVisible();
  expect((await rowNames(page)).length).toBeGreaterThanOrEqual(14);
}));

test('回车选中高亮的库：直接回车选第一个，按两次 ↓ 选第三个', async ({ page }) => withManyVaults(async (made) => {
  await openMany(page, made);
  const pick = async (expected: string) => {
    const opened = page.context().waitForEvent('page');
    await page.keyboard.press('Enter');
    const popup = await opened;
    await popup.waitForURL(/vault=/);
    expect(new URL(popup.url()).searchParams.get('vault')).toBe(idOf(made, expected));
    await popup.close();
  };
  await page.getByTestId('vault-search-input').fill('数学');
  await pick('数学笔记-vls');
  await openManager(page);
  await page.getByTestId('vault-search-input').fill('数学');
  await page.keyboard.press('ArrowDown');
  await page.keyboard.press('ArrowDown');
  await pick('path-hit-vls');
}));

test('没有在搜索时，不按方向键直接回车不做任何事', async ({ page }) => withManyVaults(async (made) => {
  await openMany(page, made);
  const opened = page.context().waitForEvent('page', { timeout: 1_500 }).then(() => true, () => false);
  await page.keyboard.press('Enter');
  expect(await opened).toBe(false);
  await expect(page.locator('.vm-overlay')).toBeVisible();
}));

test('高亮不越界', async ({ page }) => withManyVaults(async (made) => {
  await openMany(page, made);
  await page.getByTestId('vault-search-input').fill('数学');
  const cursor = page.locator('.vm-vault-item.is-cursor .vm-vault-name');
  for (let i = 0; i < 6; i++) await page.keyboard.press('ArrowDown');
  await expect(cursor).toHaveText('path-hit-vls');
  for (let i = 0; i < 6; i++) await page.keyboard.press('ArrowUp');
  await expect(cursor).toHaveText('数学笔记-vls');
}));

test('Esc 有内容时只清空，再按一次才关闭；关掉再打开搜索词是空的', async ({ page }) => withManyVaults(async (made) => {
  await openMany(page, made);
  const input = page.getByTestId('vault-search-input');
  await input.fill('vls');
  await page.keyboard.press('Escape');
  await expect(input).toHaveValue('');
  await expect(page.locator('.vm-overlay')).toBeVisible();
  await input.fill('vls');
  await page.getByTestId('vault-manager-close').click();
  await openManager(page);
  await expect(input).toHaveValue('');
}));

test('输入法组字期间不筛选', async ({ page }) => withManyVaults(async (made) => {
  await openMany(page, made);
  await page.getByTestId('vault-search-input').evaluate((el) => el.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true })));
  await page.keyboard.type('shuxue');
  await expect(page.locator('.vm-sec').filter({ hasText: '找到' })).toHaveCount(0);
  expect((await rowNames(page)).length).toBeGreaterThanOrEqual(14);
}));

test('正好 12 个库时没有搜索框，13 个时有', async ({ page }) => withVaults(
  Array.from({ length: 13 }, (_, i) => `e2e-vls-b${String(i).padStart(2, '0')}`),
  async (made) => {
    const list = (n: number) => made.slice(0, n).map(asVault);
    await page.route('**/api/knowledge/vaults', (route) => route.fulfill({ json: { vaults: list(12) } }));
    await openKb(page);
    await openManager(page);
    await expect(page.locator('.vm-list-header')).toHaveText('全部知识库');
    await expect(page.getByTestId('vault-search-input')).toHaveCount(0);
    await expect(page.locator('.vm-vault-item')).toHaveCount(12);
    await page.unroute('**/api/knowledge/vaults');
    await page.route('**/api/knowledge/vaults', (route) => route.fulfill({ json: { vaults: list(13) } }));
    await page.reload();
    await expect(page.locator('.kb-file-panel')).toBeVisible({ timeout: 10_000 });
    await openManager(page);
    await expect(page.getByTestId('vault-search-input')).toBeVisible();
  },
));

test('最近使用：刚用过的排在最前，刷新后还在，同一个库两段各一行', async ({ page }) => withManyVaults(async (made) => {
  await page.addInitScript(() => localStorage.setItem('molio.vaultSwitchWindow', 'reuse'));
  await openMany(page, made);
  await expect(page.locator('.vm-sec').filter({ hasText: '最近使用' })).toHaveCount(0);

  await page.locator('.vm-vault-item').filter({ hasText: 'Alpha-vls' }).click();
  await expect(page.locator('.kb-vault-bar__name')).toHaveText('Alpha-vls');
  const recent = page.getByTestId('vault-recent-item');
  await expect(recent).toHaveCount(2);
  await expect(recent.first()).toContainText('Alpha-vls');
  await expect(recent.nth(1)).toContainText('e2e-vls-00');

  await page.locator('.vm-vault-item').filter({ hasText: 'beta-vls' }).click();
  await expect(recent.first()).toContainText('beta-vls');
  await expect(recent.nth(1)).toContainText('Alpha-vls');
  await expect(page.locator('.vm-vault-item').filter({ hasText: 'beta-vls' })).toHaveCount(1);

  await page.reload();
  await expect(page.locator('.kb-file-panel')).toBeVisible({ timeout: 10_000 });
  await openManager(page);
  await expect(page.getByTestId('vault-recent-item').first()).toContainText('beta-vls');
}));
