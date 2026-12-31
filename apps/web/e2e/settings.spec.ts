import { test, expect } from '@playwright/test';
import { gotoHome, clickNav } from './helpers/navigation';

async function openSettings(page: import('@playwright/test').Page) {
  await gotoHome(page);
  await clickNav(page, 'settings');
  await expect(page.locator('.settings-update-card')).toBeVisible({ timeout: 5_000 });
}

/** WCAG 2.x 对比度 —— 给「字看不看得清」这类断言一个可量化的判据。 */
function contrastRatio(fg: string, bg: string): number {
  const luminance = (css: string) => {
    const [r, g, b] = (css.match(/[\d.]+/g) ?? []).slice(0, 3).map(Number);
    const lin = (v: number) => {
      const c = v / 255;
      return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
    };
    return 0.2126 * lin(r ?? 0) + 0.7152 * lin(g ?? 0) + 0.0722 * lin(b ?? 0);
  };
  const [hi, lo] = [luminance(fg), luminance(bg)].sort((a, b) => b - a);
  return ((hi ?? 0) + 0.05) / ((lo ?? 0) + 0.05);
}

/**
 * @area settings
 * @priority P1
 *
 * E2E tests for the Settings page.
 *
 * Prerequisites: `pnpm dev` running (daemon :3100, web :5173)
 */

test.describe('Settings', () => {
  // #3: 语言切换测试会把切换后的 locale 持久化到共享 daemon config。若不恢复，
  // 后续断言中文文案的 spec 只有在 config=zh 时才绿 → 全量套件变成顺序相关。
  // 这里统一恢复为默认 zh，保证「full green」可复现。测试自身断言不受影响。
  test.afterEach(async ({ request }) => {
    await request.put('/api/config', { data: { locale: 'zh' } }).catch(() => {});
  });

  test('page loads with language section visible', async ({ page }) => {
    await gotoHome(page);
    await clickNav(page, 'settings');

    await expect(page.locator('.settings-shell')).toBeVisible({ timeout: 5_000 });
    await expect(page.locator('[data-testid="lang-zh"]')).toBeVisible();
  });

  test('language pills are displayed with one active', async ({ page }) => {
    await gotoHome(page);
    await clickNav(page, 'settings');

    await expect(page.locator('.settings-shell')).toBeVisible({ timeout: 5_000 });

    // Language pills: zh + en, exactly one active
    await expect(page.locator('[data-testid^="lang-"]')).toHaveCount(2, { timeout: 5_000 });
    await expect(page.locator('[data-testid^="lang-"].is-active')).toHaveCount(1);
  });

  test('switching language changes active pill', async ({ page }) => {
    await gotoHome(page);
    await clickNav(page, 'settings');

    await expect(page.locator('.settings-shell')).toBeVisible({ timeout: 5_000 });

    const inactiveLang = page.locator('[data-testid^="lang-"]:not(.is-active)').first();
    if (await inactiveLang.isVisible()) {
      const testid = await inactiveLang.getAttribute('data-testid');
      await inactiveLang.click();
      await page.waitForTimeout(500);

      // The clicked pill should now be active
      await expect(page.locator(`[data-testid="${testid}"]`)).toHaveClass(/is-active/);
    }
  });

  test('theme section shows three options with system active by default', async ({ page }) => {
    await gotoHome(page);
    await clickNav(page, 'settings');

    await expect(page.locator('.settings-shell')).toBeVisible({ timeout: 5_000 });

    await expect(page.locator('[data-testid="theme-system"]')).toBeVisible();
    await expect(page.locator('[data-testid="theme-light"]')).toBeVisible();
    await expect(page.locator('[data-testid="theme-dark"]')).toBeVisible();
    await expect(page.locator('[data-testid="theme-system"]')).toHaveClass(/is-active/);
    await expect(page.locator('[data-testid^="theme-"].is-active')).toHaveCount(1);
  });

  test('selecting dark theme applies data-theme=dark to html', async ({ page }) => {
    await gotoHome(page);
    await clickNav(page, 'settings');

    await expect(page.locator('.settings-shell')).toBeVisible({ timeout: 5_000 });

    await page.locator('[data-testid="theme-dark"]').click();
    await expect(page.locator('[data-testid="theme-dark"]')).toHaveClass(/is-active/);
    const attr = await page.evaluate(() =>
      document.documentElement.getAttribute('data-theme'),
    );
    expect(attr).toBe('dark');
  });

  test('selecting light theme applies data-theme=light to html', async ({ page }) => {
    await gotoHome(page);
    await clickNav(page, 'settings');

    await expect(page.locator('.settings-shell')).toBeVisible({ timeout: 5_000 });

    await page.locator('[data-testid="theme-light"]').click();
    await expect(page.locator('[data-testid="theme-light"]')).toHaveClass(/is-active/);
    const attr = await page.evaluate(() =>
      document.documentElement.getAttribute('data-theme'),
    );
    expect(attr).toBe('light');
  });

  test('selecting system theme removes data-theme attribute', async ({ page }) => {
    await gotoHome(page);
    await clickNav(page, 'settings');

    await expect(page.locator('.settings-shell')).toBeVisible({ timeout: 5_000 });

    // 先锁定深色，再切回跟随系统
    await page.locator('[data-testid="theme-dark"]').click();
    await expect(page.locator('[data-testid="theme-dark"]')).toHaveClass(/is-active/);
    await page.locator('[data-testid="theme-system"]').click();
    await expect(page.locator('[data-testid="theme-system"]')).toHaveClass(/is-active/);
    const attr = await page.evaluate(() =>
      document.documentElement.getAttribute('data-theme'),
    );
    expect(attr).toBeNull();
  });
});

/**
 * 版本卡片：外链入口 + 状态驱动的主动作。
 *
 * web E2E 里没有 window.updater，卡片会走「仅桌面端可用」分支；凡是需要验证
 * 按钮行为的用例，都先用 addInitScript 注入一个假的 Electron updater 桥。
 * 只桩 window.updater、不桩 window.__electron__ —— 后者被 App 多处读取，
 * 桩不全容易连带打挂别的渲染。
 */
test.describe('Update card', () => {
  const REPO_URL = 'https://github.com/zhuzhaoyun/Molio';
  const RELEASES_URL = `${REPO_URL}/releases`;

  async function stubUpdater(page: import('@playwright/test').Page, state: unknown) {
    await page.addInitScript((st) => {
      (window as unknown as Record<string, unknown>).updater = {
        getState: async () => st,
        checkForUpdates: async () => st,
        installUpdate: async () => st,
        onStateChanged: () => () => {},
        onUpdateAvailable: () => () => {},
        onDownloadProgress: () => () => {},
        onUpdateDownloaded: () => () => {},
        onUpdateError: () => () => {},
        getLogPath: async () => null,
      };
    }, state);
  }

  test('external links point at repo, site and releases', async ({ page }) => {
    await openSettings(page);

    const github = page.locator('[data-testid="update-link-github"]');
    await expect(github).toHaveAttribute('href', REPO_URL);
    await expect(github).toHaveAttribute('target', '_blank');
    await expect(github).toHaveAttribute('rel', /noopener/);

    await expect(page.locator('[data-testid="update-link-site"]'))
      .toHaveAttribute('href', 'https://molio.cn');
    // 未知版本时更新日志落在 releases 索引页
    await expect(page.locator('[data-testid="update-link-changelog"]'))
      .toHaveAttribute('href', RELEASES_URL);

    await expect(page.locator('.settings-update-card__logo')).toBeVisible();
  });

  test('star CTA is a full footer row, not a fourth action button', async ({ page }) => {
    await openSettings(page);

    const star = page.locator('[data-testid="update-star-cta"]');
    await expect(star).toBeVisible();
    await expect(star).toHaveAttribute('href', REPO_URL);
    await expect(star).toHaveAttribute('target', '_blank');
    await expect(star).toHaveAttribute('rel', /noopener/);
    await expect(star).toHaveText(/点个 Star|star the project on GitHub/);

    // 版式意图：引导条要自成一行、铺满卡片宽度。混进操作区就成了第二个 CTA，
    // 挤在同一行则不叫「顺便」。这两条断言就是钉住这个意图。
    const actions = await page.locator('.settings-update-card__actions').boundingBox();
    const starBox = await star.boundingBox();
    expect(actions).not.toBeNull();
    expect(starBox).not.toBeNull();
    expect(starBox!.y).toBeGreaterThanOrEqual(actions!.y + actions!.height);
    expect(starBox!.width).toBeGreaterThan(actions!.width);

    // 页脚 band 必须**左右对称**地铺到卡片内缘。flex-basis 的百分比按内容盒解析、
    // 外边距算完宽度之后才扣，只写 100% 时左边被负外边距推出去、右边却缩不回来，
    // 视觉上是「半边高亮」。实测踩过一次，用几何断言钉住（左右各留 1px 卡片边框）。
    const card = await page.locator('.settings-update-card').boundingBox();
    expect(card).not.toBeNull();
    const insetLeft = starBox!.x - card!.x;
    const insetRight = card!.x + card!.width - (starBox!.x + starBox!.width);
    expect(Math.abs(insetLeft - insetRight)).toBeLessThanOrEqual(1);
    expect(insetLeft).toBeLessThanOrEqual(2);
  });

  test('hovering the star row lights up the whole row, not just the words', async ({ page }) => {
    await openSettings(page);

    const star = page.locator('[data-testid="update-star-cta"]');
    const restBg = await star.evaluate((el) => getComputedStyle(el).backgroundColor);

    await star.hover();
    // 等 140ms 过渡走完再读，否则读到的是中间帧
    await page.waitForTimeout(300);
    const hoverBg = await star.evaluate((el) => getComputedStyle(el).backgroundColor);

    // 整行是**一个** <a>，反馈就得是整行的 —— 只改文字颜色在这条 1000+px 宽的行上
    // 肉眼看不出来，等于把这块点击区藏起来
    expect(hoverBg).not.toBe(restBg);
    // 底色要铺满行宽，不能只有文字那么长
    const box = await star.boundingBox();
    expect(box!.width).toBeGreaterThan(600);
  });

  test('changelog deep-links to the tag once a version is known', async ({ page }) => {
    await stubUpdater(page, {
      ok: true, status: 'downloaded', currentVersion: '0.3.59', latestVersion: '0.3.60',
    });
    await openSettings(page);

    await expect(page.locator('[data-testid="update-link-changelog"]'))
      .toHaveAttribute('href', `${RELEASES_URL}/tag/v0.3.60`);
  });

  test('idle state offers an enabled check button with a still icon', async ({ page }) => {
    await stubUpdater(page, { ok: true, status: 'up-to-date', currentVersion: '0.3.59' });
    await openSettings(page);

    const btn = page.locator('[data-testid="update-check-btn"]');
    await expect(btn).toHaveText(/检查更新|Check for updates/);
    await expect(btn).toBeEnabled();
    // 非忙碌时图标不该转 —— 转了就是在骗用户「正在检查」
    await expect(btn.locator('svg.is-spinning')).toHaveCount(0);
  });

  test('downloading disables the button and spins the icon', async ({ page }) => {
    await stubUpdater(page, {
      ok: true, status: 'downloading', currentVersion: '0.3.59',
      latestVersion: '0.3.60', downloading: true, percent: 42,
    });
    await openSettings(page);

    const btn = page.locator('[data-testid="update-check-btn"]');
    await expect(btn).toBeDisabled();
    await expect(btn.locator('svg.is-spinning')).toHaveCount(1);
    await expect(page.locator('.settings-progress__label')).toContainText('42%');
  });

  test('known version but not yet downloading offers download, not re-check', async ({ page }) => {
    // 主进程 updater.js 会上报 available:true + downloading:false 的组合
    await stubUpdater(page, {
      ok: true, status: 'idle', currentVersion: '0.3.59',
      available: true, latestVersion: '0.3.60', downloading: false,
    });
    await openSettings(page);

    const btn = page.locator('[data-testid="update-check-btn"]');
    // 状态行已经说了「发现新版本」，按钮再说「检查更新」就是自相矛盾：
    // 检查已经做完了，此刻缺的是下载
    await expect(page.locator('.settings-update-card__status')).toHaveText(/v0\.3\.60/);
    await expect(btn).toHaveText(/下载更新|Download update/);
    await expect(btn).toBeEnabled();
    await expect(btn.locator('svg.is-spinning')).toHaveCount(0);
  });

  test('downloaded state turns the card action into restart, with a single CTA', async ({ page }) => {
    await stubUpdater(page, {
      ok: true, status: 'downloaded', currentVersion: '0.3.59', latestVersion: '0.3.60',
    });
    await openSettings(page);

    const btn = page.locator('[data-testid="update-check-btn"]');
    await expect(btn).toHaveText(/立即重启|Restart now/);
    await expect(btn).toBeEnabled();
    // 就绪态只该有一个主 CTA —— 旧的下方 .settings-ready 面板已折叠进卡片
    await expect(page.locator('.settings-ready')).toHaveCount(0);
  });

  test('web build without updater shows the desktop-only hint', async ({ page }) => {
    await openSettings(page);

    await expect(page.locator('[data-testid="update-desktop-only"]')).toBeVisible();
    await expect(page.locator('[data-testid="update-check-btn"]')).toHaveCount(0);
  });
});

/**
 * 深色有两条路，都要成立，且**只有第二条盖得住**：
 *
 *   [data-theme="dark"]                  用户手动选「深色」→ html 带属性
 *   @media (prefers-color-scheme: dark)  「跟随系统」+ 深色系统 → html 无属性
 *
 * 上面那些用例跑在默认浅色下，一条都碰不到这里。tokens.css 的媒体查询那份曾经漏掉
 * amber/red/green/blue/purple 五组语义色，于是这条路上 --amber-bg 回落到浅色 #fdf5e8，
 * Star 引导条 hover 成了浅底 + 浅字（对比度 1.11，字看不见）。默认设置恰恰是「跟随系统」，
 * 手动深色只是显式选择 —— 只在手动深色下截图，就会看到一切正常。
 */
test.describe('Star CTA on a dark OS', () => {
  test.use({ colorScheme: 'dark' });

  test('hover keeps the row readable when the theme follows the system', async ({ page }) => {
    await openSettings(page);

    // 新上下文没有 molio.theme → 默认「跟随系统」→ 走媒体查询那条路
    expect(await page.evaluate(() => document.documentElement.getAttribute('data-theme'))).toBeNull();

    const star = page.locator('[data-testid="update-star-cta"]');
    await star.hover();
    // 等 140ms 过渡走完，否则量到的是中间帧
    await page.waitForTimeout(300);

    const { color, background } = await star.evaluate((el) => {
      const cs = getComputedStyle(el);
      return { color: cs.color, background: cs.backgroundColor };
    });
    expect(contrastRatio(color, background)).toBeGreaterThanOrEqual(4.5);
  });
});

/**
 * 「切换知识库时」窗口行为开关（设计：docs/2026-11-20-kb-switch-window-setting-design.md §4.1）。
 * 纯 localStorage 偏好（key: molio.vaultSwitchWindow），不进 daemon config——
 * 每用例独立 context，localStorage 互不串扰，无需恢复默认值。
 */
test.describe('Vault-switch window setting', () => {
  test('vault-switch window control renders with new-window default', async ({ page }) => {
    await gotoHome(page);
    await clickNav(page, 'settings');
    const group = page.locator('[data-testid="setting-vault-switch-window"]');
    await expect(group).toBeVisible({ timeout: 5_000 });
    await expect(group.locator('[data-testid="setting-vault-switch-new-window"]')).toHaveClass(/is-active/);
    await expect(group.locator('.settings-choice-pill.is-active')).toHaveCount(1);
  });

  test('choosing reuse persists to localStorage and survives reload', async ({ page }) => {
    await gotoHome(page);
    await clickNav(page, 'settings');
    const group = page.locator('[data-testid="setting-vault-switch-window"]');
    await group.locator('[data-testid="setting-vault-switch-reuse"]').click();
    await expect.poll(() => page.evaluate(() => localStorage.getItem('molio.vaultSwitchWindow'))).toBe('reuse');
    await page.reload();
    await expect(page.locator('[data-testid="setting-vault-switch-reuse"]')).toHaveClass(/is-active/);
  });
});

test('dynamic interaction starts on, respects a saved opt-out and syncs across windows', async ({ page, context }) => {
  await openSettings(page);
  const group = page.getByTestId('settings-preferences').getByTestId('setting-dynamic-interaction');
  const on = group.getByTestId('dynamic-interaction-on');
  const off = group.getByTestId('dynamic-interaction-off');
  await expect(on).toHaveAttribute('aria-pressed', 'true');
  const second = await context.newPage();
  try {
    await second.goto('/settings');
    await expect(second.getByTestId('dynamic-interaction-on')).toHaveAttribute('aria-pressed', 'true');
    await off.press('Space');
    await expect(off).toHaveAttribute('aria-pressed', 'true');
    await expect(second.getByTestId('dynamic-interaction-off')).toHaveAttribute('aria-pressed', 'true');
    await page.reload();
    await expect(off).toHaveAttribute('aria-pressed', 'true');
    await second.getByTestId('dynamic-interaction-on').click();
    await expect(on).toHaveAttribute('aria-pressed', 'true');
    await expect(off).toHaveAttribute('aria-pressed', 'false');
    await page.reload();
    await expect(on).toHaveAttribute('aria-pressed', 'true');
  } finally {
    await second.close();
  }
});

test('dynamic interaction reports a window-only change when storage cannot be written', async ({ page }) => {
  await page.addInitScript(() => {
    const write = Storage.prototype.setItem;
    Storage.prototype.setItem = function(key, value) {
      if (key === 'molio.dynamicInteraction') throw new DOMException('Full', 'QuotaExceededError');
      return write.call(this, key, value);
    };
  });
  await openSettings(page);
  const off = page.getByTestId('dynamic-interaction-off');
  await off.click();
  await expect(off).toHaveAttribute('aria-pressed', 'true');
  await expect(page.getByTestId('dynamic-interaction-temporary')).toBeVisible();
  await page.getByTestId('settings-tab-skills').click();
  await page.getByTestId('settings-tab-general').click();
  await expect(off).toHaveAttribute('aria-pressed', 'true');
  await expect(page.getByTestId('dynamic-interaction-temporary')).toBeVisible();
});

test('storage persists opt-out and disables empty cleanup', async ({ page, request }) => {
  test.skip(!!process.env.MOLIO_E2E_REUSE_SERVERS, 'Only clean an isolated fixture');
  await openSettings(page);
  const tab = page.getByTestId('settings-tab-storage');
  const auto = page.getByTestId('storage-auto');
  await tab.click();
  await expect(auto).toBeChecked();
  try {
    await page.route('**/api/storage/auto', (route) => route.fulfill({ status: 503 }), { times: 1 });
    await auto.click();
    await expect(page.getByTestId('storage-panel').getByRole('alert').first()).toBeVisible();
    await expect(auto).toBeEnabled();
    await expect(auto).toBeChecked();
    await auto.uncheck();
    await expect(auto).toBeEnabled();
    await expect(auto).not.toBeChecked();
    await page.reload();
    await tab.click();
    await expect(auto).not.toBeChecked();
    await expect(page.getByTestId('storage-clean')).toBeDisabled();
    await expect(page.getByTestId('storage-idle')).toBeVisible();
    await expect(page.getByTestId('storage-scan')).toBeHidden();
    await expect(auto).not.toBeChecked();
  } finally {
    await request.put('/api/storage/auto', { data: { enabled: true } });
  }
});

test('storage opens from a critical warning and separates category, desktop and reviewed files', async ({
  page,
}) => {
  const pressure = { path: 'C:/Molio', free: 400 * 1024 ** 2 };
  const report = {
    preview: 'preview-1',
    history: [],
    searchModel: 1024,
    voiceModel: 0,
    enabled: true,
    dataDir: pressure.path,
    auditWarning: true,
    free: pressure.free,
    pressure,
    logs: 1024,
    database: 4096,
    models: 1024,
    runtimes: 0,
    recovery: 0,
    cache: 0,
    reusable: 1024,
    eligible: 1024,
    breakdown: { wiki: 0, logs: 1024, downloads: 0 },
    vaults: [{ id: 'v', name: 'Demo', path: 'D:/Notes', bytes: 2048, free: 30 * 1024 ** 3 }],
    pending: 0,
    skipped: 0,
    busy: false,
    last: null,
  };
  await page.addInitScript(() => {
    let cache = Number(sessionStorage.getItem('httpCache') ?? 1024);
    Object.defineProperty(window, '__electron__', {
      value: {
        storage: {
          cacheSize: async () => cache,
          clearCache: async () => {
            const bytes = cache;
            cache = 0;
            sessionStorage.setItem('httpCache', '0');
            return bytes;
          },
        },
      },
      configurable: true,
    });
  });
  const calls: string[] = [];
  await page.route('**/api/storage**', async (route) => {
    const req = route.request(),
      url = new URL(req.url());
    if (url.pathname.endsWith('pressure')) return route.fulfill({ json: pressure });
    if (req.method() === 'GET' && url.pathname.endsWith('legacy'))
      return route.fulfill({
        json: {
          items: [
            {
              file: 'drafts/book.md',
              vault: 'Demo',
              bytes: 512,
              copy: 'wiki/entities/book.md',
              token: 'a'.repeat(64),
            },
          ],
          retained: 1024,
          blocked: 0,
          failed: 0,
        },
      });
    if (req.method() === 'POST') {
      calls.push(url.pathname.endsWith('legacy') ? req.postData()! : url.search);
      if (!url.pathname.endsWith('legacy')) expect(req.headers()['x-molio-preview']).toBe('preview-1');
      const legacy = url.pathname.endsWith('legacy');
      const last = {
        id: 'test-' + calls.length,
        at: Date.now(),
        manual: true,
        bytes: legacy ? 512 : 1024,
        failed: 0,
        details: legacy ? { legacy: 512 } : { logs: 1024 },
      };
      Object.assign(report, {
        logs: 0,
        eligible: 0,
        breakdown: { ...report.breakdown, logs: 0 },
        last,
        history: [last, ...report.history],
      });
      return route.fulfill({ json: report });
    }
    return route.fulfill({ json: report });
  });
  await gotoHome(page);
  const notice = page.getByTestId('storage-notice');
  await expect(notice).toHaveAttribute('data-level', 'critical');
  await notice.locator('button').first().click();
  await expect(page.getByTestId('storage-total')).toHaveText('9 KB');
  await expect(page.getByTestId('storage-audit-warning')).toContainText('审计日志');
  await expect(page.getByTestId('storage-eligible')).toHaveText('2 KB');
  await expect(notice).toBeHidden();
  await page.getByTestId('storage-manage-models').click();
  await expect(page.getByTestId('storage-search-model')).toContainText('1 KB');
  await page.getByTestId('storage-clean').click();
  await expect(page.getByTestId('storage-confirmation')).toContainText('2 KB');
  await page.getByTestId('storage-cancel').click();
  await expect(page.getByTestId('storage-eligible')).toHaveText('2 KB');
  await page.getByTestId('storage-clean-logs').click();
  expect(calls).toEqual([]);
  await page.getByTestId('storage-confirm').click();
  await expect(page.getByTestId('storage-eligible')).toHaveText('1 KB');
  expect(calls).toEqual(['?scope=logs']);
  await page.getByTestId('storage-advanced').click();
  await page.getByTestId('storage-scan').click();
  const remove = page.getByTestId('storage-clean-legacy');
  await expect(remove).toBeDisabled();
  await page.getByTestId('storage-review').getByRole('checkbox').check();
  await remove.click();
  await page.getByTestId('storage-confirm').click();
  await expect(page.getByTestId('storage-review')).toBeHidden();
  expect(JSON.parse(calls[1]!)).toEqual({ tokens: ['a'.repeat(64)] });
  await page.getByTestId('storage-clean').click();
  await page.getByTestId('storage-confirm').click();
  await expect(page.getByTestId('storage-freed')).toContainText('1 KB');
  await expect(page.getByTestId('storage-eligible')).toHaveText('0 B');
  await expect(page.getByTestId('storage-clean')).toBeDisabled();
  expect(calls).toHaveLength(2);
  await page.reload();
  await page.getByTestId('settings-tab-storage').click();
  await page.getByTestId('storage-advanced').click();
  await page.getByTestId('storage-records').click();
  await expect(page.getByTestId('storage-receipt').first()).toContainText('1 KB');
  await expect(page.getByTestId('storage-receipt')).toHaveCount(3);
});

test('storage rejects an expired preview before clearing desktop cache and merges successful receipts', async ({
  page,
}) => {
  const report = {
    preview: 'p',
    history: [],
    searchModel: 0,
    voiceModel: 0,
    enabled: true,
    dataDir: 'C:/Test',
    free: 9000000000,
    pressure: null,
    logs: 1024,
    database: 4096,
    models: 0,
    runtimes: 0,
    recovery: 0,
    cache: 512,
    reusable: 0,
    eligible: 1024,
    breakdown: { wiki: 0, logs: 1024, downloads: 0 },
    vaults: [],
    pending: 0,
    skipped: 0,
    busy: false,
    last: null,
  };
  await page.addInitScript(() => {
    Object.defineProperty(window, '__electron__', {
      value: {
        storage: {
          cacheSize: async () => (sessionStorage.getItem('cleared') ? 0 : 1024),
          clearCache: async (receiptId: string) => {
            sessionStorage.setItem('cleared', receiptId);
            return 1024;
          },
        },
      },
      configurable: true,
    });
  });
  let failure = 409;
  await page.route('**/api/storage**', async (route) => {
    const req = route.request(),
      url = new URL(req.url());
    if (url.pathname.endsWith('pressure'))
      return route.fulfill({ body: 'null', contentType: 'application/json' });
    if (req.method() === 'POST') {
      expect(url.search).toBe('?scope=all');
      if (failure) return route.fulfill({ status: failure });
      const last = {
        id: 'combined',
        at: Date.now(),
        manual: true,
        bytes: 1024,
        failed: 0,
        details: { logs: 1024 },
      };
      Object.assign(report, {
        logs: 0,
        eligible: 0,
        breakdown: { ...report.breakdown, logs: 0 },
        last,
        history: [last],
      });
    }
    return route.fulfill({ json: report });
  });
  await openSettings(page);
  const open = page.getByTestId('settings-tab-storage');
  await open.click();
  const clean = page.getByTestId('storage-clean');
  await clean.click();
  await page.getByTestId('storage-confirm').click();
  await expect(page.getByTestId('storage-error')).toBeVisible();
  await expect(clean).toBeDisabled();
  expect(await page.evaluate(() => sessionStorage.getItem('cleared'))).toBeNull();
  failure = 507;
  await page.reload();
  await open.click();
  await clean.click();
  await page.getByTestId('storage-confirm').click();
  await expect(page.getByTestId('storage-error')).toContainText('审计日志');
  expect(await page.evaluate(() => sessionStorage.getItem('cleared'))).toBeNull();
  failure = 0;
  await page.reload();
  await open.click();
  await clean.click();
  await page.getByTestId('storage-confirm').click();
  await expect(page.getByTestId('storage-freed')).toContainText('2 KB');
  await expect(page.getByTestId('storage-total')).toHaveText('4.5 KB');
  expect(await page.evaluate(() => sessionStorage.getItem('cleared'))).toBe('combined');
  await page.reload();
  await open.click();
  await page.getByTestId('storage-advanced').click();
  await page.getByTestId('storage-records').click();
  await expect(page.getByTestId('storage-receipt')).toHaveCount(1);
  await expect(page.getByTestId('storage-receipt')).toContainText('2 KB');
});

test('storage reminder dismissal persists across navigation, stronger warnings can still appear', async ({
  page,
}) => {
  let free = 4 * 1024 ** 3;
  await page.route('**/api/storage/pressure', (route) => route.fulfill({ json: { path: 'C:/Molio', free } }));
  await gotoHome(page);
  const notice = page.getByTestId('storage-notice');
  await expect(notice).toHaveAttribute('data-level', 'low');
  await notice.locator('button').last().click();
  const checked = page.waitForResponse((res) => res.url().endsWith('/storage/pressure'));
  await page.reload();
  await checked;
  await expect(notice).toBeHidden();
  free = 1.5 * 1024 ** 3;
  await page.reload();
  await expect(notice).toHaveAttribute('data-level', 'urgent');
});

test('settings align all five panels, group preferences and keep update diagnostics collapsed', async ({
  page,
}) => {
  await page.addInitScript(() => {
    Object.defineProperty(window, 'updater', {
      configurable: true,
      value: {
        getState: async () => ({ ok: false, error: 'ENOENT: /tmp/preview/app-update.yml' }),
        onStateChanged: () => () => {},
      },
    });
  });
  await page.setViewportSize({ width: 1440, height: 900 });
  await openSettings(page);
  const group = page.getByTestId('settings-preferences');
  await expect(group.getByTestId('lang-zh')).toBeVisible();
  await expect(group.getByTestId('theme-system')).toBeVisible();
  await expect(group.getByTestId('setting-vault-switch-window')).toBeVisible();
  const details = page.getByTestId('settings-update-error');
  await expect(details.locator('code')).toBeHidden();
  await details.locator('summary').click();
  await expect(details.locator('code')).toContainText('app-update.yml');
  const ref = (await group.boundingBox())!;
  expect(ref.width).toBeLessThanOrEqual(960);
  for (const [tab, selector] of [
    ['runtimes', '.rt-shell'],
    ['skills', '.sk-shell'],
    ['channels', '.channels-shell'],
    ['storage', '.storage'],
  ] as const) {
    await page.getByTestId('settings-tab-' + tab).click();
    const pane = page.locator(selector).first();
    await expect(pane).toBeVisible();
    const box = (await pane.boundingBox())!;
    expect(Math.abs(box.x - ref.x)).toBeLessThanOrEqual(1);
    expect(Math.abs(box.width - ref.width)).toBeLessThanOrEqual(1);
  }
  await expect(page.getByTestId('storage-empty')).toBeVisible();
  await page.getByTestId('storage-empty').click();
  await expect(page.getByTestId('storage-empty-row').first()).toBeVisible();
  await page.getByTestId('storage-manage-tools').click();
  await expect(page.getByTestId('offline-docling')).toBeInViewport();
});

test('settings keep controls reachable in narrow windows and expand one channel at a time', async ({
  page,
}) => {
  await page.emulateMedia({ colorScheme: 'light' });
  await page.setViewportSize({ width: 1210, height: 814 });
  await openSettings(page);
  const tab = (key: string) => page.getByTestId('settings-tab-' + key).click();
  const checkWidth = async () => {
    const content = page.locator('.settings-content');
    expect(await content.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
  };
  for (const key of ['general', 'runtimes', 'storage', 'skills', 'channels']) {
    await tab(key);
    if (key === 'runtimes') await expect(page.getByTestId('runtime-codex')).toBeAttached();
    if (key === 'storage') await expect(page.getByTestId('storage-total')).toBeVisible();
    await checkWidth();
  }
  await page.getByTestId('channel-weixin').click();
  await expect(page.locator('.channels-select').first()).toBeVisible();
  await page.getByTestId('channel-feishu').click();
  await expect(page.getByTestId('channel-weixin')).toHaveAttribute('aria-expanded', 'false');
  await expect(page.locator('.channels-card--feishu')).toBeVisible();
  await page.setViewportSize({ width: 490, height: 850 });
  await checkWidth();
  await page.getByTestId('channel-feishu').click();
  await expect(page.locator('.channels-card')).toHaveCount(0);
  await tab('general');
  await page.getByTestId('theme-dark').click();
  await page.getByTestId('lang-en').click();
  try {
    await expect(page.getByTestId('lang-en')).toHaveClass(/is-active/);
    for (const key of ['general', 'runtimes', 'skills', 'channels', 'storage']) {
      await tab(key);
      if (key === 'runtimes') await expect(page.getByTestId('runtime-codex')).toBeAttached();
      if (key === 'storage') await expect(page.getByTestId('storage-total')).toBeVisible();
      await checkWidth();
    }
  } finally {
    await tab('general');
    await page.getByTestId('lang-zh').click();
    await page.getByTestId('theme-system').click();
  }
});

test('offline settings show origins and manage downloads without removing files', async ({ page }) => {
  await page.addInitScript(() => {
    (window as any).__MOLIO_TEST_FORCE_PRELOAD_TOAST__ = true;
  });
  let search = 'ready';
  let tool = 'dismissed';
  const actions: string[] = [];
  await page.route('**/api/vec-preload/**', (route) => {
    const action = route.request().url().split('/').pop()!;
    if (action === 'status') return route.fulfill({ json: { state: search } });
    actions.push('search/' + action);
    search = action === 'dismiss' ? 'dismissed' : 'ready';
    return route.fulfill({ json: { ok: true } });
  });
  await page.route('**/api/preload/**', (route) => {
    const action = route.request().url().split('/').pop()!;
    if (action === 'status')
      return route.fulfill({ json: { statuses: { docling: { status: tool, progress: 32 } } } });
    if (action === 'footprint')
      return route.fulfill({ json: { environment: 2000000, python: 0, shared: 3000000 } });
    actions.push('docling/' + action);
    if (action === 'start') {
      tool = tool === 'paused' ? 'downloaded' : 'preloading';
      return route.fulfill({
        contentType: 'text/event-stream',
        body: 'data: {"skill":"docling","status":"preloading","progress":32}\n\n',
      });
    }
    tool = action === 'pause' ? 'paused' : action === 'dismiss' ? 'dismissed' : 'missing';
    return route.fulfill({ json: { ok: true } });
  });
  await page.goto('/settings');
  const row = page.getByTestId('offline-search');
  await expect(row).toHaveAttribute('data-state', 'ready', { timeout: 2500 });
  await row.locator('summary').click();
  await expect(row).toContainText('Xenova/bge-small-zh-v1.5');
  const doc = page.getByTestId('offline-docling');
  await doc.locator('summary').click();
  await expect(doc).toContainText('PyPI');
  await expect(doc.getByTestId('docling-shared')).toContainText('2.86 MB');
  await expect(row.locator('a').first()).toHaveAttribute(
    'href',
    'https://huggingface.co/BAAI/bge-small-zh-v1.5',
  );
  expect(actions).toEqual([]);
  await row.getByTestId('search-disable').click();
  await row.getByTestId('search-enable').click();
  await expect(row).toHaveAttribute('data-state', 'ready');
  await doc.getByTestId('docling-remind').click();
  await expect(page.locator('.preload-toast')).toBeHidden();
  await doc.getByTestId('docling-dismiss').click();
  await doc.getByTestId('docling-remind').click();
  await doc.getByTestId('docling-start').click();
  await expect(doc.locator('progress')).toHaveJSProperty('value', 32);
  await doc.getByTestId('docling-pause').click();
  await expect(doc).toHaveAttribute('data-state', 'paused');
  await doc.getByTestId('docling-start').click();
  await expect(doc).toHaveAttribute('data-state', 'downloaded');
  await expect(doc.getByTestId('docling-start')).toHaveCount(0);
  expect(actions).toEqual([
    'search/dismiss',
    'search/undismiss',
    'docling/undismiss',
    'docling/dismiss',
    'docling/undismiss',
    'docling/start',
    'docling/pause',
    'docling/start',
  ]);
});

test('offline settings respect disabled search and an external Docling install on narrow screens', async ({
  page,
}) => {
  await page.setViewportSize({ width: 490, height: 800 });
  await page.route('**/api/vec-preload/status', (route) => route.fulfill({ json: { state: 'disabled' } }));
  await page.addInitScript(() => {
    (window as any).__electron__ = {
      showItemInFolder: async (path: string) => { (window as any).revealed = path; },
    };
  });
  const path = 'C:/Python/' + 'long'.repeat(40) + '/docling.exe';
  await page.route('**/api/preload/status', (route) =>
    route.fulfill({ json: { statuses: { docling: { status: 'installed', path } } } }),
  );
  await page.route('**/api/preload/footprint', (route) => route.fulfill({ status: 503 }));
  await page.goto('/settings');
  const doc = page.getByTestId('offline-docling');
  await expect(doc).toHaveAttribute('data-state', 'installed');
  await expect(page.getByTestId('offline-search')).toHaveAttribute('data-state', 'disabled');
  await expect(page.getByTestId('search-enable')).toHaveCount(0);
  await expect(doc.getByTestId('docling-start')).toHaveCount(0);
  await doc.locator('summary').click();
  await expect(doc.locator('code')).toHaveText(path);
  await doc.getByTestId('docling-reveal').click();
  expect(await page.evaluate(() => (window as any).revealed)).toBe(path);
  await expect(doc.getByRole('alert')).toBeVisible();
  expect(
    await page.locator('.settings-content').evaluate((el) => el.scrollWidth - el.clientWidth),
  ).toBeLessThanOrEqual(1);
});

test('storage distinguishes all libraries, one library, unavailable paths and protected Docling caches', async ({
  page,
}) => {
  const a = { id: 'a', name: '项目甲', path: 'D:/Notes/A', bytes: 4096, eligible: 1024, free: 102400 };
  const b = { id: 'b', name: '项目乙', path: 'E:/Notes/B', bytes: 2048, eligible: 2048, free: 102400 };
  const offline = {
    id: 'c',
    name: '移动盘',
    path: 'F:/' + 'long-path/'.repeat(12),
    bytes: null,
    eligible: 0,
    free: null,
    reason: 'unavailable',
  };
  const report = {
    preview: 'multi',
    history: [],
    enabled: true,
    dataDir: 'C:/Molio',
    free: 123456,
    pressure: null,
    logs: 0,
    database: 4096,
    models: 0,
    runtimes: 0,
    recovery: 0,
    cache: 0,
    reusable: 0,
    eligible: 3072,
    breakdown: { wiki: 3072, logs: 0, downloads: 0 },
    doclingShared: 3000000,
    vaults: [a, b, offline],
    pending: 0,
    skipped: 0,
    busy: false,
    last: null,
  };
  const calls: string[] = [];
  await page.route('**/api/storage**', async (route) => {
    const req = route.request();
    const url = new URL(req.url());
    if (url.pathname.endsWith('pressure'))
      return route.fulfill({ body: 'null', contentType: 'application/json' });
    if (req.method() === 'POST') {
      calls.push(url.search);
      expect(req.headers()['x-molio-preview']).toBe('multi');
      const last = {
        id: 'one',
        manual: true,
        at: Date.now(),
        bytes: 0,
        failed: 0,
        vault: b.name,
        details: { wiki: 0 },
        deferred: [{ name: b.name, reason: 'locked' }],
      };
      Object.assign(report, {
        last,
        history: [last],
        eligible: 1024,
        breakdown: { ...report.breakdown, wiki: 1024 },
        vaults: [a, { ...b, eligible: 0, reason: 'locked' }, offline],
      });
    }
    return route.fulfill({ json: report });
  });
  await openSettings(page);
  await page.getByTestId('settings-tab-storage').click();
  await expect(page.getByTestId('storage-total')).toHaveText('10 KB');
  await expect(page.getByTestId('storage-shared')).toContainText('2.86 MB');
  await expect(page.getByTestId('storage-shared').getByRole('button')).toHaveCount(0);
  const row = (id: string) => page.getByTestId('storage-vault-' + id);
  await expect(row('c')).toContainText('知识库不可用');
  await expect(row('c')).not.toContainText('0 B');
  await expect(row('c').getByRole('button')).toHaveCount(0);
  const dialog = page.getByTestId('storage-confirmation');
  for (const key of ['storage-clean', 'storage-clean-wiki']) {
    await page.getByTestId(key).click();
    await expect(dialog).toContainText('所有知识库');
    await expect(dialog).toContainText(a.name);
    await expect(dialog).toContainText(b.name);
    await page.getByTestId('storage-cancel').click();
  }
  await page.setViewportSize({ width: 490, height: 850 });
  await row('b').getByRole('button').click();
  await expect(dialog).toContainText(b.name);
  await expect(dialog).toContainText('2 KB');
  await expect(dialog).not.toContainText(a.name);
  expect(
    await page.locator('.settings-content').evaluate((el) => el.scrollWidth - el.clientWidth),
  ).toBeLessThanOrEqual(1);
  expect(calls).toEqual([]);
  await page.getByTestId('storage-confirm').click();
  await expect(page.getByTestId('storage-freed')).toContainText('构建');
  await expect(page.getByTestId('storage-eligible')).toHaveText('1 KB');
  await expect(row('a').getByRole('button')).toBeEnabled();
  await expect(row('b').getByRole('button')).toHaveCount(0);
  expect(calls).toEqual(['?scope=vault&vaultId=b']);
  await page.getByTestId('storage-advanced').click();
  await page.getByTestId('storage-records').click();
  await expect(page.getByTestId('storage-receipt')).toContainText('构建');
});

test('storage cleans one real temporary library and preserves the other library on disk', async ({
  page,
  request,
}) => {
  test.skip(!!process.env.MOLIO_E2E_REUSE_SERVERS, 'Requires the isolated test daemon');
  const fs = await import('node:fs');
  const { join } = await import('node:path');
  const { tmpdir } = await import('node:os');
  const { createHash, randomUUID } = await import('node:crypto');
  const root = fs.mkdtempSync(join(tmpdir(), 'molio-e2e-storage-'));
  const ids: string[] = [];
  const previous = await (await request.get('/api/storage/auto')).json();
  const create = async (name: string) => {
    const path = join(root, name);
    const res = await request.post('/api/knowledge/vaults', { data: { name, path } });
    expect(res.status()).toBe(201);
    const { id } = await res.json();
    ids.push(id);
    const job = randomUUID();
    const dir = join(path, '.molio/wiki-build/jobs', job);
    const file = 'docling/book.md';
    fs.mkdirSync(join(dir, 'docling'), { recursive: true });
    fs.mkdirSync(join(path, 'wiki'), { recursive: true });
    const published = join(path, 'wiki/INDEX.md');
    fs.writeFileSync(published, name);
    const content = Buffer.alloc(2048, 65);
    const doc = join(dir, file);
    fs.writeFileSync(doc, content);
    fs.writeFileSync(join(path, 'wiki/book.md'), content);
    const past = new Date(Date.now() - 60000);
    fs.utimesSync(doc, past, past);
    const hash = createHash('sha256').update(content).digest('hex');
    const manifest = JSON.stringify({ file, hash, bytes: content.length });
    const manifestHash = createHash('sha256').update(manifest).digest('hex');
    fs.writeFileSync(join(dir, 'job.json'), JSON.stringify({ job, started: past }));
    fs.writeFileSync(join(dir, 'generated.jsonl'), manifest);
    fs.writeFileSync(
      join(dir, 'complete.json'),
      JSON.stringify({ job, completedAt: Date.now(), manifestHash }),
    );
    return { doc, published, name, row: page.getByTestId('storage-vault-' + id) };
  };
  try {
    expect((await request.put('/api/storage/auto', { data: { enabled: false } })).ok()).toBe(true);
    const a = await create('项目笔记');
    const b = await create('研究资料');
    await openSettings(page);
    await page.getByTestId('settings-tab-storage').click();
    await expect(a.row.getByRole('button')).toBeEnabled();
    await b.row.getByRole('button').click();
    await expect(page.getByTestId('storage-confirmation')).toContainText(b.name);
    await page.screenshot({ animations: 'disabled', path: test.info().outputPath('storage-confirm.png') });
    await page.getByTestId('storage-confirm').click();
    await expect(page.getByTestId('storage-freed')).toContainText('2 KB');
    await expect(b.row.getByRole('button')).toHaveCount(0);
    await expect(a.row.getByRole('button')).toBeEnabled();
    await expect(page.getByTestId('storage-auto')).not.toBeChecked();
    expect(fs.existsSync(b.doc)).toBe(false);
    expect(fs.readFileSync(join(b.published, '..', 'book.md'))).toEqual(Buffer.alloc(2048, 65));
    expect(fs.readFileSync(a.doc)).toEqual(Buffer.alloc(2048, 65));
    for (const v of [a, b]) expect(fs.readFileSync(v.published, 'utf8')).toBe(v.name);
    const report = await (await request.get('/api/storage')).json();
    expect(report.history[0]).toMatchObject({ vault: b.name, bytes: 2048, manual: true });
    const { id } = report.history[0];
    await page.getByTestId('storage-advanced').click();
    await page.getByTestId('storage-records').click();
    await expect(page.getByTestId('storage-audit')).toContainText(report.auditDir);
    await expect(page.getByTestId('storage-receipt').first()).toContainText(id);
    expect(report.auditDir).toBe(join(report.dataDir, 'storage-audit'));
    const trace = fs.readFileSync(join(report.auditDir, 'daemon.jsonl'), 'utf8')
      .trim().split('\n').map(line => JSON.parse(line)).filter(entry => entry.id === id);
    expect(trace[0]).toMatchObject({ trigger: 'manual', scope: 'vault', vaultId: ids[1] });
    expect(trace.map(entry => entry.event)).toEqual(['begin', 'intent', 'deleted', 'completed']);
    expect(trace[2]).toMatchObject({ file: b.doc, bytes: 2048 });
  } finally {
    for (const id of ids) await request.delete('/api/knowledge/vaults/' + id);
    await request.put('/api/storage/auto', { data: previous });
    fs.rmSync(root, { recursive: true, force: true });
  }
});
