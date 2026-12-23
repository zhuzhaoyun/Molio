import { test, expect } from '@playwright/test';
import { gotoHome, clickNav } from './helpers/navigation';

/**
 * @area runtimes
 * @priority P1
 *
 * E2E tests for the Runtimes panel (inside Settings).
 *
 * The standalone /runtimes route was removed; the RuntimePage now lives
 * as RuntimesPanel inside the Settings page, reached via the "runtimes" tab.
 *
 * Regression: Issue #55 — Codex CLI throws "Reading prompt from stdin..."
 * to stderr on Windows, which Molio mistakenly shows as an error.
 * The fix filters Codex's known informational stderr messages.
 *
 * Prerequisites: `pnpm dev` running (daemon :3100, web :5173)
 */

/** Navigate to Settings → Runtimes tab and wait for the panel to render. */
async function openRuntimesPanel(page: import('@playwright/test').Page) {
  await gotoHome(page);
  await clickNav(page, 'settings');
  await expect(page.locator('.settings-shell')).toBeVisible({ timeout: 5_000 });

  // Click the "Runtimes" / "运行时" tab
  const runtimesTab = page.locator('.settings-tab-btn').filter({ hasText: /Runtime|运行时/ });
  await runtimesTab.click({ timeout: 5_000 });

  // Wait for the rt-shell to appear inside settings content
  await expect(page.locator('.rt-shell')).toBeVisible({ timeout: 5_000 });
}

test.describe('Runtimes page', () => {
  test('should display agent cards with availability status', async ({ page }) => {
    await openRuntimesPanel(page);

    // Wait for the page to load agents
    await page.waitForSelector('.rt-agent-card', { timeout: 10_000 });

    // Verify at least one agent card is shown
    const cards = page.locator('.rt-agent-card');
    const cardCount = await cards.count();
    expect(cardCount).toBeGreaterThan(0);

    // Verify each card has a name and status badge
    const firstCard = cards.first();
    await expect(firstCard.locator('.rt-agent-card__name')).toBeVisible();
    await expect(firstCard.locator('.rt-badge').first()).toBeVisible();
  });

  test('should show Codex agent card', async ({ page }) => {
    await openRuntimesPanel(page);

    // Wait for agents to load
    await page.waitForSelector('.rt-agent-card', { timeout: 10_000 });

    // Look for Codex card by name
    const codexCard = page.locator('.rt-agent-card').filter({
      has: page.locator('.rt-agent-card__name', { hasText: /Codex/i }),
    });

    // Codex card should exist (even if unavailable)
    const count = await codexCard.count();
    expect(count).toBeGreaterThan(0);
  });

  test('should show DeepSeek Harness (dsh) card with an actionable install/test path', async ({ page }) => {
    await openRuntimesPanel(page);

    await page.waitForSelector('.rt-agent-card', { timeout: 10_000 });

    // dsh is registered in the runtime registry → the card must always render
    // (even when the binary is unavailable — that's exactly when install shows).
    const dshCard = page.locator('.rt-agent-card').filter({
      has: page.locator('.rt-agent-card__name', { hasText: /DeepSeek Harness/i }),
    });
    expect(await dshCard.count()).toBeGreaterThan(0);

    // npm-js install source → installable: unavailable = one-click InstallButton,
    // available = Test button. Either way the card must expose an action.
    const installBtn = dshCard.locator('.rt-install-btn');
    const testBtn = dshCard.locator('.rt-btn').filter({ hasText: /Test|测试/ });
    expect(await installBtn.count() + await testBtn.count()).toBeGreaterThan(0);
  });

  test('uses dark agent assets when following the system dark theme', async ({ page }) => {
    await page.emulateMedia({ colorScheme: 'dark' });
    await openRuntimesPanel(page);
    await page.waitForSelector('.rt-agent-card', { timeout: 10_000 });

    // 默认「跟随系统」不会写 data-theme；此用例专门覆盖媒体查询路径。
    await expect(page.locator('html')).not.toHaveAttribute('data-theme', /./);
    const dshCard = page.locator('.rt-agent-card').filter({
      has: page.locator('.rt-agent-card__name', { hasText: /DeepSeek Harness/i }),
    });
    if (!(await dshCard.isVisible())) await page.getByTestId('runtime-uninstalled').click();
    await expect(dshCard.locator('.agent-icon--light')).toBeHidden();
    await expect(dshCard.locator('.agent-icon--dark')).toBeVisible();
  });

  test('should show install button or test button for Claude agent', async ({ page }) => {
    await openRuntimesPanel(page);

    await page.waitForSelector('.rt-agent-card', { timeout: 10_000 });

    // Find the Claude card
    const claudeCard = page.locator('.rt-agent-card').filter({
      has: page.locator('.rt-agent-card__name', { hasText: /Claude/i }),
    });
    const count = await claudeCard.count();
    if (count === 0) return; // Skip if Claude card not found

    // Claude should show one of: InstallButton (installable), an <a> link (installUrl only), or Test button (installed)
    const installBtn = claudeCard.locator('.rt-install-btn');
    const installLink = claudeCard.locator('.rt-agent-card__install');
    const testBtn = claudeCard.locator('.rt-btn').filter({ hasText: /Test|测试/ });
    const hasInstallBtn = await installBtn.count();
    const hasInstallLink = await installLink.count();
    const hasTestBtn = await testBtn.count();
    expect(hasInstallBtn + hasInstallLink + hasTestBtn).toBeGreaterThan(0);
  });

  test('should refresh agents when rescan button is clicked', async ({ page }) => {
    await openRuntimesPanel(page);

    // Wait for initial load
    await page.waitForSelector('.rt-agent-card', { timeout: 10_000 });

    // Click rescan button
    const rescanBtn = page.locator('.rt-rescan-wrap button').first();
    await rescanBtn.click();

    // Wait for the scan to complete (spinner disappears)
    await page.waitForFunction(
      () => !document.querySelector('.rt-rescan-icon--spinning'),
      { timeout: 30_000 },
    );

    // Verify agents are still displayed after rescan
    const cards = page.locator('.rt-agent-card');
    const cardCount = await cards.count();
    expect(cardCount).toBeGreaterThan(0);
  });

  test('deep link ?tab=runtimes activates the runtimes tab', async ({ page }) => {
    await page.goto('/settings?tab=runtimes');
    await expect(page.locator('[data-testid="settings-tab-runtimes"]')).toHaveClass(/is-active/);
    await expect(page.locator('.rt-shell')).toBeVisible({ timeout: 5_000 });
  });
});

test('installed runtimes align Codex and standard actions at all window sizes', async ({ page }) => {
  await page.route(/\/api\/agents(?:\?.*)?$/, (route) =>
    route.fulfill({
      json: {
        agents: ['claude', 'codex', 'hermes', 'dsh'].map((id) => ({
          id,
          name: id,
          available: true,
          installable: true,
          version: '1.0',
          binary: '/very-long-path/'.repeat(20),
          models: [{ id: 'model', label: 'Model' }],
        })),
      },
    }),
  );
  await page.route('**/api/agents/codex/provider', (route) =>
    route.fulfill({
      json: {
        presetHint: 'official',
        auth: 'native',
        model: 'a-long-model-'.repeat(9),
        models: [],
      },
    }),
  );
  await page.route('**/api/agents/codex/test', (route) => route.fulfill({ json: { ok: true, elapsed: 15 } }));
  await openRuntimesPanel(page);
  const codex = page.getByTestId('codex-test');
  await expect(codex).toBeVisible();
  const cards = page.locator('.rt-agent-card');
  await expect(cards).toHaveCount(4);
  for (const width of [1280, 820, 490]) {
    await page.setViewportSize({ width, height: 860 });
    const edges = await cards.evaluateAll((rows) =>
      rows.map(
        (row) => row.querySelector('.rt-agent-card__actions .rt-test-button')!.getBoundingClientRect().right,
      ),
    );
    expect(Math.max(...edges) - Math.min(...edges)).toBeLessThan(1);
    expect(Math.max(...edges)).toBeLessThan(width);
    const panel = page.locator('.settings-content');
    expect(await panel.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
  }
  await codex.click();
  await expect(page.getByTestId('codex-test-result')).toBeVisible();
  await page.getByTestId('codex-expand').click();
  await expect(page.getByTestId('codex-editor')).toBeVisible();
  await expect(codex).toHaveCount(1);
  const panel = page.locator('.settings-content');
  expect(await panel.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
  await page.getByTestId('runtime-claude').locator('.rt-provider-toggle').click();
  await expect(page.getByTestId('runtime-claude').locator('.rt-provider-config')).toBeVisible();
  expect(await panel.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
});
