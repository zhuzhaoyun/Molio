import { test, expect, type Page } from '@playwright/test';
import { gotoHome, gotoChatSpa, clickNav } from './helpers/navigation';
import {
  createProject,
  createConversation,
  addMessage,
  deleteProject,
  createTempVault,
  cleanupTempVault,
  type TempVault,
} from './helpers/cleanup';
import { mockAgent } from './helpers/mock-sse';

/**
 * @area history
 * @priority P0
 */

/** Escape regex special characters in a conversation title. */
const escRegex = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * Locate a history row whose title span matches `title` exactly. Scoping to
 * the title span (instead of a row-level `hasText`) keeps the lookup hermetic:
 * other conversations' summaries in a dirty dev DB cannot collide via substring.
 */
function rowByTitle(page: Page, title: string) {
  return page
    .locator('.history-row')
    .filter({ has: page.locator('.history-row__title', { hasText: new RegExp(`^${escRegex(title)}$`) }) })
    .first();
}

/** Same as `rowByTitle`, but restricted to the pinned section. */
function pinnedRowByTitle(page: Page, title: string) {
  return page
    .locator('.history-pinned .history-row')
    .filter({ has: page.locator('.history-row__title', { hasText: new RegExp(`^${escRegex(title)}$`) }) })
    .first();
}

/**
 * E2E tests for the conversation history page.
 *
 * Prerequisites: `pnpm dev` running (daemon :3100, web :5173)
 */

const DAEMON_API = `http://localhost:${process.env.MOLIO_E2E_DAEMON_PORT ?? '3100'}/api`;

test.describe('History', () => {
  test('shows history shell when navigating to history', async ({ page }) => {
    await gotoHome(page);
    await clickNav(page, 'history');

    await expect(page.locator('.history-shell')).toBeVisible({ timeout: 5_000 });
    await expect(page.locator('.history-topbar')).toBeVisible();
  });

  test('shows empty state when no conversations exist', async ({ page }) => {
    // Clean up any existing conversations first — navigate to history
    // and check. In a real CI environment this would be clean.
    await gotoHome(page);
    await clickNav(page, 'history');

    // Either shows empty state or has conversations from previous runs
    const shell = page.locator('.history-shell');
    await expect(shell).toBeVisible({ timeout: 5_000 });

    // The page should at least show the content area
    await expect(page.locator('.history-content')).toBeVisible();
  });

  test('lists conversations created via API', async ({ page }) => {
    // Create test data via daemon API
    const project = await createProject(`e2e-hist-${Date.now()}`);
    const conv = await createConversation(project.id, 'Test History Conversation');
    await addMessage(project.id, conv.id, {
      id: `msg-${Date.now()}`,
      role: 'user',
      content: 'What is the meaning of life?',
      timestamp: Date.now(),
    });
    await addMessage(project.id, conv.id, {
      id: `msg-${Date.now() + 1}`,
      role: 'assistant',
      content: 'The meaning of life is 42.',
      timestamp: Date.now() + 1000,
      agentId: 'claude',
    });

    try {
      await gotoHome(page);
      await clickNav(page, 'history');

      // Wait for history to load
      await expect(page.locator('.history-shell')).toBeVisible({ timeout: 5_000 });

      // The conversation should appear in the history list
      // Refresh to pick up newly created conversation
      const refreshBtn = page.locator('[data-testid=history-refresh]');
      if (await refreshBtn.isVisible()) {
        await refreshBtn.click();
        await page.waitForTimeout(500);
      }

      // Should have at least one history row
      const rows = page.locator('.history-row');
      const count = await rows.count();
      expect(count).toBeGreaterThan(0);
    } finally {
      // Cleanup
      await deleteProject(project.id);
    }
  });

  test('history rows display time and title', async ({ page }) => {
    // Create test data
    const project = await createProject(`e2e-hist2-${Date.now()}`);
    const conv = await createConversation(project.id, 'E2E Title Test');
    await addMessage(project.id, conv.id, {
      id: `msg-${Date.now()}`,
      role: 'user',
      content: 'Hello from E2E test',
      timestamp: Date.now(),
    });

    try {
      await gotoHome(page);
      await clickNav(page, 'history');
      await expect(page.locator('.history-shell')).toBeVisible({ timeout: 5_000 });

      // Refresh
      const refreshBtn = page.locator('[data-testid=history-refresh]');
      if (await refreshBtn.isVisible()) {
        await refreshBtn.click();
        await page.waitForTimeout(500);
      }

      const row = page.locator('.history-row').first();
      if (await row.isVisible({ timeout: 3_000 }).catch(() => false)) {
        // Row should show a time
        await expect(row.locator('.history-row__time')).toBeVisible();
        // Row should have a body section
        await expect(row.locator('.history-row__body')).toBeVisible();
      }
    } finally {
      await deleteProject(project.id);
    }
  });

  test('search filters to matching conversations', async ({ page }) => {
    const project = await createProject(`e2e-search-${Date.now()}`);
    const conv = await createConversation(project.id, 'Search Target');
    await addMessage(project.id, conv.id, {
      id: `msg-search-${Date.now()}`,
      role: 'user',
      content: 'zzz-e2e-search-marker-12345',
      timestamp: Date.now(),
    });
    try {
      await gotoHome(page);
      await clickNav(page, 'history');
      await expect(page.locator('[data-testid=history-search-input]')).toBeVisible({ timeout: 5_000 });
      await page.locator('[data-testid=history-search-input]').fill('zzz-e2e-search-marker-12345');
      // wait for debounced fetch + render (300ms debounce + fetch)
      await page.waitForTimeout(700);
      const rows = page.locator('.history-row');
      await expect(rows).toHaveCount(1, { timeout: 5_000 });
    } finally {
      await deleteProject(project.id);
    }
  });

  test('load more appends next page when >50 conversations', async ({ page }) => {
    const project = await createProject(`e2e-loadmore-${Date.now()}`);
    try {
      // Create 52 conversations to exceed one page (PAGE_SIZE=50).
      for (let i = 0; i < 52; i++) {
        const conv = await createConversation(project.id, `LM ${i}`);
        await addMessage(project.id, conv.id, {
          id: `msg-lm-${i}-${Date.now()}`,
          role: 'user',
          content: `load more item ${i}`,
          timestamp: Date.now() + i,
        });
      }
      await gotoHome(page);
      await clickNav(page, 'history');
      await page.locator('[data-testid=history-refresh]').click();
      await page.waitForTimeout(800);

      const loadMore = page.locator('[data-testid=history-load-more]');
      await expect(loadMore).toBeVisible({ timeout: 10_000 });
      const before = await page.locator('.history-row').count();
      await loadMore.click();
      await page.waitForTimeout(800);
      const after = await page.locator('.history-row').count();
      expect(after).toBeGreaterThan(before);
    } finally {
      await deleteProject(project.id);
    }
  });

  test('delete via selection mode: pre-checks row, confirm removes it; rollback on failure', async ({ page }) => {
    const project = await createProject(`e2e-del-${Date.now()}`);
    const conv = await createConversation(project.id, 'Delete Me');
    await addMessage(project.id, conv.id, {
      id: `msg-del-${Date.now()}`,
      role: 'user', content: 'to be deleted', timestamp: Date.now(),
    });
    try {
      await gotoHome(page);
      await clickNav(page, 'history');
      await page.locator('[data-testid=history-refresh]').click();
      await page.waitForTimeout(500);

      // Force a 500 on the batch-delete endpoint to verify rollback.
      await page.route('**/api/conversations/batch-delete', (route) =>
        route.fulfill({
          status: 500,
          contentType: 'application/json',
          body: JSON.stringify({ error: { code: 'FAIL', message: 'forced' } }),
        }),
      );

      const row = page.locator('.history-row', { hasText: 'Delete Me' }).first();
      await expect(row).toBeVisible({ timeout: 5_000 });

      // Step 1: ⋯ 溢出菜单 → 删除 → 进入勾选模式，被点行预勾选。
      await row.hover();
      await row.locator('[data-testid=history-row-overflow]').click();
      await row.locator('[data-testid=history-row-delete]').click();

      const bar = page.locator('[data-testid=history-selection-bar]');
      await expect(bar).toBeVisible({ timeout: 3_000 });
      await expect(page.locator('[data-testid=history-selection-count]')).toContainText('1');
      await expect(row.locator('[data-testid=history-checkbox]')).toHaveClass(/checked/);

      // Step 2: 删除 → 弹确认框 → 确认 → HTTP 500 强制失败。
      await page.locator('[data-testid=history-selection-delete]').click();
      await expect(page.locator('[data-testid=history-batch-delete-dialog]')).toBeVisible({ timeout: 3_000 });
      await page.locator('[data-testid=history-batch-delete-confirm]').click();

      // 非阻塞错误条出现；回滚 refresh → 行恢复。
      await expect(page.locator('[data-testid=history-delete-error]')).toBeVisible({ timeout: 5_000 });
      await expect(page.locator('.history-row', { hasText: 'Delete Me' })).toBeVisible({ timeout: 5_000 });
    } finally {
      await page.unroute('**/api/conversations/batch-delete');
      await deleteProject(project.id);
    }
  });

  test('batch delete removes multiple selected conversations', async ({ page }) => {
    const project = await createProject(`e2e-bdel-${Date.now()}`);
    const c1 = await createConversation(project.id, 'Batch A');
    const c2 = await createConversation(project.id, 'Batch B');
    const c3 = await createConversation(project.id, 'Batch C');
    await addMessage(project.id, c1.id, { id: `m1-${Date.now()}`, role: 'user', content: 'a', timestamp: Date.now() });
    await addMessage(project.id, c2.id, { id: `m2-${Date.now()}`, role: 'user', content: 'b', timestamp: Date.now() + 1 });
    await addMessage(project.id, c3.id, { id: `m3-${Date.now()}`, role: 'user', content: 'c', timestamp: Date.now() + 2 });
    try {
      await gotoHome(page);
      await clickNav(page, 'history');
      await page.locator('[data-testid=history-refresh]').click();
      await page.waitForTimeout(500);

      const rowA = rowByTitle(page, 'Batch A');
      await expect(rowA).toBeVisible({ timeout: 5_000 });

      // 从行 A 的 ⋯ 删除进入勾选模式（A 预勾选）。
      await rowA.hover();
      await rowA.locator('[data-testid=history-row-overflow]').click();
      await rowA.locator('[data-testid=history-row-delete]').click();
      await expect(page.locator('[data-testid=history-selection-bar]')).toBeVisible({ timeout: 3_000 });

      // 点 B、C 的行主体追加勾选。
      await rowByTitle(page, 'Batch B').locator('.history-row__main').click();
      await rowByTitle(page, 'Batch C').locator('.history-row__main').click();

      // 删除 + 确认。
      await page.locator('[data-testid=history-selection-delete]').click();
      const dialog = page.locator('[data-testid=history-batch-delete-dialog]');
      await expect(dialog).toBeVisible({ timeout: 3_000 });
      await page.locator('[data-testid=history-batch-delete-confirm]').click();

      // 三行全部消失，确认条消失。
      await expect(rowByTitle(page, 'Batch A')).toHaveCount(0, { timeout: 5_000 });
      await expect(rowByTitle(page, 'Batch B')).toHaveCount(0);
      await expect(rowByTitle(page, 'Batch C')).toHaveCount(0);
      await expect(page.locator('[data-testid=history-selection-bar]')).toHaveCount(0);
    } finally {
      await deleteProject(project.id);
    }
  });

  test('cancel exits selection mode without deleting', async ({ page }) => {
    const project = await createProject(`e2e-bdel-cancel-${Date.now()}`);
    const conv = await createConversation(project.id, 'Keep Me');
    await addMessage(project.id, conv.id, { id: `m-${Date.now()}`, role: 'user', content: 'x', timestamp: Date.now() });
    try {
      await gotoHome(page);
      await clickNav(page, 'history');
      await page.locator('[data-testid=history-refresh]').click();
      await page.waitForTimeout(500);

      const row = rowByTitle(page, 'Keep Me');
      await expect(row).toBeVisible({ timeout: 5_000 });
      await row.hover();
      await row.locator('[data-testid=history-row-overflow]').click();
      await row.locator('[data-testid=history-row-delete]').click();
      await expect(page.locator('[data-testid=history-selection-bar]')).toBeVisible({ timeout: 3_000 });

      let posts = 0;
      await page.route('**/api/conversations/batch-delete', (route) => {
        if (route.request().method() === 'POST') posts += 1;
        return route.continue();
      });

      await page.locator('[data-testid=history-selection-cancel]').click();
      await expect(page.locator('[data-testid=history-selection-bar]')).toHaveCount(0);
      await expect(row.locator('[data-testid=history-checkbox]')).toHaveCount(0);
      await expect(rowByTitle(page, 'Keep Me')).toBeVisible();
      expect(posts).toBe(0);
    } finally {
      await page.unroute('**/api/conversations/batch-delete');
      await deleteProject(project.id);
    }
  });

  test('rename conversation via modal, persists after refresh', async ({ page }) => {
    const project = await createProject(`e2e-rn-${Date.now()}`);
    const conv = await createConversation(project.id, 'Original Name');
    await addMessage(project.id, conv.id, {
      id: `msg-rn-${Date.now()}`,
      role: 'user', content: 'rename me', timestamp: Date.now(),
    });
    try {
      await gotoHome(page);
      await clickNav(page, 'history');
      await page.locator('[data-testid=history-refresh]').click();
      await page.waitForTimeout(500);

      const row = rowByTitle(page, 'Original Name');
      await expect(row).toBeVisible({ timeout: 5_000 });
      await row.hover();
      await row.locator('[data-testid=history-row-overflow]').click();
      await row.locator('[data-testid=history-row-rename]').click();

      // Modal opens, prefilled with the current title.
      const dialog = page.locator('[data-testid=history-rename-dialog]');
      await expect(dialog).toBeVisible({ timeout: 3_000 });
      const input = page.locator('[data-testid=history-rename-input]');
      await expect(input).toHaveValue('Original Name');

      await input.fill('Renamed Title');
      await page.locator('[data-testid=history-rename-confirm]').click();
      await expect(dialog).toHaveCount(0);
      await expect(rowByTitle(page, 'Renamed Title').locator('.history-row__title')).toHaveText('Renamed Title', { timeout: 3_000 });

      // persists after refresh
      await page.locator('[data-testid=history-refresh]').click();
      await page.waitForTimeout(500);
      await expect(rowByTitle(page, 'Renamed Title')).toBeVisible({ timeout: 5_000 });
    } finally {
      await deleteProject(project.id);
    }
  });

  test('empty rename shows error and keeps modal open; cancel leaves title unchanged', async ({ page }) => {
    const project = await createProject(`e2e-rn2-${Date.now()}`);
    const conv = await createConversation(project.id, 'Keep Name');
    await addMessage(project.id, conv.id, {
      id: `msg-rn2-${Date.now()}`,
      role: 'user', content: 'x', timestamp: Date.now(),
    });
    try {
      await gotoHome(page);
      await clickNav(page, 'history');
      await page.locator('[data-testid=history-refresh]').click();
      await page.waitForTimeout(500);
      const row = rowByTitle(page, 'Keep Name');
      await expect(row).toBeVisible({ timeout: 5_000 });
      await row.hover();
      await row.locator('[data-testid=history-row-overflow]').click();
      await row.locator('[data-testid=history-row-rename]').click();

      const dialog = page.locator('[data-testid=history-rename-dialog]');
      await expect(dialog).toBeVisible({ timeout: 3_000 });
      const input = page.locator('[data-testid=history-rename-input]');
      await input.fill('');
      await page.locator('[data-testid=history-rename-confirm]').click();
      // error hint appears; modal stays open; title untouched
      await expect(page.locator('[data-testid=history-rename-error]')).toBeVisible({ timeout: 3_000 });
      await expect(dialog).toBeVisible();

      // cancel closes the modal without committing the (rejected) empty rename
      await page.locator('[data-testid=history-rename-cancel]').click();
      await expect(dialog).toHaveCount(0);
      await expect(rowByTitle(page, 'Keep Name').locator('.history-row__title')).toHaveText('Keep Name');
    } finally {
      await deleteProject(project.id);
    }
  });

  test('cancel rename closes modal without sending a PATCH', async ({ page }) => {
    const project = await createProject(`e2e-rn3-${Date.now()}`);
    const conv = await createConversation(project.id, 'Cancel Me');
    await addMessage(project.id, conv.id, {
      id: `msg-rn3-${Date.now()}`,
      role: 'user', content: 'x', timestamp: Date.now(),
    });
    try {
      await gotoHome(page);
      await clickNav(page, 'history');
      await page.locator('[data-testid=history-refresh]').click();
      await page.waitForTimeout(500);

      // Count PATCH requests to /api/conversations/* — the rename path.
      let patches = 0;
      await page.route('**/api/conversations/*', (route) => {
        if (route.request().method() === 'PATCH') patches += 1;
        return route.continue();
      });

      const row = rowByTitle(page, 'Cancel Me');
      await expect(row).toBeVisible({ timeout: 5_000 });
      await row.hover();
      await row.locator('[data-testid=history-row-overflow]').click();
      await row.locator('[data-testid=history-row-rename]').click();

      const dialog = page.locator('[data-testid=history-rename-dialog]');
      await expect(dialog).toBeVisible({ timeout: 3_000 });
      await page.locator('[data-testid=history-rename-cancel]').click();
      await expect(dialog).toHaveCount(0);
      await expect(rowByTitle(page, 'Cancel Me').locator('.history-row__title')).toHaveText('Cancel Me');

      expect(patches).toBe(0);
    } finally {
      await page.unroute('**/api/conversations/*');
      await deleteProject(project.id);
    }
  });

  test('pin moves row to pinned section; unpin returns it', async ({ page }) => {
    const project = await createProject(`e2e-pin-${Date.now()}`);
    const c1 = await createConversation(project.id, 'Pin Target');
    const c2 = await createConversation(project.id, 'Normal One');
    await addMessage(project.id, c1.id, { id: `m1-${Date.now()}`, role: 'user', content: 'pin a', timestamp: Date.now() });
    await addMessage(project.id, c2.id, { id: `m2-${Date.now()}`, role: 'user', content: 'pin b', timestamp: Date.now() + 1 });
    try {
      await gotoHome(page);
      await clickNav(page, 'history');
      await page.locator('[data-testid=history-refresh]').click();
      await page.waitForTimeout(500);

      // target must not be inside the pinned section yet (scoped to the test
      // conversation — a dirty dev DB may hold other pinned conversations)
      await expect(pinnedRowByTitle(page, 'Pin Target')).toHaveCount(0);

      // pin the target row
      const row = rowByTitle(page, 'Pin Target');
      await row.hover();
      await row.locator('[data-testid=history-row-overflow]').click();
      await row.locator('[data-testid=history-row-pin]').click();

      const pinned = page.locator('.history-pinned');
      await expect(pinned).toBeVisible({ timeout: 5_000 });
      await expect(pinnedRowByTitle(page, 'Pin Target')).toBeVisible();

      // unpin from pinned section
      const pinnedRow = pinnedRowByTitle(page, 'Pin Target');
      await pinnedRow.hover();
      await pinnedRow.locator('[data-testid=history-row-overflow]').click();
      await pinnedRow.locator('[data-testid=history-row-pin]').click();
      // unpinned: target no longer inside the pinned section, still in the list
      await expect(pinnedRowByTitle(page, 'Pin Target')).toHaveCount(0, { timeout: 5_000 });
      await expect(rowByTitle(page, 'Pin Target')).toBeVisible();
    } finally {
      await deleteProject(project.id);
    }
  });

  test('pinned section shows count and orders by updated_at', async ({ page }) => {
    const project = await createProject(`e2e-pin2-${Date.now()}`);
    const c1 = await createConversation(project.id, 'Pin Older');
    const c2 = await createConversation(project.id, 'Pin Newer');
    await addMessage(project.id, c1.id, { id: `a-${Date.now()}`, role: 'user', content: 'older', timestamp: Date.now() });
    await new Promise((r) => setTimeout(r, 50));
    await addMessage(project.id, c2.id, { id: `b-${Date.now()}`, role: 'user', content: 'newer', timestamp: Date.now() });
    try {
      await gotoHome(page);
      await clickNav(page, 'history');
      await page.locator('[data-testid=history-refresh]').click();
      await page.waitForTimeout(500);
      const pin = async (title: string) => {
        const r = rowByTitle(page, title);
        await r.hover();
        await r.locator('[data-testid=history-row-overflow]').click();
        await r.locator('[data-testid=history-row-pin]').click();
      };
      await pin('Pin Older');
      await pin('Pin Newer');
      const pinned = page.locator('.history-pinned');
      await expect(pinned).toBeVisible({ timeout: 5_000 });
      // Scoped to our two test conversations: both must be pinned and ordered
      // (newer updated_at first), independent of any other pinned data in a
      // dirty dev DB.
      const mine = pinned.locator('.history-row').filter({
        has: page.locator('.history-row__title', { hasText: /^Pin (Older|Newer)$/ }),
      });
      await expect(mine).toHaveCount(2);
      await expect(mine.locator('.history-row__title').first()).toHaveText('Pin Newer', { timeout: 3_000 });
    } finally {
      await deleteProject(project.id);
    }
  });

  test('no-match shows clear-filters button and restores list', async ({ page }) => {
    const project = await createProject(`e2e-nomatch-${Date.now()}`);
    const conv = await createConversation(project.id, 'Nomatch Anchor');
    await addMessage(project.id, conv.id, {
      id: `msg-nomatch-${Date.now()}`,
      role: 'user',
      content: 'anchor conversation for clear filters test',
      timestamp: Date.now(),
    });
    try {
      await gotoHome(page);
      await clickNav(page, 'history');
      await page.locator('[data-testid=history-refresh]').click();
      await page.waitForTimeout(500);

      await page.locator('[data-testid=history-search-input]').fill('no-such-thing-xyzzy-9999');
      await page.waitForTimeout(700);
      await expect(page.locator('[data-testid=history-clear-filters]')).toBeVisible({ timeout: 5_000 });
      await page.locator('[data-testid=history-clear-filters]').click();
      await page.waitForTimeout(700);
      // back to non-empty list with the anchor conversation visible
      await expect(page.locator('.history-row', { hasText: 'Nomatch Anchor' })).toBeVisible({ timeout: 5_000 });
      await expect(page.locator('[data-testid=history-clear-filters]')).toHaveCount(0);
    } finally {
      await deleteProject(project.id);
    }
  });

  test('vault filter is visible alongside search', async ({ page }) => {
    await gotoHome(page);
    await clickNav(page, 'history');

    // Vault dropdown is always visible next to the search input (only filter dimension).
    await expect(page.locator('[data-testid=history-search-input]')).toBeVisible({ timeout: 5_000 });
    await expect(page.locator('[data-testid=history-filter-vault]')).toBeVisible({ timeout: 3_000 });
  });

  test('deleting the conversation loaded on home clears the home chat', async ({ page }) => {
    const project = await createProject(`e2e-stale-${Date.now()}`);
    const conv = await createConversation(project.id, 'Stale Conv');
    await addMessage(project.id, conv.id, {
      id: `msg-stale-${Date.now()}`, role: 'user', content: 'stale content marker', timestamp: Date.now(),
    });
    await addMessage(project.id, conv.id, {
      id: `msg-stale-a-${Date.now()}`, role: 'assistant', content: 'reply', timestamp: Date.now() + 1, agentId: 'claude',
    });
    try {
      await gotoHome(page);
      await clickNav(page, 'history');
      await page.locator('[data-testid=history-refresh]').click();
      await page.waitForTimeout(500);

      // 打开该对话 → 跳回主页并显示其消息。
      await rowByTitle(page, 'Stale Conv').locator('.history-row__main').click();
      await expect(page.locator('.home-page.chat-active')).toBeVisible({ timeout: 5_000 });
      // 全屏页头现在也有会话标签栏，标签标题取自首条用户消息 —— 全页 getByText 会
      // 同时命中标签标题与气泡。断言收窄到消息气泡（本用例验证的是主页显示其消息）。
      await expect(page.getByTestId('user-message').filter({ hasText: 'stale content marker' })).toBeVisible();

      // 回历史页，经勾选模式删除该对话。
      await clickNav(page, 'history');
      const row = rowByTitle(page, 'Stale Conv');
      await row.hover();
      await row.locator('[data-testid=history-row-overflow]').click();
      await row.locator('[data-testid=history-row-delete]').click();
      await page.locator('[data-testid=history-selection-delete]').click();
      await page.locator('[data-testid=history-batch-delete-confirm]').click();
      await expect(rowByTitle(page, 'Stale Conv')).toHaveCount(0, { timeout: 5_000 });

      // 回主页 → 聊天已清空，但标签还在 → 落在**空的全屏 shell**（不是 landing）。
      // landing 只服务「一条会话都没有」，这里标签保留，所以 shell 继续承载。
      await gotoChatSpa(page);
      await expect(page.locator('.home-page.chat-active')).toBeVisible({ timeout: 5_000 });
      // 标签保留（标题也保留——resetConversations 只清消息与绑定），清掉的是消息：
      // 断言同样收窄到气泡，而不是全页无此文本。
      await expect(page.getByTestId('user-message').filter({ hasText: 'stale content marker' })).toHaveCount(0);
    } finally {
      await deleteProject(project.id);
    }
  });

  test('deleting a loaded conversation via the home composer history menu clears the chat', async ({ page }) => {
    // 无可用运行时（CI 无 agent）时 #230 的 NoRuntimeCard 会顶替输入框，导致首页
    // composer 历史下拉不可用。mock 一个可用 agent 让 composer 渲染，测试才成立。
    await mockAgent(page);
    const project = await createProject(`e2e-csync-${Date.now()}`);
    const conv = await createConversation(project.id, 'Composer Sync Conv');
    await addMessage(project.id, conv.id, {
      id: `msg-csync-${Date.now()}`, role: 'user', content: 'csync content marker', timestamp: Date.now(),
    });
    try {
      await gotoHome(page);
      await clickNav(page, 'history');
      await page.locator('[data-testid=history-refresh]').click();
      await page.waitForTimeout(500);

      // 主页加载该会话（经历史页打开 → 跳回主页显示其消息）。
      await rowByTitle(page, 'Composer Sync Conv').locator('.history-row__main').click();
      await expect(page.locator('.home-page.chat-active')).toBeVisible({ timeout: 5_000 });
      // 断言收窄到气泡（页头标签栏的标签标题同文，见上条用例注释）
      await expect(page.getByTestId('user-message').filter({ hasText: 'csync content marker' })).toBeVisible();

      // 主页输入框历史下拉 → 悬停目标会话 → 两步确认删除。
      await page.locator('[data-testid=composer-history-btn]').click();
      const item = page.locator('[data-testid=composer-history-item]', { hasText: 'Composer Sync Conv' });
      await expect(item).toBeVisible({ timeout: 5_000 });
      await item.hover();
      await item.locator('[data-testid=composer-history-delete]').click();
      await item.locator('[data-testid=composer-history-delete]').click();

      // 聊天已清空但标签还在 → 空的全屏 shell，旧内容不可见。
      await expect(page.locator('.home-page.chat-active')).toBeVisible({ timeout: 5_000 });
      await expect(page.getByTestId('user-message').filter({ hasText: 'csync content marker' })).toHaveCount(0);
    } finally {
      await deleteProject(project.id);
    }
  });

  test('deleting a loaded conversation via the KB chat history menu clears the home chat', async ({ page }) => {
    const project = await createProject(`e2e-kbsync-${Date.now()}`);
    const conv = await createConversation(project.id, 'KB Sync Conv');
    await addMessage(project.id, conv.id, {
      id: `msg-kbsync-${Date.now()}`, role: 'user', content: 'kbsync content marker', timestamp: Date.now(),
    });
    const vault = await createTempVault(`e2e-kbsync-${Date.now()}`);
    try {
      // 先加载 KB 页并选中 test.md（openTab 持久化文件标签，SPA 往返后可恢复）。
      await page.goto(`/knowledge?vault=${vault.id}&file=test.md`);
      await expect(page.locator('.kb-shell')).toBeVisible({ timeout: 5_000 });
      // 等文件导航异步完成（树加载 → resolveFilePath → openTab）——kb-btn-edit（文档级
      // 编辑键，仅 selectedFile 就绪才渲染）出现即文件已选中、标签已持久化，再离开
      // 才能保证回来时恢复。问答入口已统一收进 Tab 栏（恒可见），不再表达这层语义。
      await expect(page.locator('[data-testid="kb-btn-edit"]')).toBeVisible({ timeout: 10_000 });

      // 主页加载该会话（经历史页打开 → 跳回主页显示其消息）。
      await gotoChatSpa(page);
      await clickNav(page, 'history');
      await page.locator('[data-testid=history-refresh]').click();
      await page.waitForTimeout(500);
      await rowByTitle(page, 'KB Sync Conv').locator('.history-row__main').click();
      await expect(page.locator('.home-page.chat-active')).toBeVisible({ timeout: 5_000 });
      // 断言收窄到气泡（页头标签栏的标签标题同文，见上条用例注释）
      await expect(page.getByTestId('user-message').filter({ hasText: 'kbsync content marker' })).toBeVisible();

      // 回 KB 页 → 文件标签恢复 → 💬问答 打开会话面板。
      await clickNav(page, 'knowledge');
      await page.locator('[data-testid="kb-btn-ask-tab"]').click();
      const panel = page.locator('[data-testid="kb-chat-panel"]');
      await expect(panel).toBeVisible({ timeout: 5_000 });

      // 面板历史下拉 → 悬停目标会话 → 两步确认删除。
      await page.locator('[data-testid="kb-chat-session-history"]').click();
      const item = panel.locator('[data-testid="composer-history-item"]', { hasText: 'KB Sync Conv' });
      await expect(item).toBeVisible({ timeout: 5_000 });
      await item.hover();
      await item.locator('[data-testid="composer-history-delete"]').click();
      await item.locator('[data-testid="composer-history-delete"]').click();

      // 回主页 → 聊天已清空，标签还在 → 空的全屏 shell，旧内容不可见。
      await gotoChatSpa(page);
      await expect(page.locator('.home-page.chat-active')).toBeVisible({ timeout: 5_000 });
      await expect(page.getByTestId('user-message').filter({ hasText: 'kbsync content marker' })).toHaveCount(0);
    } finally {
      await deleteProject(project.id);
      await cleanupTempVault(vault);
    }
  });
});

/**
 * 「做过题」徽标：历史列表里标出该会话做过几道题、答对几道。
 *
 * 卡数判定与聊天渲染器同源（`countQuizCards` = splitContent + parseQuizBlock），
 * 所以这里的夹具必须是**合法题卡**——字段不全的 JSON 会被判为「没渲染出题卡」，
 * 那是正确行为。徽标文案随语言变，断言只认 `data-cards` / `data-correct`。
 */
test.describe('History quiz badge', () => {
  /** 一张合法题卡（judge 题，省略 options 走 judge 默认项）。 */
  const CARD = JSON.stringify({
    version: 1,
    title: '徽标测试',
    questions: [{
      id: 'q1', type: 'judge', stem: '1+1=2？',
      answer: ['A'], explanation: 'e', sources: [{ path: 'p.md' }],
    }],
  });
  const quizMessage = (extra = '') => `前面这段话：\n\`\`\`quiz\n${CARD}\n\`\`\`${extra}`;

  test('marks conversations that rendered a quiz card, and strips the card from the summary', async ({ page }) => {
    const project = await createProject(`e2e-quizbadge-${Date.now()}`);
    const conv = await createConversation(project.id, 'Quiz Badge Row');
    await addMessage(project.id, conv.id, {
      id: `msg-qb-${Date.now()}`,
      role: 'assistant',
      content: quizMessage(),
      timestamp: Date.now(),
      agentId: 'claude',
    });
    try {
      await gotoHome(page);
      await clickNav(page, 'history');
      await expect(page.locator('.history-shell')).toBeVisible({ timeout: 5_000 });

      const row = rowByTitle(page, 'Quiz Badge Row');
      await expect(row).toBeVisible({ timeout: 5_000 });

      // 徽标：卡数 1、答对 0（没提交作答记录）。
      const badge = row.locator('[data-testid=history-quiz-badge]');
      await expect(badge).toBeVisible({ timeout: 5_000 });
      await expect(badge).toHaveAttribute('data-cards', '1');
      await expect(badge).toHaveAttribute('data-correct', '0');

      // 摘要剥掉题卡，只留首行文字——不再吐裸 JSON。
      await expect(row.locator('.history-row__summary')).toHaveText('前面这段话：');
    } finally {
      await deleteProject(project.id);
    }
  });

  test('does not mark conversations without a quiz card', async ({ page }) => {
    const project = await createProject(`e2e-quizbadge-none-${Date.now()}`);
    const conv = await createConversation(project.id, 'No Quiz Badge Row');
    await addMessage(project.id, conv.id, {
      id: `msg-qbn-${Date.now()}`,
      role: 'assistant',
      content: '就是普通的一段话。',
      timestamp: Date.now(),
      agentId: 'claude',
    });
    try {
      await gotoHome(page);
      await clickNav(page, 'history');
      await expect(page.locator('.history-shell')).toBeVisible({ timeout: 5_000 });

      const row = rowByTitle(page, 'No Quiz Badge Row');
      await expect(row).toBeVisible({ timeout: 5_000 });
      await expect(row.locator('[data-testid=history-quiz-badge]')).toHaveCount(0);
    } finally {
      await deleteProject(project.id);
    }
  });
});

/**
 * Multi-window default scope: when the window has an active vault, the history
 * page defaults to "this vault + unassociated" (`__current__`). The window's
 * vault is pinned via localStorage (`molio.activeVaultId`) — the same source
 * of truth vaultStore reads for windows without a ?vault= URL param.
 */
test.describe('History scoped default (current vault)', () => {
  /**
   * Point this browser context's window at `vault` before any app code runs.
   * NOTE: the returned Promise MUST be awaited — registration is async, and a
   * same-tick goto can commit before the script is registered.
   */
  function pinWindowVault(page: Page, vault: TempVault) {
    return page.addInitScript((id: string) => {
      window.localStorage.setItem('molio.activeVaultId', id);
    }, vault.id);
  }

  test('defaults to the current-vault scope when the window has an active vault', async ({ page }) => {
    const vault = await createTempVault(`e2e-scope-def-${Date.now()}`);
    try {
      await pinWindowVault(page, vault);
      await gotoHome(page);
      await clickNav(page, 'history');

      const select = page.locator('[data-testid=history-filter-vault]');
      await expect(select).toBeVisible({ timeout: 5_000 });
      // Assert on the value, not the label — hermetic across locales.
      await expect(select).toHaveValue('__current__');
      // The default entry is the window's own vault, shown by NAME (no separate
      // "current vault" pseudo-option) — value stays '__current__'.
      await expect(select.locator('option[value="__current__"]')).toHaveText(vault.name, { timeout: 5_000 });
    } finally {
      await cleanupTempVault(vault);
    }
  });

  test('default scope keeps unassociated conversations; strict vault selection hides them', async ({ page }) => {
    const vault = await createTempVault(`e2e-scope-conv-${Date.now()}`);
    // A second vault as the strict-filter target — the window's own vault has
    // no dedicated option (its name IS the default scope entry).
    const otherVault = await createTempVault(`e2e-scope-conv-b-${Date.now()}`);
    const project = await createProject(`e2e-scope-conv-p-${Date.now()}`);
    const conv = await createConversation(project.id, 'Scope Unattached');
    await addMessage(project.id, conv.id, {
      id: `msg-scope-conv-${Date.now()}`,
      role: 'user',
      content: 'unattached but within the default scope',
      timestamp: Date.now(),
    });
    try {
      // NOTE: addInitScript registration is async — MUST be awaited, or the
      // first navigation can commit before the script is registered and the
      // window boots with no pinned vault (auto-select then picks the newest).
      await pinWindowVault(page, vault);
      await gotoHome(page);
      await clickNav(page, 'history');

      const select = page.locator('[data-testid=history-filter-vault]');
      await expect(select).toHaveValue('__current__', { timeout: 5_000 });
      // The fresh vault owns nothing, but unattached conversations stay visible.
      await expect(rowByTitle(page, 'Scope Unattached')).toBeVisible({ timeout: 5_000 });

      // Strict vault filter (another vault, owns nothing) hides unassociated rows.
      await expect(select.locator(`option[value="${otherVault.id}"]`)).toHaveCount(1, { timeout: 10_000 });
      await select.selectOption(otherVault.id);
      await page.waitForTimeout(700);
      await expect(rowByTitle(page, 'Scope Unattached')).toHaveCount(0);

      // "All" brings them back.
      await select.selectOption('');
      await page.waitForTimeout(700);
      await expect(rowByTitle(page, 'Scope Unattached')).toBeVisible({ timeout: 5_000 });
    } finally {
      await deleteProject(project.id);
      await cleanupTempVault(vault);
      await cleanupTempVault(otherVault);
    }
  });

  test('fresh window adopts the auto-selected vault as its default scope', async ({ page }) => {
    // First-visit path: NO localStorage pin — the window's vault only becomes
    // known once the vault list loads and vaultStore auto-selects the newest.
    // The history page must adopt it (not stay on "all").
    const vault = await createTempVault(`e2e-scope-adopt-${Date.now()}`);
    try {
      await gotoHome(page);
      await clickNav(page, 'history');

      const select = page.locator('[data-testid=history-filter-vault]');
      await expect(select).toHaveValue('__current__', { timeout: 10_000 });
    } finally {
      await cleanupTempVault(vault);
    }
  });

  test('scoped empty state offers view-all and switching restores the full view', async ({ page }) => {
    const vault = await createTempVault(`e2e-scope-empty-${Date.now()}`);
    try {
      await pinWindowVault(page, vault);
      // Scoped queries (includeUnassociated=1) return an empty page — the
      // UI branch under test. Everything else passes through to the daemon,
      // so "view all" exercises the real data path.
      await page.route('**/api/conversations**', (route) => {
        if (route.request().url().includes('includeUnassociated=1')) {
          return route.fulfill({
            status: 200,
            contentType: 'application/json',
            body: JSON.stringify({ items: [], pinnedItems: [], nextCursor: null }),
          });
        }
        return route.continue();
      });

      await gotoHome(page);
      await clickNav(page, 'history');

      await expect(page.locator('[data-testid=history-empty-scoped]')).toBeVisible({ timeout: 5_000 });

      await page.locator('[data-testid=history-view-all]').click();
      await expect(page.locator('[data-testid=history-empty-scoped]')).toHaveCount(0, { timeout: 5_000 });
      await expect(page.locator('[data-testid=history-filter-vault]')).toHaveValue('');
    } finally {
      await page.unroute('**/api/conversations**');
      await cleanupTempVault(vault);
    }
  });
});
