import { test, expect, type Page } from '@playwright/test';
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
