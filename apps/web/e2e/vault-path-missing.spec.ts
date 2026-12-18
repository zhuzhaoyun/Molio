/**
 * @area kb
 * @priority P1
 *
 * 知识库文件夹被移动/删除后的失效检测与重新定位。
 *
 * 产品契约（2026-12 排查）：文件夹被移动后 Molio 此前静默呈现为「空库」
 * （daemon scanTree 吞 ENOENT），写操作还会在旧路径重建目录。现在的契约：
 *   1. 失效可见 —— daemon GET /vaults 打 pathMissing 标记；
 *      VaultManager 列表行有 `vault-path-missing-badge` 徽标
 *   2. 引导态 —— 切到失效库，文件面板换 `kb-vault-missing-card`：
 *      点名旧路径 + 三个动作（重新定位 / 重试 / 移除记录）
 *   3. 给出路 —— 浏览器分支（无原生选择器）展开内联路径输入框，
 *      提交后 PATCH /vaults/:id 迁移注册路径：卡片消失、树恢复、徽标消失
 *      （会话关联/索引保留在 daemon 层，由 vault-path-missing 单测钉住）
 *
 * 前置：playwright.config 的 webServer 自起隔离 daemon/web（无需手动 pnpm dev）。
 * Playwright 里没有 Electron → 走内联输入框分支（与桌面端原生选择器共用同一 PATCH）。
 *
 * 声明：本 spec 只覆盖 UI 链路。daemon 侧契约（pathMissing 字段、树 404、
 * 写闸不复活旧路径、PATCH 校验链）在 apps/daemon/test/routes/vault-path-missing.test.ts。
 */
import { test, expect, type Page } from '@playwright/test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/** daemon 直连地址：跟随 MOLIO_E2E_DAEMON_PORT 平移（见 playwright.config.ts 头注）。 */
const DAEMON = `http://localhost:${process.env.MOLIO_E2E_DAEMON_PORT ?? '3100'}/api`;

let vaultPath = '';
let movedPath = '';
let vaultId = '';
const vaultName = `e2e-vault-missing-${Date.now()}`;
/** 用例内自建自清理的额外库（manager-click 用例），afterAll 统一回收。 */
const createdVaults: Array<{ id: string; paths: string[] }> = [];

test.beforeAll(async () => {
  vaultPath = fs.mkdtempSync(path.join(os.tmpdir(), 'molio-e2e-vpm-'));
  fs.writeFileSync(
    path.join(vaultPath, 'moved.md'),
    '# moved marker\n\nI travel between folders\n',
  );

  const res = await fetch(`${DAEMON}/knowledge/vaults`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: vaultName, path: vaultPath }),
  });
  expect(res.ok, `vault POST failed: ${res.status}`).toBe(true);
  vaultId = (await res.json()).id;
  expect(vaultId, 'vault POST returned no id').toBeTruthy();

  // 环境自检：本测试连接的 daemon 必须已带 pathMissing 契约（旧 daemon 会
  // 让后面的断言全部失真——树 200 而不是引导卡）。失败先查是不是陈旧服务
  // 复用了端口（MOLIO_E2E_REUSE_SERVERS / 残留进程）。
  const probe = await fetch(`${DAEMON}/knowledge/vaults`);
  const probeBody = (await probe.json()) as { vaults: Array<{ id: string; pathMissing?: boolean }> };
  const probeRow = probeBody.vaults.find((v) => v.id === vaultId);
  expect(probeRow, 'probe: vault visible on the e2e daemon').toBeTruthy();
  expect(probeRow!.pathMissing, 'daemon lacks pathMissing contract — stale server?').toBe(false);
});

test.afterAll(async () => {
  if (vaultId) {
    await fetch(`${DAEMON}/knowledge/vaults/${vaultId}`, { method: 'DELETE' }).catch(() => {});
  }
  for (const v of createdVaults) {
    await fetch(`${DAEMON}/knowledge/vaults/${v.id}`, { method: 'DELETE' }).catch(() => {});
    for (const p of v.paths) fs.rmSync(p, { recursive: true, force: true });
  }
  for (const p of [vaultPath, movedPath]) {
    if (p) fs.rmSync(p, { recursive: true, force: true });
  }
});

/** 打开知识库并锁定到本用例的 vault（?vault= 是本窗口的权威作用域）。 */
async function openKb(page: Page) {
  await page.goto(`/knowledge?vault=${vaultId}`);
  await expect(page.locator('.kb-file-panel')).toBeVisible({ timeout: 10_000 });
}

test('moved folder → guidance card replaces the tree and the manager row gets a badge', async ({ page }) => {
  // 模拟用户在文件管理器里把文件夹挪走
  movedPath = vaultPath + '-moved';
  fs.renameSync(vaultPath, movedPath);

  await openKb(page);

  // 引导卡替代了空树：点名旧路径 + 三个动作齐全
  const card = page.locator('[data-testid="kb-vault-missing-card"]');
  await expect(card).toBeVisible({ timeout: 10_000 });
  await expect(card.locator('code')).toContainText(vaultPath);
  await expect(page.getByTestId('kb-btn-ask-tab')).toBeDisabled();
  await expect(page.getByTestId('kb-onboarding')).toHaveCount(0);
  await expect(page.getByTestId('kb-empty-import-cta')).toHaveCount(0);
  await expect(page.getByTestId('kb-select-existing')).toBeVisible();
  await expect(page.locator('[data-testid="kb-vault-missing-relocate"]')).toBeVisible();
  await expect(page.locator('[data-testid="kb-vault-missing-retry"]')).toBeVisible();
  await expect(page.locator('[data-testid="kb-vault-missing-remove"]')).toBeVisible();
  // 树不可见——对不存在的磁盘路径做任何树操作都只会失败
  await expect(page.locator('.kb-tree-scroll')).toHaveCount(0);

  // VaultManager 列表行：失效徽标
  await page.locator('.kb-vault-bar').first().click();
  await expect(page.locator('.vm-overlay')).toBeVisible({ timeout: 5_000 });
  const row = page.locator('.vm-vault-item').filter({ hasText: vaultName });
  await expect(row).toBeVisible({ timeout: 5_000 });
  await expect(row.locator('[data-testid="vault-path-missing-badge"]')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.locator('.vm-overlay')).toBeHidden({ timeout: 5_000 });
});

test('relocate via inline path input restores the tree and clears the badge', async ({ page }) => {
  await openKb(page);

  const card = page.locator('[data-testid="kb-vault-missing-card"]');
  await expect(card).toBeVisible({ timeout: 10_000 });

  // Playwright 无 Electron → 重新选择文件夹展开内联输入框
  await page.locator('[data-testid="kb-vault-missing-relocate"]').click();
  const input = page.locator('[data-testid="kb-vault-missing-input"]');
  await expect(input).toBeVisible({ timeout: 5_000 });
  await input.fill(movedPath);
  await page.locator('[data-testid="kb-vault-missing-submit"]').click();

  // 卡片退场，树回来：迁移后的文件夹内容原样可见
  await expect(card).toBeHidden({ timeout: 10_000 });
  await expect(page.locator('.kb-tree-scroll')).toBeVisible({ timeout: 10_000 });
  await expect(
    page.locator('.kb-tree-item').filter({ hasText: 'moved.md' }).first(),
  ).toBeVisible({ timeout: 10_000 });

  // 管理器里徽标同步消失
  await page.locator('.kb-vault-bar').first().click();
  await expect(page.locator('.vm-overlay')).toBeVisible({ timeout: 5_000 });
  const row = page.locator('.vm-vault-item').filter({ hasText: vaultName });
  await expect(row).toBeVisible({ timeout: 5_000 });
  await expect(row.locator('[data-testid="vault-path-missing-badge"]')).toHaveCount(0);
});

test('manager-click flow: remediation surfaces INSIDE the vault manager (no need to close it)', async ({ page }) => {
  // 用户旅程实抓（#447 review）：点击失效库行 → 就地切换且管理器不收起 →
  // 右栏还是普通动作卡，补救被挡在弹层后面（「闪了一下」= 弹层背后面板翻了卡）。
  // 契约：点中失效库后，管理器右栏当场换成补救面板，迁移全程不离开弹层。
  const nameB = `e2e-vault-missing-mgr-${Date.now()}`;
  const pathB = fs.mkdtempSync(path.join(os.tmpdir(), 'molio-e2e-vpm-mgr-'));
  fs.writeFileSync(path.join(pathB, 'in-b.md'), '# in b\n');
  const resB = await fetch(`${DAEMON}/knowledge/vaults`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: nameB, path: pathB }),
  });
  expect(resB.ok, `vault B POST failed: ${resB.status}`).toBe(true);
  const idB = (await resB.json()).id as string;
  const movedB = pathB + '-moved';
  fs.renameSync(pathB, movedB);
  createdVaults.push({ id: idB, paths: [pathB, movedB] });

  await page.goto(`/knowledge?vault=${idB}`);
  await expect(page.locator('.kb-file-panel')).toBeVisible({ timeout: 10_000 });

  await page.locator('.kb-vault-bar').first().click();
  await expect(page.locator('.vm-overlay')).toBeVisible({ timeout: 5_000 });
  const rowB = page.locator('.vm-vault-item').filter({ hasText: nameB });
  await expect(rowB).toBeVisible({ timeout: 5_000 });
  await rowB.click();

  // 右栏当场换成补救面板——不需要关掉管理器
  const cardInManager = page.locator('.vm-overlay [data-testid="kb-vault-missing-card"]');
  await expect(cardInManager).toBeVisible({ timeout: 10_000 });
  await expect(cardInManager.locator('code')).toContainText(pathB);

  // 直接在管理器里完成迁移（浏览器分支：内联输入框）
  await cardInManager.locator('[data-testid="kb-vault-missing-relocate"]').click();
  const inputInManager = page.locator('.vm-overlay [data-testid="kb-vault-missing-input"]');
  await expect(inputInManager).toBeVisible({ timeout: 5_000 });
  await inputInManager.fill(movedB);
  await page.locator('.vm-overlay [data-testid="kb-vault-missing-submit"]').click();

  // 迁移完成：右栏回到正常动作面板（外部素材根设置区可见），弹层不用关
  await expect(cardInManager).toHaveCount(0);
  await expect(page.locator('.vm-overlay [data-testid="external-root-section"]')).toBeVisible({ timeout: 10_000 });

  // 关掉管理器：树已在，内容可见
  await page.keyboard.press('Escape');
  await expect(page.locator('.vm-overlay')).toBeHidden({ timeout: 5_000 });
  await expect(
    page.locator('.kb-tree-item').filter({ hasText: 'in-b.md' }).first(),
  ).toBeVisible({ timeout: 10_000 });
});
