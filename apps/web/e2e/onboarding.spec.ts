/**
 * @area onboarding
 * @priority P0
 */
import { test, expect, type Page } from '@playwright/test';
import { readFileSync, readdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { createTempVault, cleanupTempVault } from './helpers/cleanup';
import { mockAgent, mockChatRun, mockUnavailableAgents, SCRIPTS } from './helpers/mock-sse';

const DAEMON = `http://localhost:${Number(process.env.MOLIO_E2E_DAEMON_PORT ?? 3100)}`;
const SAMPLE_PATH = join(process.env.MOLIO_E2E_DATA_DIR!, 'sample-vault');

/** Force the "zero vaults" state without depending on other specs' leftovers. */
async function mockZeroVaultsUntilSampleCreated(page: Page) {
  let sampleCreated = false;
  await page.route('**/api/knowledge/vaults', async (route) => {
    if (route.request().method() === 'GET' && !sampleCreated) {
      await route.fulfill({ json: { vaults: [] } });
      return;
    }
    await route.continue();
  });
  await page.route('**/api/knowledge/sample-vault', async (route) => {
    sampleCreated = true;
    await route.continue();
  });
}

async function deleteSampleVaultIfAny() {
  const res = await fetch(`${DAEMON}/api/knowledge/vaults`);
  if (res.ok) {
    const body = await res.json() as { vaults: Array<{ id: string; path: string }> };
    for (const vault of body.vaults) {
      if (vault.path === SAMPLE_PATH) {
        await fetch(`${DAEMON}/api/knowledge/vaults/${vault.id}`, { method: 'DELETE' });
      }
    }
  }
  rmSync(SAMPLE_PATH, { recursive: true, force: true });
}

test.afterEach(async () => {
  await deleteSampleVaultIfAny();
});

test('零库首启展示两个对等动作', async ({ page }) => {
  const errors: string[] = [];
  page.on('pageerror', error => errors.push(error.message));
  await mockZeroVaultsUntilSampleCreated(page);
  await page.goto('/knowledge');

  await expect(page.locator('[data-testid="kb-empty-sample-vault-cta"]')).toBeVisible();
  await expect(page.locator('[data-testid="kb-empty-create-vault-cta"]')).toBeVisible();
  expect(errors).toEqual([]);

  // 欢迎区必须落在主内容区的水平中线上：它是 flex 列里的一个 max-width 块，
  // 少了 auto 外边距会被钉在左边缘（用户 2026-10-19 验收截图即此）。
  const main = await page.locator('.kb-main').boundingBox();
  const welcome = await page.locator('.kb-empty-state--welcome').boundingBox();
  expect(main).not.toBeNull();
  expect(welcome).not.toBeNull();
  expect(Math.abs((main!.x + main!.width / 2) - (welcome!.x + welcome!.width / 2))).toBeLessThan(2);
});

const ACTIVE_STATE = {
  status: 'active',
  steps: { vault: false, openOrImport: false, import: false, ask: false, save: false },
  mapDismissed: true,
  startedAt: Date.now(),
};

const DONE_STATE = {
  status: 'done',
  steps: { vault: true, openOrImport: true, import: true, ask: true, save: true },
  mapDismissed: false,
  startedAt: Date.now(),
};

async function seedActiveOnboarding(page: Page) {
  // Seed once only. `addInitScript` runs on every navigation: re-writing on the
  // reload below would resurrect a dismissed state and hide a persistence bug.
  await page.addInitScript((state) => {
    if (!localStorage.getItem('molio.onboarding.v1')) {
      localStorage.setItem('molio.onboarding.v1', JSON.stringify(state));
    }
  }, ACTIVE_STATE);
}

test('点示例库 → 入口文档自动打开', async ({ page }) => {
  await page.addInitScript(() => localStorage.removeItem('molio.onboarding.v1'));
  await mockZeroVaultsUntilSampleCreated(page);
  await page.goto('/knowledge');

  await page.locator('[data-testid="kb-empty-sample-vault-cta"]').click();

  await expect(page.locator('.kb-wtab-title').filter({ hasText: '开始使用' })).toBeVisible();
  await expect(page.locator('.kb-workspace-tabs')).toContainText('开始使用');
  // 文件真的从磁盘读出来了（不是空标签）
  await expect(page.locator('body')).toContainText('夜读会');
});

test('全新安装点示例库后 checklist 紧接着出现', async ({ page }) => {
  // 这是最短激活路径：零库首启 → 点「立即试用」→ 入口文档打开。checklist 必须
  // 与文档同一时刻出现，而不是等用户再打开一次文件（首屏的引导价值全在这一步）。
  await page.addInitScript(() => localStorage.removeItem('molio.onboarding.v1'));
  await mockZeroVaultsUntilSampleCreated(page);
  await page.goto('/knowledge');

  await page.locator('[data-testid="kb-empty-sample-vault-cta"]').click();

  await expect(page.locator('.kb-wtab-title').filter({ hasText: '开始使用' })).toBeVisible();
  await expect(page.locator('[data-testid="kb-onboarding"]')).toBeVisible();
  // 建库 + 自动打开入口文档至少完成两步，不可能是 0/5。
  await expect(page.locator('[data-testid="kb-onboarding"]')).toContainText(/[12]\/5/);
  // 下一步必须是可点的主按钮，而不是一段容易被忽略的说明文字。
  const cta = page.locator('[data-testid="kb-onboarding-cta"]');
  await expect(cta).toBeVisible();
  await expect(cta).toHaveRole('button');
});

test('首屏库列表加载失败后建示例库，checklist 仍必须出现', async ({ page }) => {
  // 首屏 GET /vaults 失败时 vaultsLoaded 保持 false，引导状态始终没初始化；
  // 建完示例库后的那次刷新才第一次「成功」，若此时按库数初始化（=1）就会把用户
  // 判成老用户写死 done，checklist 永远不出现。示例库是显式的全新安装路径，
  // 必须在创建时就声明自己处于激活态。
  await page.addInitScript(() => localStorage.removeItem('molio.onboarding.v1'));
  // 失败必须持续到示例库建成为止：只失败第一次的话，StrictMode 的第二次挂载
  // 请求就会拿到真实（0 库）列表把引导初始化掉，复现不了这条路径。
  let sampleCreated = false;
  await page.route('**/api/knowledge/vaults', async (route) => {
    if (route.request().method() === 'GET' && !sampleCreated) {
      await route.fulfill({ status: 500, body: 'daemon warming up' });
      return;
    }
    await route.continue();
  });
  await page.route('**/api/knowledge/sample-vault', async (route) => {
    sampleCreated = true;
    await route.continue();
  });
  await page.goto('/knowledge');

  await page.locator('[data-testid="kb-empty-sample-vault-cta"]').click();

  await expect(page.locator('.kb-wtab-title').filter({ hasText: '开始使用' })).toBeVisible();
  await expect(page.locator('[data-testid="kb-onboarding"]')).toBeVisible();
});

test('checklist 1/5 → 5/5：打开、导入、提问、存回都走通', async ({ page }) => {
  const vault = await createTempVault('e2e-onboarding-checklist');
  try {
    // 真实库里已有测试 vault，首屏会写 done —— 清掉后让下一次 GET 返回 0 库，
    // 重载一次即可走到「全新安装」分支。
    let serveZero = false;
    await page.route('**/api/knowledge/vaults', async (route) => {
      if (route.request().method() === 'GET' && serveZero) {
        await route.fulfill({ json: { vaults: [] } });
        return;
      }
      await route.continue();
    });
    await mockChatRun(page, { script: sourcedReply('own-material.md') });
    await page.goto('/knowledge');
    await page.evaluate(() => localStorage.removeItem('molio.onboarding.v1'));
    serveZero = true;
    await page.reload();
    // 必须等激活态真的落盘再切回真实列表：reload 的 load 事件早于 React 挂载后的
    // listVaults 请求，提前放行会让「0 库」那一刻永远不发生，init(1) 直接写 done。
    await expect
      .poll(() => page.evaluate(() => localStorage.getItem('molio.onboarding.v1')))
      .toContain('active');
    serveZero = false;

    // 重新加载真实库列表并进入测试库
    await page.goto(`/knowledge?vault=${vault.id}`);
    const checklist = page.locator('[data-testid="kb-onboarding"]');
    await expect(checklist).toBeVisible();
    await expect(checklist).toContainText('1/5');

    // 2. 打开一篇笔记
    await page.locator('.kb-tree-item').filter({ hasText: 'test.md' }).first().click();
    await expect(checklist).toContainText('2/5');

    // 3. 导入一份自己的资料：动画必须长在文件面板的真实导入键上，
    //    而不是 checklist 的中转按钮——引导收起后用户日常点的是前者。
    const importBtn = page.locator('[data-testid="kb-btn-import"]');
    await expect(importBtn).toHaveCSS('animation-name', 'kb-guide-pulse');
    // 必须持续循环：只播几次的话，用户晚看几秒就什么都看不到。
    await expect(importBtn).toHaveCSS('animation-iteration-count', 'infinite');
    await importBtn.click();
    const dialog = page.locator('.kb-modal').filter({ has: page.locator('.kb-dropzone') });
    await expect(dialog).toBeVisible({ timeout: 5_000 });
    await dialog.locator('input[type="file"]').setInputFiles({
      name: 'own-material.md',
      mimeType: 'text/markdown',
      buffer: Buffer.from('# 我自己的资料\n\n这是一份用于验收导入步骤的文件。\n'),
    });
    await dialog.locator('[data-testid="kb-import-submit"]').click();
    await expect(checklist).toContainText('3/5');

    // 4. 就这份资料提一个问题：脉冲指向 Tab 栏常驻问答键（头部入口已移除，
    //    Tab 栏那颗才是用户日常点的真实问答键）。
    const askBtn = page.locator('[data-testid="kb-btn-ask-tab"]');
    await expect(askBtn).toHaveCSS('animation-name', 'kb-guide-pulse');
    await expect(askBtn).toHaveCSS('animation-iteration-count', 'infinite');
    await askBtn.click();
    const input = page.locator('[data-testid="kb-chat-panel"] [data-testid="composer-input"]');
    const panel = page.getByTestId('kb-chat-panel');
    await expect(panel.getByTestId('composer-file-ref')).toContainText('own-material.md');
    await panel.getByTestId('kb-first-question').click();
    await expect(input).toHaveValue(/原文/);
    const request = page.waitForRequest(r => r.url().endsWith('/api/runs') && r.method() === 'POST');
    await page.locator('[data-testid="kb-chat-panel"] [data-testid="composer-send"]').click();
    const payload = (await request).postDataJSON();
    expect(payload.cwd).toBe(vault.path);
    expect(payload.message).toContain('own-material.md');
    expect(payload.message).not.toContain('test.md');
    await expect(checklist).toContainText('4/5');

    // 先切走，再点引用，防止原本就在该页造成假绿。
    await page.locator('.kb-tree-item').filter({ hasText: 'test.md' }).first().click();
    await expect(page.locator('.kb-header-filename-center').first()).toContainText('test.md');
    await panel.getByTestId('source-chip').click();
    await expect(page.locator('.kb-main')).toContainText('这是一份用于验收导入步骤的文件');

    // 5. 把 AI 的回答存回知识库
    await expect(checklist).toContainText('保存到知识库');
    // 进入保存步时，保存按钮必须**不靠悬停**就能看见并带文字标签：消息工具条
    // 平时 hover 才显形，纯图标在这里没人找得到（用户 2026-10-19 验收反馈）。
    const lastMessage = page.locator('[data-testid="assistant-message"]').last();
    const toolbar = lastMessage.locator('[data-testid="message-toolbar"]');
    await expect(toolbar).toHaveCSS('opacity', '1');
    const guidance = panel.getByTestId('kb-source-guidance');
    await expect(guidance).toContainText('核对');
    // 引导中的工具条常显，不能覆盖引用或核对说明。
    const hintBox = (await guidance.boundingBox())!;
    expect((await toolbar.boundingBox())!.y).toBeGreaterThanOrEqual(hintBox.y + hintBox.height);
    const saveBtn = lastMessage.locator('[data-testid="msg-save-kb-btn"]');
    await expect(saveBtn).toContainText('保存到知识库');
    // 保存步的真实点击目标是工具条按钮，不是 checklist 的 CTA；呼吸环必须
    // 跟到那里，否则动画指着一个只打开面板的按钮。
    await expect(saveBtn).toHaveCSS('animation-name', 'icon-guide-pulse');
    await saveBtn.click();

    await expect(page.locator('[data-testid="kb-onboarding-done"]')).toBeVisible();
    await expect(page.locator('[data-testid="kb-onboarding-done"]')).toContainText('主流程已跑通');
    const saved = readdirSync(vault.path).filter(name => name.startsWith('验收答案'));
    expect(saved).toHaveLength(1);
    expect(readFileSync(join(vault.path, saved[0]!), 'utf8')).toContain('own-material.md');
  } finally {
    await cleanupTempVault(vault);
  }
});

test('发送失败不完成提问步：没问成就不该被引导去保存', async ({ page }) => {
  // markAsk 曾在 send 的同步包装里打勾，POST /api/runs 还没发出就先算「提问完成」。
  // 运行时缺失 / daemon 掉线时用户看到的是报错，checklist 却已经跳到保存步，
  // 等于把一次失败的提问当成跑通。
  const vault = await createTempVault('e2e-onboarding-send-fail');
  try {
    // 必须假装「有可用运行时」：没有 agentId 时 createRun 会在发 POST 之前就抛错，
    // 那就测不到「POST 失败」这条路径了（CI runner 上本来就没有装运行时）。
    await mockAgent(page);
    await page.addInitScript(() => {
      localStorage.setItem('molio.onboarding.v1', JSON.stringify({
        status: 'active',
        steps: { vault: true, openOrImport: true, import: true, ask: false, save: false },
        mapDismissed: true,
        startedAt: Date.now(),
      }));
    });
    let runPostSeen = false;
    await page.route('**/api/runs', async (route) => {
      if (route.request().method() === 'POST') {
        runPostSeen = true;
        await route.fulfill({
          status: 500,
          contentType: 'application/json',
          body: JSON.stringify({ error: 'boom' }),
        });
        return;
      }
      await route.continue();
    });
    await page.goto(`/knowledge?vault=${vault.id}`);

    await page.locator('.kb-tree-item').filter({ hasText: 'test.md' }).first().click();
    await page.locator('[data-testid="kb-btn-ask-tab"]').click();
    const panel = page.locator('[data-testid="kb-chat-panel"]');
    await panel.locator('[data-testid="composer-input"]').fill('这份资料讲了什么？');
    await panel.locator('[data-testid="composer-send"]').click();

    // 守卫：请求必须真的走到了 /api/runs（本地 agentId 缺失会提前抛错，那不算这条路径）
    await expect.poll(() => runPostSeen).toBe(true);
    await expect(page.locator('[data-testid="assistant-error"]')).toBeVisible();

    const checklist = page.locator('[data-testid="kb-onboarding"]');
    await expect(checklist).toContainText('3/5');
    // 保存步的常显提示同样不该被提前触发（按钮本来就在工具条里，看的是引导态）
    await expect(page.locator('[data-testid="msg-save-kb-btn"]').last()).not.toHaveClass(/icon-btn--labeled/);
  } finally {
    await cleanupTempVault(vault);
  }
});

test('完成地图收起后，可从帮助的功能地图重新打开', async ({ page }) => {
  const vault = await createTempVault('e2e-onboarding-map');
  try {
    await page.addInitScript((state) => {
      if (!localStorage.getItem('molio.onboarding.v1')) {
        localStorage.setItem('molio.onboarding.v1', JSON.stringify(state));
      }
    }, DONE_STATE);
    await page.goto(`/knowledge?vault=${vault.id}`);

    const map = page.locator('[data-testid="kb-onboarding-done"]');
    await expect(map).toBeVisible();
    await page.locator('[data-testid="kb-onboarding-map-dismiss"]').click();
    await expect(map).toHaveCount(0);
    await expect
      .poll(() => page.evaluate(() => localStorage.getItem('molio.onboarding.v1')))
      .toContain('"mapDismissed":true');

    // 帮助菜单必须是找回引导的入口：收起不等于永久消失。
    await page.locator('[data-testid="nav-help-btn"]').click();
    await expect(page.locator('[data-testid="nav-help-menu"]')).toBeVisible();
    await page.locator('[data-testid="nav-feature-map"]').click();
    await expect(map).toBeVisible();
  } finally {
    await cleanupTempVault(vault);
  }
});

test('已完成引导时点上手引导：重播清单，而不是显示已跑通', async ({ page }) => {
  const vault = await createTempVault('e2e-onboarding-guide-replay');
  try {
    await page.addInitScript((state) => {
      if (!localStorage.getItem('molio.onboarding.v1')) {
        localStorage.setItem('molio.onboarding.v1', JSON.stringify(state));
      }
    }, DONE_STATE);
    await page.goto(`/knowledge?vault=${vault.id}`);
    await expect(page.locator('[data-testid="kb-onboarding-done"]')).toBeVisible();

    await page.locator('[data-testid="nav-help-btn"]').click();
    await page.locator('[data-testid="nav-onboarding-guide"]').click();

    const checklist = page.locator('[data-testid="kb-onboarding"]');
    await expect(checklist).toBeVisible();
    // 库步骤沿用既成事实，从第 2 步开始重走 → 1/5。
    await expect(checklist).toContainText('1/5');
    // 用户报的问题：点「上手引导」却看到「主流程已跑通」。
    await expect(page.locator('[data-testid="kb-onboarding-done"]')).toHaveCount(0);
  } finally {
    await cleanupTempVault(vault);
  }
});

test('没有知识库时从帮助打开引导：等同于首次启动', async ({ page }) => {
  await page.addInitScript(() => {
    localStorage.setItem('molio.onboarding.v1', JSON.stringify({
      status: 'dismissed',
      steps: { vault: true, openOrImport: true, import: true, ask: true, save: true },
      mapDismissed: true,
      startedAt: 1,
    }));
  });
  await mockZeroVaultsUntilSampleCreated(page);
  await page.goto('/knowledge');
  await expect(page.locator('[data-testid="kb-onboarding"]')).toHaveCount(0);

  await page.locator('[data-testid="nav-help-btn"]').click();
  await page.locator('[data-testid="nav-onboarding-guide"]').click();

  // 首次启动的入口就是零库欢迎页，不是一份已经完成的地图。
  await expect(page.locator('[data-testid="kb-empty-sample-vault-cta"]')).toBeVisible();
  await expect(page.locator('[data-testid="kb-empty-create-vault-cta"]')).toBeVisible();
  await expect
    .poll(() => page.evaluate(() => JSON.parse(localStorage.getItem('molio.onboarding.v1')!)))
    .toMatchObject({
      status: 'active',
      steps: { vault: false, openOrImport: false, import: false, ask: false, save: false },
    });
});

test('已有知识库时打开引导：从当前进度继续，不重置也不建示例库', async ({ page }) => {
  const vault = await createTempVault('e2e-onboarding-guide-existing');
  try {
    await page.addInitScript(() => {
      localStorage.setItem('molio.onboarding.v1', JSON.stringify({
        status: 'dismissed',
        steps: { vault: false, openOrImport: true, import: true, ask: false, save: false },
        mapDismissed: true,
        startedAt: 1,
      }));
    });
    await page.goto(`/knowledge?vault=${vault.id}`);
    await expect(page.locator('[data-testid="kb-onboarding"]')).toHaveCount(0);

    await page.locator('[data-testid="nav-help-btn"]').click();
    await page.locator('[data-testid="nav-onboarding-guide"]').click();

    const checklist = page.locator('[data-testid="kb-onboarding"]');
    await expect(checklist).toBeVisible();
    // 已有库：库步骤直接算完成，另外两个既有进度原样保留 → 3/5，而不是从头开始。
    await expect(checklist).toContainText('3/5');

    // 打开引导不得在后台建示例库（对已有内容零副作用）。
    const res = await fetch(`${DAEMON}/api/knowledge/vaults`);
    const body = await res.json() as { vaults: Array<{ path: string }> };
    expect(body.vaults.some((v) => v.path === SAMPLE_PATH)).toBe(false);
  } finally {
    await cleanupTempVault(vault);
  }
});

test('没有可用运行时时，提问步先引导配置 AI', async ({ page }) => {
  const vault = await createTempVault('e2e-onboarding-no-runtime');
  try {
    // 已经完成前 3 步（建库/打开/导入），只剩提问：这是第一次需要 AI 的时刻。
    await page.addInitScript((state) => {
      if (!localStorage.getItem('molio.onboarding.v1')) {
        localStorage.setItem('molio.onboarding.v1', JSON.stringify(state));
      }
    }, {
      status: 'active',
      steps: { vault: true, openOrImport: true, import: true, ask: false, save: false },
      mapDismissed: true,
      startedAt: Date.now(),
    });
    // 真机形状：daemon 仍列出所有已知运行时，只是全部 available:false。
    // 用空数组 mock 会掩盖「只判 agents.length === 0」的 bug。
    await mockUnavailableAgents(page);
    await page.goto(`/knowledge?vault=${vault.id}`);

    const cta = page.locator('[data-testid="kb-onboarding-cta"]');
    await expect(cta).toContainText('先配置 AI');
    // 用户也可能直接点问答，面板应当提供同一出口，不能显示「已就绪」。
    await page.getByTestId('kb-btn-ask-tab').click();
    const panel = page.getByTestId('kb-chat-panel');
    await expect(panel.getByTestId('composer-input')).toBeDisabled();
    await expect(panel.getByTestId('kb-chat-runtime-settings')).toHaveAttribute('href', '/settings?tab=runtimes');
    await page.getByTestId('kb-chat-close').click();
    // 没有运行时是唯一一个「真实目标不在本页」的步骤：此时中转按钮就是
    // 用户真正该点的东西，呼吸环留在它身上（实心底只用扩散环）。
    await expect(cta).toHaveCSS('animation-name', 'kb-guide-pulse-solid');
    await cta.click();
    await expect(page).toHaveURL(/\/settings\?tab=runtimes/);
  } finally {
    await cleanupTempVault(vault);
  }
});

test('步骤圆点只是进度，不是可点击的跳步控件', async ({ page }) => {
  const vault = await createTempVault('e2e-onboarding-step-affordance');
  try {
    await page.addInitScript((state) => {
      if (!localStorage.getItem('molio.onboarding.v1')) {
        localStorage.setItem('molio.onboarding.v1', JSON.stringify(state));
      }
    }, {
      status: 'active',
      steps: { vault: true, openOrImport: true, import: false, ask: false, save: false },
      mapDismissed: true,
      startedAt: Date.now(),
    });
    await page.goto(`/knowledge?vault=${vault.id}`);

    const checklist = page.locator('[data-testid="kb-onboarding"]');
    await expect(checklist).toContainText('2/5');

    // 圆点是进度标记，不是跳步入口：2026-10-19 验收时点第 4 个圆点，
    // 只会把整条栏的详情展开/收起，看上去像「选了第 4 步却什么也没发生」。
    await checklist.locator('.kb-onboarding__dot').nth(3).click();
    await expect(page.locator('[data-testid="kb-onboarding-details"]')).toHaveCount(0);
    await expect(checklist).toContainText('2/5');

    // 展开后每一步都写明「怎么完成」，当前步有标记，且没有可跳步的控件。
    await page.locator('[data-testid="kb-onboarding-toggle"]').click();
    const details = page.locator('[data-testid="kb-onboarding-details"]');
    await expect(details).toBeVisible();
    await expect(details).toContainText('点「导入资料」，把文件放进当前知识库');
    await expect(details).toContainText('当前');
    await expect(details).toContainText('不需要手动勾选');
    await expect(details.locator('button, a')).toHaveCount(0);
    await expect(checklist).toContainText('2/5');
  } finally {
    await cleanupTempVault(vault);
  }
});

test('关闭 checklist 后刷新不再出现', async ({ page }) => {
  const vault = await createTempVault('e2e-onboarding-dismiss');
  try {
    await seedActiveOnboarding(page);
    await page.goto(`/knowledge?vault=${vault.id}`);
    await expect(page.locator('[data-testid="kb-onboarding"]')).toBeVisible();
    await page.locator('[data-testid="kb-onboarding-dismiss"]').click();
    await expect(page.locator('[data-testid="kb-onboarding"]')).toHaveCount(0);
    await expect
      .poll(() => page.evaluate(() => localStorage.getItem('molio.onboarding.v1')))
      .toContain('dismissed');
    await page.reload();
    // 等库真的加载完再断言：reload 的 load 事件早于 React 挂载，空 DOM 窗口里
    // checklist 本来就不可见，直接 toHaveCount(0) 会对着真空窗假绿。
    await expect(page.locator('.kb-tree-item').first()).toBeVisible();
    await expect(page.locator('[data-testid="kb-onboarding"]')).toHaveCount(0);
  } finally {
    await cleanupTempVault(vault);
  }
});

test('已有库的用户升级后不出现 checklist', async ({ page }) => {
  const vault = await createTempVault('e2e-onboarding-existing');
  try {
    await page.addInitScript(() => localStorage.removeItem('molio.onboarding.v1'));
    await page.goto(`/knowledge?vault=${vault.id}`);
    await expect(page.locator('.kb-tree-item').first()).toBeVisible();
    await expect(page.locator('[data-testid="kb-onboarding"]')).toHaveCount(0);
    const raw = await page.evaluate(() => localStorage.getItem('molio.onboarding.v1'));
    expect(JSON.parse(raw!).status).toBe('done');
  } finally {
    await cleanupTempVault(vault);
  }
});

function sourcedReply(path: string) {
  return [
    { type: 'status', label: 'running' },
    { type: 'tool_use', id: 'read1', name: 'Read', input: { file_path: path } },
    { type: 'tool_result', toolUseId: 'read1', content: '这是一份用于验收导入步骤的文件。', isError: false },
    { type: 'text_delta', delta: '验收答案\n\n文件用于验收导入步骤。\n\n出处 ' + path },
    { type: 'turn_end', stopReason: 'end_turn' },
  ];
}

async function seedAskStep(page: Page) {
  await page.addInitScript(() => localStorage.setItem('molio.onboarding.v1', JSON.stringify({
    status: 'active', startedAt: 1,
    steps: { vault: true, openOrImport: true, import: true, ask: false, save: false },
  })));
}

test('首次问答收到流式错误后停在提问步，重新提问成功才提示保存', async ({ page }) => {
  const vault = await createTempVault('e2e-first-stream-error');
  try {
    await seedAskStep(page);
    await mockChatRun(page, { script: [...SCRIPTS.withError, { type: 'status', label: 'failed' }] });
    await page.goto('/knowledge?vault=' + vault.id + '&file=test.md');
    await expect(page.locator('.kb-header-filename-center').first()).toBeVisible();
    await page.getByTestId('kb-onboarding-cta').click();
    const panel = page.getByTestId('kb-chat-panel');
    await panel.getByTestId('composer-input').fill('请读这篇笔记');
    await panel.getByTestId('composer-send').click();
    await expect(panel.getByTestId('assistant-error')).toBeVisible();
    await expect(page.getByTestId('kb-onboarding')).toContainText('3/5');
    await expect(panel.getByTestId('msg-save-kb-btn')).not.toHaveClass(/icon-btn--labeled/);
    await mockChatRun(page, { runId: 'retry-run', script: sourcedReply('test.md') });
    await panel.getByTestId('composer-input').fill('请再读一次 test.md 并附上原文');
    await panel.getByTestId('composer-send').click();
    await expect(panel.getByTestId('source-chip')).toBeVisible();
    await expect(page.getByTestId('kb-onboarding')).toContainText('4/5');
  } finally {
    await cleanupTempVault(vault);
  }
});

test('首次问答等待慢配置，已失效的默认 AI 不被其他可用运行时覆盖', async ({ page }) => {
  const vault = await createTempVault('e2e-first-preference');
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const writes: string[] = [];
  try {
    await seedAskStep(page);
    await mockAgent(page);
    await page.route('**/api/config', async route => {
      if (route.request().method() === 'PUT') {
        const id = route.request().postDataJSON().defaultAgentId;
        if (id) writes.push(id);
        return route.fulfill({ json: {} });
      }
      await gate;
      await route.fulfill({ json: { defaultAgentId: 'codex', defaultCwd: vault.path } });
    });
    const agents = page.waitForResponse('**/api/agents');
    await page.goto('/knowledge?vault=' + vault.id);
    await agents;
    await expect(page.getByTestId('kb-onboarding')).toBeVisible();
    release();
    await expect(page.getByTestId('kb-onboarding')).toContainText('默认 AI 不可用');
    expect(writes).toEqual([]);
    await page.getByTestId('kb-onboarding-cta').click();
    await expect(page).toHaveURL(/\/settings\?tab=runtimes/);
  } finally {
    release();
    await cleanupTempVault(vault);
  }
});

test('示例库可直接用当前笔记开始问答，草稿和移除引用的选择受保留', async ({ page }) => {
  await mockZeroVaultsUntilSampleCreated(page);
  await mockChatRun(page);
  await page.goto('/knowledge');
  await page.getByTestId('kb-empty-sample-vault-cta').click();
  await expect(page.locator('.kb-header-filename-center').first()).toContainText('开始使用');
  await expect(page.getByTestId('kb-onboarding-cta')).toContainText('跨文档');
  await page.getByTestId('kb-onboarding-cta').click();
  const panel = page.getByTestId('kb-chat-panel');
  const prompt = panel.getByTestId('kb-first-question');
  await expect(prompt).toBeVisible();
  await panel.getByTestId('composer-input').fill('我的问题');
  await expect(prompt).toHaveCount(0);
  await panel.getByTestId('composer-input').clear();
  await panel.getByTestId('composer-file-ref-remove').click();
  await expect(prompt).toHaveCount(0);
  await panel.getByTestId('composer-input').fill('我自己来问');
  await panel.getByTestId('composer-send').click();
  await expect(panel.getByTestId('kb-source-guidance')).toContainText('未提供');
});

test('上次使用的库已失效时不自动换库，显式选择后可恢复', async ({ page }) => {
  const vault = await createTempVault('e2e-first-restore');
  try {
    await page.addInitScript(() => {
      if (!localStorage.getItem('molio.activeVaultId')) localStorage.setItem('molio.activeVaultId', 'no-longer-available');
    });
    await page.goto('/knowledge');
    await expect(page.getByTestId('kb-select-existing')).toBeVisible();
    await expect(page.getByTestId('kb-btn-ask-tab')).toBeDisabled();
    await expect(page.getByTestId('kb-onboarding')).toHaveCount(0);
    expect(await page.evaluate(() => localStorage.getItem('molio.activeVaultId'))).toBe('no-longer-available');
    await page.getByTestId('kb-select-existing').click();
    await page.locator('.vm-vault-item').filter({ hasText: vault.name }).first().click();
    await expect.poll(() => page.evaluate(() => localStorage.getItem('molio.activeVaultId'))).toBe(vault.id);
    await page.reload();
    await expect(page.locator('.kb-tree-item').first()).toBeVisible();
    await expect(page.getByTestId('kb-onboarding')).toHaveCount(0);
  } finally {
    await cleanupTempVault(vault);
  }
});

test('读取 AI 列表失败可重试，恢复后使用已有默认值且不重写偏好', async ({ page }) => {
  const vault = await createTempVault('e2e-first-retry');
  try {
    await seedAskStep(page);
    await mockChatRun(page, { extraAgents: [{ id: 'codex', name: 'Codex' }] });
    let failed = true;
    const writes: string[] = [];
    await page.route('**/api/agents', route => failed ? route.fulfill({ status: 503 }) : route.fallback());
    await page.route('**/api/config', route => {
      if (route.request().method() === 'PUT') {
        const id = route.request().postDataJSON().defaultAgentId;
        if (id) writes.push(id);
      }
      return route.fulfill({ json: { defaultAgentId: 'codex' } });
    });
    await page.goto('/knowledge?vault=' + vault.id + '&file=test.md');
    const cta = page.getByTestId('kb-onboarding-cta');
    await expect(cta).toContainText('重试');
    failed = false;
    await cta.click();
    await expect(cta).toContainText('去提问');
    await cta.click();
    const panel = page.getByTestId('kb-chat-panel');
    await expect(panel.getByTestId('composer-model-pill')).toContainText('Codex');
    const sent = page.waitForRequest(r => r.url().endsWith('/api/runs') && r.method() === 'POST');
    await panel.getByTestId('composer-input').fill('请概括');
    await panel.getByTestId('composer-send').click();
    expect((await sent).postDataJSON().agentId).toBe('codex');
    expect(writes).toEqual([]);
  } finally {
    await cleanupTempVault(vault);
  }
});

test('首次只持久化一次首个可用 AI，迟到的写入响应不撤销会话内切换', async ({ page }) => {
  const vault = await createTempVault('e2e-first-default');
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  try {
    await seedAskStep(page);
    await mockChatRun(page, { extraAgents: [{ id: 'codex', name: 'Codex' }] });
    const writes: string[] = [];
    let saved: string | undefined;
    await page.route('**/api/config', async route => {
      if (route.request().method() === 'PUT') {
        const id = route.request().postDataJSON().defaultAgentId;
        if (id) {
          writes.push(id);
          await gate;
          saved = id;
        }
      }
      await route.fulfill({ json: { defaultAgentId: saved, defaultCwd: vault.path } });
    });
    const write = page.waitForResponse(r => r.url().endsWith('/api/config') && r.request().method() === 'PUT');
    await page.goto('/knowledge?vault=' + vault.id);
    await expect.poll(() => writes).toEqual(['claude']);
    await page.getByTestId('kb-onboarding-cta').click();
    const panel = page.getByTestId('kb-chat-panel');
    await panel.getByTestId('composer-model-pill').click();
    await panel.getByTestId('composer-runtime-option').filter({ hasText: 'Codex' }).click();
    await expect(panel.getByTestId('composer-model-pill')).toContainText('Codex');
    release();
    await (await write).finished();
    await panel.getByTestId('composer-input').fill('我的问题');
    const sent = page.waitForRequest(r => r.url().endsWith('/api/runs') && r.method() === 'POST');
    await panel.getByTestId('composer-send').click();
    expect((await sent).postDataJSON().agentId).toBe('codex');
    await page.reload();
    await expect(page.getByTestId('kb-onboarding-cta')).toContainText('去提问');
    expect(writes).toEqual(['claude']);
  } finally {
    release();
    await cleanupTempVault(vault);
  }
});

const eventNotes = [
  ['夜读会/活动方案.md', '19:00 在河畔草坪集合'],
  ['夜读会/场地踏勘.md', '草坪照明将在 19:30 关闭'],
  ['夜读会/会议纪要.md', '第 25 位起按报名顺序候补'],
] as const;

test('夜读会示例：提问前确认三份资料，逐份核对原文并存回带出处的回复', async ({ page }) => {
  await mockZeroVaultsUntilSampleCreated(page);
  await mockAgent(page);
  await page.goto('/');
  await page.getByTestId('kb-empty-sample-vault-cta').click();
  await expect(page.locator('.kb-main')).toContainText('第 25 位');
  const cta = page.getByTestId('kb-onboarding-cta');
  await expect(cta).toContainText('跨文档');
  await expect(page.getByTestId('kb-btn-import')).not.toHaveClass(/kb-guide-pulse/);
  await cta.click();
  const panel = page.getByTestId('kb-chat-panel');
  const suggestion = panel.getByTestId('kb-first-question');
  await expect(suggestion).toContainText('第 25 位');
  await expect(cta).toHaveCount(0);
  await expect(page.getByTestId('kb-onboarding')).toContainText('发送');
  const refs = panel.getByTestId('composer-file-ref');
  await expect(refs).toHaveCount(1);
  await suggestion.click();
  await expect(refs).toHaveCount(3);
  await expect(panel.getByTestId('composer-input')).toHaveValue(/第 25 位.*原文/);
  await expect(panel.getByTestId('assistant-message')).toHaveCount(0);

  const reads = eventNotes.flatMap(([path, quote], i) => {
    const content = readFileSync(join(SAMPLE_PATH, path), 'utf8');
    expect(content).toContain(quote);
    return [
      { type: 'tool_use', name: 'Read', id: 'r' + i, input: { file_path: path } },
      { type: 'tool_result', toolUseId: 'r' + i, content, isError: false },
    ];
  });
  const answer = '夜读会报名回复\n\n您好！因草坪将提前关灯，10 月 17 日的夜读会从原定的 19:00 改到 18:30，地点改为玻璃书房。您排在候补第一位，请收到补位确认后再来。能否带朋友还在等场地方答复。\n\n'
    + eventNotes.map(([path, quote]) => quote + ' [' + path + '](' + path + ')').join('\n\n');
  await mockChatRun(page, { script: [
    { type: 'status', label: 'running' }, ...reads,
    { type: 'text_delta', delta: answer }, { type: 'turn_end', stopReason: 'end_turn' },
    { type: 'status', label: 'completed' },
  ] });
  const request = page.waitForRequest(r => r.url().endsWith('/api/runs') && r.method() === 'POST');
  await panel.getByTestId('composer-send').click();
  const payload = (await request).postDataJSON();
  expect(payload.cwd).toBe(SAMPLE_PATH);
  expect(payload.message).not.toContain('开始使用.md');
  const bubble = panel.getByTestId('user-message');
  await expect(bubble.getByTestId('message-file-ref')).toHaveCount(3);
  await expect(bubble).not.toContainText('[📄');
  await expect(bubble).toContainText('第 25 位');
  for (const [path, quote] of eventNotes) {
    expect(payload.message).toContain(path);
    await panel.locator(`[data-testid="source-chip"][title="${path}"]`).click();
    await expect(page.locator('.kb-main')).toContainText(quote);
  }
  await panel.getByTestId('msg-save-kb-btn').click();
  await expect(page.getByTestId('kb-onboarding-done')).toBeVisible();
  const saved = readdirSync(SAMPLE_PATH).filter(name => name.startsWith('夜读会报名回复'));
  expect(saved).toHaveLength(1);
  const result = readFileSync(join(SAMPLE_PATH, saved[0]!), 'utf8');
  for (const [path] of eventNotes) expect(result).toContain(path);
});

test('夜读会示例：摘除一份资料后清空问题也不会重新绑定', async ({ page }) => {
  await mockZeroVaultsUntilSampleCreated(page);
  await mockChatRun(page);
  await page.goto('/knowledge');
  await page.getByTestId('kb-empty-sample-vault-cta').click();
  const cta = page.getByTestId('kb-onboarding-cta');
  await expect(cta).toContainText('跨文档');
  await cta.click();
  const panel = page.getByTestId('kb-chat-panel');
  await panel.getByTestId('kb-first-question').click();
  await panel.getByTestId('composer-file-ref-remove').first().click();
  await panel.getByTestId('composer-input').clear();
  await expect(panel.getByTestId('kb-first-question')).toHaveCount(0);
  await panel.getByTestId('composer-input').fill('只看剩下的资料');
  const request = page.waitForRequest(r => r.url().endsWith('/api/runs') && r.method() === 'POST');
  await panel.getByTestId('composer-send').click();
  const message = (await request).postDataJSON().message;
  expect(message).not.toContain(eventNotes[0][0]);
  expect(message).toContain(eventNotes[1][0]);
  expect(message).toContain(eventNotes[2][0]);
  const bubble = panel.getByTestId('user-message');
  await expect(bubble.getByTestId('message-file-ref')).toHaveCount(2);
  await bubble.hover();
  await bubble.getByTestId('msg-edit-btn').click();
  await expect(bubble.getByTestId('msg-edit-textarea')).toHaveValue(message.slice(message.indexOf('[📄')));
});

test('示例库缺少一份活动资料时仅建议当前笔记，不重建已删除的资料', async ({ page }) => {
  await mockZeroVaultsUntilSampleCreated(page);
  await mockAgent(page);
  await page.goto('/knowledge');
  await page.getByTestId('kb-empty-sample-vault-cta').click();
  await expect(page.getByTestId('kb-onboarding-cta')).toContainText('跨文档');
  rmSync(join(SAMPLE_PATH, eventNotes[1][0]));
  await page.reload();
  await expect(page.getByTestId('kb-onboarding-cta')).toContainText('用当前笔记提问');
  await page.getByTestId('kb-onboarding-cta').click();
  const panel = page.getByTestId('kb-chat-panel');
  await panel.getByTestId('kb-first-question').click();
  await expect(panel.getByTestId('composer-file-ref')).toHaveCount(1);
  await expect(panel.getByTestId('composer-file-ref')).toContainText('开始使用.md');
  expect(readdirSync(join(SAMPLE_PATH, '夜读会'))).not.toContain('场地踏勘.md');
});

test('已编辑的示例库再次登记后保留入口和笔记，通用提问不带入示例资料', async ({ page }) => {
  const { writeFileSync } = await import('node:fs');
  await mockZeroVaultsUntilSampleCreated(page);
  await mockAgent(page);
  await page.goto('/knowledge');
  const first = await page.request.post(DAEMON + '/api/knowledge/sample-vault');
  expect(first.ok()).toBeTruthy();
  writeFileSync(join(SAMPLE_PATH, '开始使用.md'), '# 我的读书记录');
  writeFileSync(join(SAMPLE_PATH, eventNotes[0][0]), '我的新方案');
  await page.getByTestId('kb-empty-sample-vault-cta').click();
  await expect(page.locator('.kb-main')).toContainText('我的读书记录');
  expect(readFileSync(join(SAMPLE_PATH, eventNotes[0][0]), 'utf8')).toBe('我的新方案');
  await expect(page.getByTestId('kb-onboarding-cta')).toContainText('用当前笔记提问');
  await page.getByTestId('kb-onboarding-cta').click();
  const panel = page.getByTestId('kb-chat-panel');
  await panel.getByTestId('kb-first-question').click();
  await expect(panel.getByTestId('composer-file-ref')).toHaveCount(1);
  await expect(panel.getByTestId('composer-input')).not.toHaveValue(/夜读会/);
});
