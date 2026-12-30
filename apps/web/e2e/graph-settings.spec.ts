import { test, expect } from '@playwright/test';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { clickNav } from './helpers/navigation';

/**
 * @area graph
 * @priority P2
 */

const DAEMON_API = `http://localhost:${process.env.MOLIO_E2E_DAEMON_PORT ?? '3100'}/api`;

/** fetch with a hard timeout so beforeAll never hangs if daemon is unreachable */
async function fetchWithTimeout(url: string, init: RequestInit = {}, ms = 10_000) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), ms);
  try {
    return await fetch(url, { ...init, signal: ctrl.signal });
  } finally {
    clearTimeout(timer);
  }
}

let testVaultPath: string;
let vaultId: string;
const vaultName = `e2e-graph-${Date.now()}`;

test.beforeAll(async () => {
  // Purge any stale vaults left over from crashed runs
  try {
    const list = await fetchWithTimeout(`${DAEMON_API}/knowledge/vaults`);
    const { vaults } = await list.json();
    for (const v of vaults as { id: string; name: string }[]) {
      if (v.name.startsWith('e2e-graph-')) {
        await fetchWithTimeout(`${DAEMON_API}/knowledge/vaults/${v.id}`, { method: 'DELETE' }).catch(() => {});
      }
    }
  } catch { /* daemon might not be running yet */ }

  // Create a temporary vault directory with a test markdown file
  testVaultPath = mkdtempSync(join(tmpdir(), 'molio-e2e-graph-'));
  writeFileSync(
    join(testVaultPath, 'test-node.md'),
    '---\ntype: concept\n---\n# Test Node\n\n[[another-node]]\n\n[[comparison]]\n',
  );
  writeFileSync(
    join(testVaultPath, 'another-node.md'),
    '---\ntype: overview\n---\n# Another Node\n\nLinked content.\n',
  );
  writeFileSync(join(testVaultPath, 'comparison.md'), '---\ntype: comparison\n---\n# Comparison\n\n[[another-node]]\n');

  // Create the vault via daemon API
  const res = await fetchWithTimeout(`${DAEMON_API}/knowledge/vaults`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: vaultName, path: testVaultPath }),
  });
  const vault = await res.json();
  vaultId = vault.id;
});

test.afterAll(async () => {
  if (vaultId) {
    await fetchWithTimeout(`${DAEMON_API}/knowledge/vaults/${vaultId}`, { method: 'DELETE' }).catch(() => {});
  }
  if (testVaultPath) {
    rmSync(testVaultPath, { recursive: true, force: true });
  }
});

test.describe('Graph Settings Panel', () => {
  test.beforeEach(async ({ page }) => {
    // Set vault in localStorage before the app loads so vaultStore picks it up
    await page.addInitScript((id) => {
      localStorage.setItem('molio.activeVaultId', id);
    }, vaultId);
  });

  test('pixi canvas renders when graph data loads', async ({ page }) => {
    await page.goto(`/knowledge?vault=${vaultId}`);
    await clickNav(page, 'graph');
    await expect(page.locator('.graph-page')).toBeVisible({ timeout: 5_000 });

    // Wait for graph data (settings button appears when a vault is active),
    // then the PixiJS engine must attach a canvas to the container.
    await expect(page.locator('.graph-settings-btn')).toBeVisible({ timeout: 10_000 });
    await expect(page.locator('[data-testid="graph-canvas"] canvas')).toBeVisible({ timeout: 10_000 });
  });

  test('settings button opens and closes panel', async ({ page }) => {
    await page.goto(`/knowledge?vault=${vaultId}`);
    await clickNav(page, 'graph');
    await expect(page.locator('.graph-page')).toBeVisible({ timeout: 5_000 });

    // Settings button appears once vault is selected (even before graph data loads)
    const btn = page.locator('.graph-settings-btn');
    await expect(btn).toBeVisible({ timeout: 10_000 });

    // Click to open — panel appears once graph data loads
    await btn.click();
    const panel = page.locator('.graph-settings-panel');
    await expect(panel).toBeVisible({ timeout: 10_000 });

    // Button should have is-active class when panel is open
    await expect(btn).toHaveClass(/is-active/);

    // Click again to close
    await btn.click();
    await expect(panel).not.toBeVisible({ timeout: 3_000 });
  });

  test('tab switching works', async ({ page }) => {
    await page.goto(`/knowledge?vault=${vaultId}`);
    await clickNav(page, 'graph');
    await expect(page.locator('.graph-page')).toBeVisible({ timeout: 5_000 });

    // Open settings (wait for graph data to load so panel appears)
    await page.locator('.graph-settings-btn').click();
    const panel = page.locator('.graph-settings-panel');
    await expect(panel).toBeVisible({ timeout: 10_000 });

    // Click each tab and verify it becomes active
    for (const tab of ['筛选', '外观', '力度', '图例']) {
      await panel.locator('.graph-settings__tab', { hasText: tab }).click();
      await expect(panel.locator('.graph-settings__tab.is-active')).toHaveText(tab);
    }
  });

  test('type colors, optional community colors and the legend follow the saved preference', async ({ page }) => {
    await page.goto('/knowledge?vault=' + vaultId);
    await clickNav(page, 'graph');
    const panel = page.locator('.graph-settings-panel');
    const colors = () => page.evaluate(() => {
      type Node = { nodeType: string };
      const engine = (window as unknown as {
        __graphEngine?: { nodes: Node[]; colorOfNode(n: Node): string };
      }).__graphEngine;
      return engine ? Object.fromEntries(engine.nodes.map(n => [n.nodeType, engine.colorOfNode(n)])) : {};
    });
    await expect.poll(colors, { timeout: 15_000 }).toEqual({
      concept: '#8B5CF6', overview: '#8899AA', comparison: '#D97706',
    });
    await page.locator('.graph-settings-btn').click();
    await panel.getByTestId('graph-tab-legend').click();
    await expect(panel.locator('.graph-legend__item')).toHaveCount(3);
    await panel.getByTestId('graph-tab-appearance').click();
    await panel.getByTestId('graph-theme-select').selectOption('light');
    await panel.getByTestId('graph-color-by-select').selectOption('community');
    await expect.poll(async () => [...new Set(Object.values(await colors()))]).toEqual(['#3A5F8A']);
    await panel.getByTestId('graph-tab-legend').click();
    await expect(panel.getByTestId('graph-community-hint')).toBeVisible();
    // 筛选后只剩两篇，既不回退到类型色，也不冒用原社区的颜色。
    await panel.getByTestId('graph-tab-filter').click();
    await expect(panel.locator('.graph-settings__checkbox-dot')).toHaveCount(0);
    await panel.getByTestId('graph-type-opinion').uncheck();
    await expect.poll(colors).toEqual({ concept: '#5C5C5C', overview: '#5C5C5C' });
    await panel.getByTestId('graph-type-opinion').check();
    await expect.poll(async () => [...new Set(Object.values(await colors()))]).toEqual(['#3A5F8A']);
    await expect.poll(() => page.evaluate(() => JSON.parse(localStorage.getItem('molio.graph.settings') || '{}').colorBy)).toBe('community');
    await page.reload();
    await clickNav(page, 'graph');
    await page.locator('.graph-settings-btn').click();
    await panel.getByTestId('graph-tab-appearance').click();
    await expect(panel.getByTestId('graph-color-by-select')).toHaveValue('community');
    await expect.poll(async () => [...new Set(Object.values(await colors()))]).toEqual(['#3A5F8A']);
    await panel.getByTestId('graph-color-by-select').selectOption('type');
    await expect.poll(async () => new Set(Object.values(await colors())).size).toBe(3);
  });

  test('disabling the last visible type cannot silently re-enable every type', async ({ page }) => {
    await page.goto('/knowledge?vault=' + vaultId);
    await clickNav(page, 'graph');
    await page.locator('.graph-settings-btn').click();
    const last = page.getByTestId('graph-type-document');
    await page.getByTestId('graph-type-opinion').uncheck();
    await page.getByTestId('graph-type-knowledge').uncheck();
    await expect(last).toBeChecked();
    await expect(last).toBeDisabled();
    await page.getByTestId('graph-tab-legend').click();
    await expect(page.locator('.graph-legend__item')).toHaveText(['文档 / 源文件']);
    await page.getByTestId('graph-tab-filter').click();
    await page.getByTestId('graph-type-knowledge').check();
    await expect(last).toBeEnabled();
  });

  test('force sliders exist and are interactive', async ({ page }) => {
    await page.goto(`/knowledge?vault=${vaultId}`);
    await clickNav(page, 'graph');
    await expect(page.locator('.graph-page')).toBeVisible({ timeout: 5_000 });

    // Open settings, switch to forces tab
    await page.locator('.graph-settings-btn').click();
    const panel = page.locator('.graph-settings-panel');
    await expect(panel).toBeVisible({ timeout: 10_000 });
    await panel.locator('.graph-settings__tab', { hasText: '力度' }).click();

    // Verify all 4 force sliders exist
    const sliders = panel.locator('.graph-settings__range');
    await expect(sliders).toHaveCount(4);

    // Verify labels
    await expect(panel).toContainText('向心力');
    await expect(panel).toContainText('排斥力');
    await expect(panel).toContainText('连线拉力');
    await expect(panel).toContainText('连线距离');
  });

  /**
   * 「恢复默认设置」——图谱设置改乱了（关掉孤立节点、换了主题、拖歪了力参数）一键回出厂。
   * 对齐 Obsidian 的 Restore default settings：常驻底栏、不弹确认。
   * 断言走 localStorage（设置的唯一真相），同时验 UI 也真的跟着回位了。
   */
  test('restore defaults: resets filter/appearance/forces and persists', async ({ page }) => {
    await page.goto(`/knowledge?vault=${vaultId}`);
    await clickNav(page, 'graph');
    await expect(page.locator('.graph-page')).toBeVisible({ timeout: 5_000 });

    const readStored = () =>
      page.evaluate(() => {
        const raw = localStorage.getItem('molio.graph.settings');
        return raw ? JSON.parse(raw) : null;
      });

    await page.locator('.graph-settings-btn').click();
    const panel = page.locator('.graph-settings-panel');
    await expect(panel).toBeVisible({ timeout: 10_000 });

    // ① 改筛选：取消「孤立节点」
    const orphans = panel.locator('.graph-settings__checkbox').filter({ hasText: '孤立节点' }).locator('input');
    await expect(orphans).toBeChecked();
    await orphans.uncheck();
    await expect.poll(async () => (await readStored())?.showOrphans).toBe(false);

    // ② 改外观：主题换深色，显式开启按社区着色
    await panel.locator('.graph-settings__tab', { hasText: '外观' }).click();
    await panel.locator('[data-testid="graph-theme-select"]').selectOption('dark');
    await expect.poll(async () => (await readStored())?.theme).toBe('dark');
    const colorBySelect = panel.locator('[data-testid="graph-color-by-select"]');
    await expect(colorBySelect).toHaveValue('type');
    await colorBySelect.selectOption('community');
    await expect.poll(async () => (await readStored())?.colorBy).toBe('community');
    await panel.locator('.graph-settings__tab', { hasText: '图例' }).click();
    await expect(panel.getByTestId('graph-community-hint')).toBeVisible();

    // ③ 改力度：拖动排斥力
    await panel.locator('.graph-settings__tab', { hasText: '力度' }).click();
    const repel = panel.locator('.graph-settings__group').filter({ hasText: '排斥力' }).locator('input[type="range"]');
    const repelBefore = (await readStored())?.forces?.repelStrength;
    await repel.fill('-10');
    await expect.poll(async () => (await readStored())?.forces?.repelStrength).not.toBe(repelBefore);

    // ④ 恢复默认：底栏按钮常驻（切到任一 tab 都点得到）
    await panel.locator('[data-testid="graph-settings-reset"]').click();

    // 落盘有 300ms 防抖 —— 先等其中一项回位，再整体断言
    await expect.poll(async () => (await readStored())?.showOrphans).toBe(true);
    const stored = await readStored();
    expect(stored.showOrphans).toBe(true);
    expect(stored.showDeadLinks).toBe(true);
    expect(stored.theme).toBe('system');
    expect(stored.colorBy).toBe('type');
    expect(stored.nodeScale).toBe(1);
    expect(stored.edgeWidth).toBe(0.8);
    expect(stored.forces.repelStrength).toBe(-120);

    // UI 也回位了（面板不关、停在当前 tab，用户能立刻看到效果）
    await expect(panel).toBeVisible();
    await panel.locator('.graph-settings__tab', { hasText: '力度' }).click();
    // 排斥力 step=1 → 滑块按整数展示（SliderControl 的 format 分支）
    await expect(panel.locator('.graph-settings__group').filter({ hasText: '排斥力' })).toContainText('-120');
    await panel.locator('.graph-settings__tab', { hasText: '筛选' }).click();
    await expect(orphans).toBeChecked();
  });

  test('old info button is removed', async ({ page }) => {
    await page.goto(`/knowledge?vault=${vaultId}`);
    await clickNav(page, 'graph');
    await expect(page.locator('.graph-page')).toBeVisible({ timeout: 5_000 });

    // The old .graph-info-btn should NOT exist
    await expect(page.locator('.graph-info-btn')).not.toBeAttached({ timeout: 3_000 });
  });

  test('settings button follows explicit dark theme on a light OS', async ({ page }) => {
    // Force explicit 深色 before the app loads, so graph chrome must go dark
    // even though Playwright's default OS color scheme is light.
    await page.addInitScript(() => {
      localStorage.setItem('molio.theme', 'dark');
    });
    await page.goto(`/knowledge?vault=${vaultId}`);
    await clickNav(page, 'graph');
    await expect(page.locator('.graph-page')).toBeVisible({ timeout: 5_000 });

    const btn = page.locator('.graph-settings-btn');
    await expect(btn).toBeVisible({ timeout: 10_000 });

    // Dark chrome from the [data-theme="dark"] graph rules, not the light default
    const bg = await btn.evaluate((el) => getComputedStyle(el).backgroundColor);
    expect(bg).toBe('rgba(40, 40, 50, 0.8)');
  });
});

/**
 * Graph interaction tests (search / camera / minimap).
 *
 * 依赖 DEV 调试句柄 `window.__graphEngine`（GraphPage 仅在 import.meta.env.DEV
 * 下挂载）——Playwright webServer 起的是 `pnpm dev`，句柄可用；
 * 若未来 CI 改用 build+preview，需给画布另加可断言的 data 属性。
 */
test.describe('Graph Interactions', () => {
  test.beforeEach(async ({ page }) => {
    await page.addInitScript((id) => {
      localStorage.setItem('molio.activeVaultId', id);
    }, vaultId);
  });

  async function gotoGraphWithEngine(page: import('@playwright/test').Page) {
    await page.goto(`/knowledge?vault=${vaultId}`);
    await clickNav(page, 'graph');
    await expect(page.locator('.graph-page')).toBeVisible({ timeout: 5_000 });
    // 搜索默认折叠为 🔍 图标——点开展开输入框（引擎就绪 + 数据加载完成）
    await page.locator('[data-testid="graph-search-open"]').click();
    await expect(page.locator('[data-testid="graph-search-input"]')).toBeVisible({ timeout: 15_000 });
    // 等初始布局 + 1.5s refit 定时器窗口过去，避免相机动画干扰断言
    await page.waitForFunction(
      () => (window as unknown as { __graphEngine?: unknown }).__graphEngine != null,
      undefined,
      { timeout: 10_000 },
    );
    await page.waitForTimeout(1_800);
  }

  test('search locates node: smooth zoom to k=1.5 and selection', async ({ page }) => {
    await gotoGraphWithEngine(page);

    const input = page.locator('[data-testid="graph-search-input"]');
    await input.fill('test');

    // 节点 label = 文件 basename（daemon routes/graph.ts），fixture 为 test-node.md
    const option = page.locator('[data-testid="graph-search-option"]', { hasText: 'test-node' });
    await expect(option).toBeVisible();
    // 选中后下拉会关闭，先取 data-key 供后续断言
    const optionKey = await option.getAttribute('data-key');
    await input.press('Enter');

    // focusNode：600ms 动画结束后 k≈1.5 且节点被选中
    await page.waitForFunction(
      () => {
        const eng = (window as unknown as {
          __graphEngine?: { getSelectedKey(): string | null; getViewport(): { k: number } };
        }).__graphEngine;
        if (!eng) return false;
        const sel = eng.getSelectedKey();
        return !!sel && Math.abs(eng.getViewport().k - 1.5) < 0.05;
      },
      undefined,
      { timeout: 5_000 },
    );

    // 选中的是搜索命中的节点
    const selectedKey = await page.evaluate(() =>
      (window as unknown as { __graphEngine: { getSelectedKey(): string | null } }).__graphEngine.getSelectedKey(),
    );
    expect(selectedKey).toBe(optionKey);
  });

  test('search keyboard navigation selects second result', async ({ page }) => {
    await gotoGraphWithEngine(page);

    const input = page.locator('[data-testid="graph-search-input"]');
    // "node" 命中两个 fixture 节点（label = basename：test-node / another-node）
    await input.fill('node');

    const options = page.locator('[data-testid="graph-search-option"]');
    await expect(options).toHaveCount(2);
    const secondKey = await options.nth(1).getAttribute('data-key');

    await input.press('ArrowDown');
    await input.press('Enter');

    await page.waitForFunction(
      (key) =>
        (window as unknown as { __graphEngine?: { getSelectedKey(): string | null } })
          .__graphEngine?.getSelectedKey() === key,
      secondKey,
      { timeout: 5_000 },
    );
  });

  test('search shows empty state for no match', async ({ page }) => {
    await gotoGraphWithEngine(page);

    const input = page.locator('[data-testid="graph-search-input"]');
    await input.fill('zzz-no-such-node');
    await expect(page.locator('[data-testid="graph-search-empty"]')).toBeVisible();
  });

  test('setStyle on an idle canvas must repaint (dirty-marking write-source regression)', async ({ page }) => {
    await gotoGraphWithEngine(page);

    // 图谱静止（空闲帧不渲染）时从设置面板改主题/边宽，setStyle 必须自己把帧标脏
    // 并触发重画——否则画布冻结在旧外观直到用户交互（2026-11-15 评审发现的回归：
    // theme/edgeWidth 路径漏接失效协议）。
    const result = await page.evaluate(async () => {
      const eng = (window as unknown as {
        __graphEngine: {
          app: { renderer: { render: (s: unknown) => void } };
          setStyle(style: { theme?: unknown; edgeWidth?: number }): void;
          theme: unknown;
        };
      }).__graphEngine;
      const r = eng.app.renderer;
      let count = 0;
      const orig = r.render.bind(r);
      r.render = (s: unknown) => {
        count++;
        orig(s);
      };
      // 等一个真正静止的 400ms 零渲染窗口（sim tick / 取景动画全停）确立空闲前提
      let idle = false;
      for (let i = 0; i < 40; i++) {
        const before = count;
        await new Promise((res) => setTimeout(res, 400));
        if (count === before) {
          idle = true;
          break;
        }
      }
      if (!idle) return { idle, after: -1 };
      // 同一主题对象仍走 if (style.theme) 分支——测的是「setStyle 必须触发重画」，
      // 不是配色本身（画布像素断言在 WebGL 下不可靠，渲染计数是行为级可观察量）
      count = 0;
      eng.setStyle({ theme: eng.theme, edgeWidth: 3 });
      await new Promise((res) => setTimeout(res, 400));
      return { idle, after: count };
    });
    expect(result.idle).toBe(true);
    expect(result.after).toBeGreaterThanOrEqual(1);
  });

  test('minimap drag recenters main viewport', async ({ page }) => {
    await gotoGraphWithEngine(page);

    // 拖拽前视口中心（graph 坐标）
    const before = await page.evaluate(() => {
      const eng = (window as unknown as {
        __graphEngine: { getSnapshot(): { view: { x: number; y: number; w: number; h: number } } | null };
      }).__graphEngine;
      const view = eng.getSnapshot()?.view;
      return view ? { cx: view.x + view.w / 2, cy: view.y + view.h / 2 } : null;
    });
    expect(before).not.toBeNull();

    // 在 minimap 视口矩形内按下并拖拽（对任意图形几何都成立，静态点击在 2 节点 fixture 下可能落在矩形内不触发跳转）
    const mm = await page.locator('[data-testid="graph-minimap"]').boundingBox();
    expect(mm).not.toBeNull();
    await page.mouse.move(mm!.x + mm!.width / 2, mm!.y + mm!.height / 2);
    await page.mouse.down();
    await page.mouse.move(mm!.x + 20, mm!.y + 20, { steps: 5 });
    await page.mouse.up();

    // 拖拽后视口中心应明显移动
    await page.waitForFunction(
      (prev) => {
        const eng = (window as unknown as {
          __graphEngine?: { getSnapshot(): { view: { x: number; y: number; w: number; h: number } } | null };
        }).__graphEngine;
        const view = eng?.getSnapshot()?.view;
        if (!view || !prev) return false;
        const cx = view.x + view.w / 2;
        const cy = view.y + view.h / 2;
        return Math.hypot(cx - prev.cx, cy - prev.cy) > 5;
      },
      before,
      { timeout: 5_000 },
    );
  });
});
