import { test, expect } from '@playwright/test';
import { gotoHome, sendMessage } from './helpers/navigation';
import { mockChatRun, unmockAll } from './helpers/mock-sse';

/**
 * @area chat
 * @priority P0
 */
test.describe('Chat — reconcile idle runs before unlocking', () => {
  test.beforeEach(async ({ page }) => {
    await page.addInitScript(() => {
      (window as any).__MOLIO_TEST_FALLBACK_TIMEOUT_MS__ = 800;
    });
  });

  for (const status of ['running', 'unreachable', 'failed']) {
    test('idle ' + status + ' task', async ({ page }) => {
      let checks = 0;
      await mockChatRun(page, { script: [{ type: 'status', label: 'running' }], frameDelay: 100 });
      await page.route('**/api/runs/test-run-1', async (route) => {
        checks++;
        if (status === 'unreachable') return route.abort();
        return route.fulfill({ json: { id: 'test-run-1', status } });
      });
      await gotoHome(page);
      await sendMessage(page, 'hi');
      const stop = page.getByTestId('composer-stop');
      await expect(stop).toBeVisible();
      await expect.poll(() => checks).toBeGreaterThan(0);
      if (status === 'failed') {
        await expect(stop).toBeHidden();
        await expect(page.getByTestId('assistant-error')).toBeVisible();
      } else {
        await expect(page.getByTestId('run-reconciling')).toBeVisible();
        await expect(stop).toBeVisible();
      }
    });
  }
  test('lost follow-up response must not create a second run', async ({ page }) => {
    let starts = 0;
    let turns = 0;
    await mockChatRun(page, { frameDelay: 40, secondTurnScripts: [[]] });
    await page.route('**/api/runs', (route) => {
      if (route.request().method() === 'POST') starts++;
      return route.fallback();
    });
    await page.route('**/api/runs/test-run-1/messages', (route) => {
      turns++;
      return route.abort();
    });
    await page.route('**/api/runs/test-run-1', (route) =>
      route.fulfill({ json: { id: 'test-run-1', status: 'running' } }),
    );
    await gotoHome(page);
    await sendMessage(page, 'first');
    await expect(page.getByText('Hello, how can I help you?', { exact: true }).first()).toBeVisible();
    await expect(page.getByTestId('composer-stop')).toBeHidden();
    await sendMessage(page, 'second');
    await expect.poll(() => turns).toBe(1);
    await expect(page.getByTestId('run-reconciling')).toBeVisible({ timeout: 3500 });
    expect(starts).toBe(1);
  });
  test.afterEach(async ({ page }) => {
    await unmockAll(page);
  });
});
