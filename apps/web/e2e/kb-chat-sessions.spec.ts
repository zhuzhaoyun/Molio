// apps/web/e2e/kb-chat-sessions.spec.ts
import { test, expect } from '@playwright/test';
import { createTempVault, cleanupTempVault, type TempVault } from './helpers/cleanup';
import { mockChatRun, unmockAll } from './helpers/mock-sse';
import { mockDiagnostics } from './helpers/diagnostics';
import * as fs from 'fs';
import * as path from 'path';

/**
 * @area kb
 * @priority P1
 * 多会话标签：新建/切换/各自独立消息/运行中切换后台保活/刷新持久化/关闭运行中会话。
 * Prerequisites: `pnpm dev`.
 */

/**
 * 每个会话都常驻一个 .file-chat-messages 容器（空态 .file-chat-empty 也嵌在里面），
 * 多会话共存时必须限定到可见（激活）会话，否则 strict mode 会因命中多个元素而报错。
 */
function activeMessages(page: import('@playwright/test').Page) {
  return page.locator('[data-testid="kb-chat-panel"] .file-chat-session:visible .file-chat-messages');
}

/**
 * 预置一条历史会话 conv-h（标题「历史问题」+ 1 条 user 消息）。composer 历史下拉
 * 与全局历史页共用。列表路由须同时匹配带查询串（历史页 ?limit=50）与不带（composer）
 * 两种 URL，但不能命中 /api/conversations/:id/messages —— 用正则限定 ? 或结尾即可。
 */
async function mockHistoryConv(page: import('@playwright/test').Page) {
  const listBody = JSON.stringify({
    pinnedItems: [],
    items: [{
      conversation: { id: 'conv-h', title: '历史问题', updatedAt: Date.now() },
      lastMessage: null,
      messageCount: 1,
    }],
    nextCursor: null,
  });
  await page.route(/\/api\/conversations(?:\?|$)/, (route) =>
    route.fulfill({ status: 200, contentType: 'application/json', body: listBody }));
  await page.route('**/api/conversations/conv-h/messages', (route) =>
    route.fulfill({
      status: 200, contentType: 'application/json',
      body: JSON.stringify({ messages: [{ id: 'm1', role: 'user', content: '历史问题', timestamp: Date.now() }] }),
    }));
}

let vault: TempVault;

test.describe('KB chat sessions', () => {
  test.beforeAll(async () => {
    vault = await createTempVault('e2e-kb-sessions');
    fs.writeFileSync(path.join(vault.path, 'doc.md'), '# Doc\n');
  });
  test.afterAll(async () => { if (vault) await cleanupTempVault(vault); });
  test.afterEach(async ({ page }) => { await unmockAll(page); });

  test('QA 首条消息标题取末句，不含 wiki-query 模板前缀', async ({ page }) => {
    await mockChatRun(page);
    await page.goto(`/knowledge?vault=${vault.id}&file=doc.md`);
    await expect(page.locator('.kb-shell')).toBeVisible({ timeout: 5_000 });

    await expect(page.locator('.kb-header-filename-center').first()).toBeVisible({ timeout: 10_000 }); // selectedFile 就绪后再点：否则 filePath=null、面板不带 @文档
    await page.locator('[data-testid="kb-btn-ask-tab"]').click();
    const input = page.locator('[data-testid="kb-chat-panel"] [data-testid="composer-input"]');
    await input.fill('关于 doc.md 的问题');
    await page.locator('[data-testid="composer-send"]').click();

    const title = page.locator('[data-testid="kb-chat-session-tab"] .chat-session-tab-title');
    await expect(title).toHaveText('关于 doc.md 的问题');
    await expect(title).not.toContainText('知识库问答');
  });

  test('多会话：各自独立消息、切换不串台', async ({ page }) => {
    await mockChatRun(page);
    await page.goto(`/knowledge?vault=${vault.id}&file=doc.md`);
    await expect(page.locator('.kb-shell')).toBeVisible({ timeout: 5_000 });

    // 打开问答 → 出现 1 个会话标签
    await expect(page.locator('.kb-header-filename-center').first()).toBeVisible({ timeout: 10_000 }); // selectedFile 就绪后再点：否则 filePath=null、面板不带 @文档
    await page.locator('[data-testid="kb-btn-ask-tab"]').click();
    const tabbar = page.locator('[data-testid="kb-chat-session-tabbar"]');
    await expect(tabbar).toBeVisible();
    await expect(page.locator('[data-testid="kb-chat-session-tab"]')).toHaveCount(1);

    // 会话1 发送独立消息
    const input = page.locator('[data-testid="kb-chat-panel"] [data-testid="composer-input"]');
    await input.fill('关于 doc.md 的问题');
    await page.locator('[data-testid="composer-send"]').click();
    await expect(activeMessages(page)).toContainText('关于 doc.md 的问题');

    // 新建会话2
    await page.locator('[data-testid="kb-chat-session-new"]').click();
    await expect(page.locator('[data-testid="kb-chat-session-tab"]')).toHaveCount(2);
    // 会话2 是空的（注意：每个会话都常驻一个 .file-chat-messages 容器，需限定可见会话）
    await expect(page.locator('[data-testid="kb-chat-panel"] .file-chat-session:visible .file-chat-empty')).toBeVisible();

    // 切回会话1 → 消息还在
    await page.locator('[data-testid="kb-chat-session-tab"]').first().click();
    await expect(activeMessages(page)).toContainText('关于 doc.md 的问题');
  });

  test('运行中切走后台保活，切回看到结果', async ({ page }) => {
    await mockChatRun(page, { frameDelay: 60 });
    await page.goto(`/knowledge?vault=${vault.id}&file=doc.md`);
    await expect(page.locator('.kb-shell')).toBeVisible({ timeout: 5_000 });

    // 打开问答面板 → 会话1
    await expect(page.locator('.kb-header-filename-center').first()).toBeVisible({ timeout: 10_000 }); // selectedFile 就绪后再点：否则 filePath=null、面板不带 @文档
    await page.locator('[data-testid="kb-btn-ask-tab"]').click();
    await expect(page.locator('[data-testid="kb-chat-session-tab"]')).toHaveCount(1);

    const input = page.locator('[data-testid="kb-chat-panel"] [data-testid="composer-input"]');
    await input.fill('请生成一篇长文');
    await page.locator('[data-testid="composer-send"]').click();
    // 立即新建会话2（第 1 个还在流式）
    await page.locator('[data-testid="kb-chat-session-new"]').click();
    await expect(page.locator('[data-testid="kb-chat-session-tab"]')).toHaveCount(2);
    // 等流式结束（5 帧 × 60ms）
    await page.waitForTimeout(400);
    // 切回会话1，应看到完整回复
    await page.locator('[data-testid="kb-chat-session-tab"]').first().click();
    await expect(activeMessages(page)).toContainText('Hello,', { timeout: 5_000 });
  });

  test('刷新后会话标签恢复（localStorage 持久化）', async ({ page }) => {
    await mockChatRun(page);
    // 刷新后 KbChatSession 会按 conversationId 从 DB 拉历史；mock 返回空历史，
    // 避免真实 daemon 对未知 conversation 404 → onLoadError 关掉标签。
    await page.route('**/api/conversations/*/messages', (route) =>
      route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ messages: [] }) }));
    await page.goto(`/knowledge?vault=${vault.id}&file=doc.md`);
    await expect(page.locator('.kb-shell')).toBeVisible({ timeout: 5_000 });

    await expect(page.locator('.kb-header-filename-center').first()).toBeVisible({ timeout: 10_000 }); // selectedFile 就绪后再点：否则 filePath=null、面板不带 @文档
    await page.locator('[data-testid="kb-btn-ask-tab"]').click();
    const input = page.locator('[data-testid="kb-chat-panel"] [data-testid="composer-input"]');
    await input.fill('持久化测试');
    await page.locator('[data-testid="composer-send"]').click();
    await expect(activeMessages(page)).toContainText('持久化测试');

    await page.reload();
    await expect(page.locator('.kb-shell')).toBeVisible({ timeout: 5_000 });
    await expect(page.locator('[data-testid="kb-chat-session-tab"]')).toHaveCount(1);
  });

  test('关闭运行中会话：后台继续并关闭（不取消 run）', async ({ page }) => {
    // frameDelay 400ms × 5 帧 ≈ 2s 窗口内保持 running，便于操作关闭确认
    await mockChatRun(page, { frameDelay: 400 });
    // 记录对 /api/runs 的 DELETE（= cancelRun）；「后台继续并关闭」不应发出
    let cancelRequests = 0;
    page.on('request', (req) => {
      if (req.method() === 'DELETE' && req.url().includes('/api/runs/')) cancelRequests++;
    });
    await page.goto(`/knowledge?vault=${vault.id}&file=doc.md`);
    await expect(page.locator('.kb-shell')).toBeVisible({ timeout: 5_000 });
    await expect(page.locator('.kb-header-filename-center').first()).toBeVisible({ timeout: 10_000 }); // selectedFile 就绪后再点：否则 filePath=null、面板不带 @文档
    await page.locator('[data-testid="kb-btn-ask-tab"]').click();

    const input = page.locator('[data-testid="kb-chat-panel"] [data-testid="composer-input"]');
    await input.fill('后台继续测试');
    await page.locator('[data-testid="composer-send"]').click();
    // 等 run 进入 running（header 显示运行状态）再关闭
    await expect(page.locator('[data-testid="kb-chat-panel"] [data-testid="kb-chat-session-running"]')).toBeVisible({ timeout: 5_000 });

    // 点会话标签的 × → 关闭确认对话框
    await page.locator('[data-testid="kb-chat-session-tab-close"]').click();
    const dialog = page.locator('.kb-modal', { hasText: '任务正在运行' });
    await expect(dialog).toBeVisible();
    // 选「后台继续并关闭」（tertiary）
    await dialog.locator('.kb-modal-footer button').filter({ hasText: '后台继续并关闭' }).click();

    // 标签关闭；run 未被取消（无 DELETE /api/runs）
    await expect(page.locator('[data-testid="kb-chat-session-tab"]')).toHaveCount(0);
    await page.waitForTimeout(500);
    expect(cancelRequests).toBe(0);
  });

  test('关闭运行中的 WIKI 会话：无「后台继续并关闭」，只能中断并关闭（cancel run）', async ({ page }) => {
    // D3 单例守卫不能开洞：wiki 任务关闭只能「中断并关闭/取消」。「后台继续并关闭」会让
    // 已移除标签的 run 逃过 anyWikiRunning 守卫 → 下一个构建并发写同一 vault。
    await mockChatRun(page, { frameDelay: 400 });
    // 记录对 /api/runs 的 DELETE（= cancelRun）。wiki 关闭确认只剩「中断并关闭」→ 必须发出
    let cancelRequests = 0;
    page.on('request', (req) => {
      if (req.method() === 'DELETE' && req.url().includes('/api/runs/')) cancelRequests++;
    });
    await page.goto(`/knowledge?vault=${vault.id}`);
    await expect(page.locator('.kb-shell')).toBeVisible({ timeout: 5_000 });

    // 启动构建 → ⚙️ wiki 标签 + 自动发送；等进入 running（header 显示运行状态）
    await page.locator('[data-testid="kb-btn-build-wiki"]').click();
    await expect(page.locator('[data-testid="kb-chat-session-tab"]')).toHaveCount(1);
    await expect(page.locator('[data-testid="kb-chat-panel"] [data-testid="kb-chat-session-running"]')).toBeVisible({ timeout: 5_000 });

    // 关闭运行中的 wiki 标签 → 确认框必须不含「后台继续并关闭」
    await page.locator('[data-testid="kb-chat-session-tab-close"]').click();
    const dialog = page.locator('.kb-modal', { hasText: '任务正在运行' });
    await expect(dialog).toBeVisible();
    await expect(dialog.locator('.kb-modal-footer button').filter({ hasText: '后台继续并关闭' })).toHaveCount(0);

    // 只剩「中断并关闭」→ cancel 旧 run + 关标签
    await dialog.locator('.kb-modal-footer button').filter({ hasText: '中断并关闭' }).click();
    await expect(page.locator('[data-testid="kb-chat-session-tab"]')).toHaveCount(0);
    await expect.poll(() => cancelRequests).toBe(1);
  });

  test('中断请求失败时保留原任务，不启动第二次构建', async ({ page }) => {
    await mockChatRun(page, { frameDelay: 800, script: [{type:'status',label:'running'}] });
    let starts = 0;
    page.on('request', req => {
      if (req.method() === 'POST' && new URL(req.url()).pathname.endsWith('/api/runs')) starts++;
    });
    await page.route('**/api/runs/test-run-1', route => route.fulfill({status:503}));
    await page.goto(`/knowledge?vault=${vault.id}`);
    const build = page.getByTestId('kb-btn-build-wiki');
    await build.click();
    await expect(page.getByTestId('kb-chat-session-running').first()).toBeVisible();
    await build.click();
    await page.getByTestId('confirm-dialog').getByRole('button', {name:'中断并立即执行'}).click();
    await expect(page.getByTestId('run-reconciling').first()).toBeVisible();
    expect(starts).toBe(1);
  });

  test('构建中再点构建 → 三选一；中断后新构建开始（cancel 旧 run）', async ({ page }) => {
    // frameDelay 400ms × 5 帧 ≈ 1.2s 内第一个构建保持 running，第二次点击才能命中三选一
    await mockChatRun(page, { frameDelay: 400 });
    // 记录对 /api/runs 的 DELETE（= cancelRun）；「中断并立即执行」必须发出恰好 1 次
    let cancelRequests = 0;
    // 记录 POST /api/runs（= createRun）。中断后新建构必须再 createRun 一次（共 2 次）——
    // 若发送被旧 run 的多轮续传吃掉（mock 的 messages 路由总是 200），或复活旧消息，此断言会失败。
    let createRunRequests = 0;
    page.on('request', (req) => {
      if (req.method() === 'DELETE' && req.url().includes('/api/runs/')) cancelRequests++;
      if (req.method() === 'POST' && new URL(req.url()).pathname.endsWith('/api/runs')) createRunRequests++;
    });

    await page.goto(`/knowledge?vault=${vault.id}`);
    await expect(page.locator('.kb-shell')).toBeVisible({ timeout: 5_000 });

    // 第一次点构建 → ⚙️ 标签创建 + 自动发送；等 run 进入 running（header 显示运行状态）
    await page.locator('[data-testid="kb-btn-build-wiki"]').click();
    await expect(page.locator('[data-testid="kb-chat-session-tab"]')).toHaveCount(1);
    await expect(page.locator('[data-testid="kb-chat-panel"] [data-testid="kb-chat-session-running"]')).toBeVisible({ timeout: 5_000 });

    // 构建在跑再点 → 三选一确认框（data-testid=confirm-dialog）
    await page.locator('[data-testid="kb-btn-build-wiki"]').click();
    const dialog = page.locator('[data-testid="confirm-dialog"]');
    await expect(dialog).toBeVisible();
    // 选「中断并立即执行」
    await dialog.getByRole('button', { name: '中断并立即执行' }).click();
    await expect(dialog).not.toBeVisible();

    // D3 语义：中断必须先 cancel 旧 run（DELETE /api/runs/:id），再清空、再自动发送
    await expect.poll(() => cancelRequests).toBe(1);
    // 新建构走 createRun（第 2 次 POST /api/runs）且旧提示词被清掉（user 消息只剩 1 条）
    const msgs = page.locator('[data-testid="kb-chat-panel"] .file-chat-session:visible .file-chat-messages');
    await expect.poll(async () => ({ runs: createRunRequests, users: await msgs.locator('.msg.user').count() }))
      .toEqual({ runs: 2, users: 1 });
    // 新建构的 wiki-build 提示词自动出现（原标签被清空后重发）
    await expect(msgs.locator('.msg.user')).toContainText(/wiki-build/, { timeout: 10_000 });
  });

  test('构建中点健康检查 → 三选一「中断」：cancel 的是正在跑的 build run（跨 mode 不漏 cancel）', async ({ page }) => {
    // 跨 mode 中断是 D3 漏洞：build 在跑 + 点 lint 时，interrupt 分支 find 的是
    // 「新任务要落地的 lint tab」，cancel 它没有 run（no-op），正在跑的 build run
    // 没被杀 → 两个 wiki run 并发写同一 vault。必须 cancel 所有真正在跑的 wiki 会话。
    await mockChatRun(page, { frameDelay: 400 });
    await mockDiagnostics(page);
    // 体检面板的「继续检查 Wiki 内容健康」行需 wikiInitialized=true 才渲染 —— mock wiki status
    await page.route('**/api/knowledge/vaults/*/wiki/status', (route) =>
      route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ initialized: true }) }));
    let cancelRequests = 0;
    let createRunRequests = 0;
    page.on('request', (req) => {
      if (req.method() === 'DELETE' && req.url().includes('/api/runs/')) cancelRequests++;
      if (req.method() === 'POST' && new URL(req.url()).pathname.endsWith('/api/runs')) createRunRequests++;
    });

    await page.goto(`/knowledge?vault=${vault.id}`);
    await expect(page.locator('.kb-shell')).toBeVisible({ timeout: 5_000 });

    // 第一次点构建 → ⚙️ 标签 + 自动发送；等 run 进入 running
    await page.locator('[data-testid="kb-btn-build-wiki"]').click();
    await expect(page.locator('[data-testid="kb-chat-session-tab"]')).toHaveCount(1);
    await expect(page.locator('[data-testid="kb-chat-panel"] [data-testid="kb-chat-session-running"]')).toBeVisible({ timeout: 5_000 });

    // 构建在跑时点健康检查 → 体检面板 → 面板里的「检查 Wiki 内容健康」→ 新建 lint 标签 + 三选一
    await page.locator('[data-testid="kb-btn-lint-wiki"]').click();
    await expect(page.locator('[data-testid="checkup-view-report"]')).toBeVisible();
    await page.locator('[data-testid="checkup-wiki-lint"]').click();
    await expect(page.locator('[data-testid="kb-chat-session-tab"]')).toHaveCount(2);
    const dialog = page.locator('[data-testid="confirm-dialog"]');
    await expect(dialog).toBeVisible();
    await dialog.getByRole('button', { name: '中断并立即执行' }).click();
    await expect(dialog).not.toBeVisible();

    // D3 语义：中断必须先 cancel「正在跑的」build run（DELETE 恰好 1 次），
    // 再对新 lint 标签发送（第 2 次 createRun）—— 不能漏 cancel 并发写 vault
    await expect.poll(() => cancelRequests).toBe(1);
    await expect.poll(() => createRunRequests).toBe(2);
  });

  test('历史下拉打开会话：就地切换当前会话（不新建标签）、标题从消息回填、同会话去重', async ({ page }) => {
    await mockChatRun(page);
    await mockHistoryConv(page);
    await page.goto(`/knowledge?vault=${vault.id}&file=doc.md`);
    await expect(page.locator('.kb-shell')).toBeVisible({ timeout: 5_000 });

    // 打开问答面板 → 1 个空会话标签（conversationId null，标题「新会话」）
    await expect(page.locator('.kb-header-filename-center').first()).toBeVisible({ timeout: 10_000 }); // selectedFile 就绪后再点：否则 filePath=null、面板不带 @文档
    await page.locator('[data-testid="kb-btn-ask-tab"]').click();
    await expect(page.locator('[data-testid="kb-chat-session-tab"]')).toHaveCount(1);

    // 从历史下拉打开 conv-h → 就地切换：不新建标签，仍 1 个；标题从消息回填为「历史问题」
    await page.locator('[data-testid="kb-chat-session-history"]').click();
    await page.locator('[data-testid="kb-chat-panel"] [data-testid="composer-history-item"]')
      .filter({ hasText: '历史问题' }).click();
    await expect(page.locator('[data-testid="kb-chat-session-tab"]')).toHaveCount(1, { timeout: 5_000 });
    await expect(page.locator('[data-testid="kb-chat-session-tab"] .chat-session-tab-title'))
      .toHaveText(['历史问题'], { timeout: 5_000 });
    await expect(activeMessages(page)).toContainText('历史问题');
    // 不跳主页，仍落在知识库页
    expect(page.url()).toContain('/knowledge');

    // 再次从下拉打开同一会话 → 去重激活，不新增标签（仍 1 个）
    await page.locator('[data-testid="kb-chat-session-history"]').click();
    await page.locator('[data-testid="kb-chat-panel"] [data-testid="composer-history-item"]')
      .filter({ hasText: '历史问题' }).click();
    await expect(page.locator('[data-testid="kb-chat-session-tab"]')).toHaveCount(1);
    await expect(page.locator('[data-testid="kb-chat-session-tab"] .chat-session-tab-title'))
      .toHaveText(['历史问题']);
    await expect(activeMessages(page)).toContainText('历史问题');
  });

  test('多会话时历史打开 → 切换活动会话，不新增标签', async ({ page }) => {
    await mockChatRun(page);
    // 列表含一个尚未打开的新会话 conv-new
    await page.route(/\/api\/conversations(?:\?|$)/, async (route) => {
      await route.fulfill({
        status: 200, contentType: 'application/json',
        body: JSON.stringify({
          pinnedItems: [],
          items: [{ conversation: { id: 'conv-new', title: '新历史会话', updatedAt: Date.now() }, lastMessage: null, messageCount: 1 }],
          nextCursor: null,
        }),
      });
    });
    await page.route('**/api/conversations/conv-new/messages', (route) =>
      route.fulfill({
        status: 200, contentType: 'application/json',
        body: JSON.stringify({ messages: [{ id: 'm1', role: 'user', content: '新历史会话内容', timestamp: Date.now() }] }),
      }));

    await page.goto(`/knowledge?vault=${vault.id}&file=doc.md`);
    await expect(page.locator('.kb-shell')).toBeVisible({ timeout: 5_000 });
    await expect(page.locator('.kb-header-filename-center').first()).toBeVisible({ timeout: 10_000 }); // selectedFile 就绪后再点：否则 filePath=null、面板不带 @文档
    await page.locator('[data-testid="kb-btn-ask-tab"]').click();
    await expect(page.locator('[data-testid="kb-chat-session-tab"]')).toHaveCount(1);
    // 再开一个会话 → 2 个
    await page.locator('[data-testid="kb-chat-session-new"]').click();
    await expect(page.locator('[data-testid="kb-chat-session-tab"]')).toHaveCount(2);

    // 打开新历史会话 → 切换当前活动（第 2 个）会话，不新增标签 → 仍 2 个
    await page.locator('[data-testid="kb-chat-session-history"]').click();
    await page.locator('[data-testid="kb-chat-panel"] [data-testid="composer-history-item"]')
      .filter({ hasText: '新历史会话' }).click();
    await expect(page.locator('[data-testid="kb-chat-session-tab"]')).toHaveCount(2, { timeout: 5_000 });
    // 活动标签内容被切换为新历史会话（标题从首条 user 消息回填）
    await expect(page.locator('[data-testid="kb-chat-session-tab"] .chat-session-tab-title'))
      .toHaveText(['新会话', '新历史会话内容'], { timeout: 5_000 });
    await expect(activeMessages(page)).toContainText('新历史会话内容');
  });

  test('全局历史页打开会话 → 跳转首页并呈现对话', async ({ page }) => {
    await mockChatRun(page);
    await mockHistoryConv(page);

    // 先落 /knowledge 建立活跃 vault（保持与旧测试一致的 setup）
    await page.goto(`/knowledge?vault=${vault.id}`);
    await expect(page.locator('.kb-shell')).toBeVisible({ timeout: 5_000 });

    // 历史页列出 conv-h → 点击行打开
    await page.goto('/history');
    await expect(page.locator('.history-shell')).toBeVisible({ timeout: 5_000 });
    const row = page.locator('.history-row', { hasText: '历史问题' }).first();
    await expect(row).toBeVisible({ timeout: 5_000 });
    await row.locator('.history-row__main').click();

    // 恢复旧行为：跳转整页对话并呈现该对话（不再就地打开悬浮面板）
    await expect(page).toHaveURL(/\/chat$/, { timeout: 5_000 });
    await expect(page.locator('.home-page')).toBeVisible({ timeout: 5_000 });
    await expect(page.locator('.home-chat-log')).toContainText('历史问题', { timeout: 5_000 });
  });

  test('历史下拉支持搜索：输入关键词按 query 过滤', async ({ page }) => {
    await mockChatRun(page);
    // 搜索感知 mock：有 query 时只返回命中项（模拟 daemon FTS），否则返回全量
    await page.route(/\/api\/conversations(?:\?|$)/, async (route) => {
      const url = new URL(route.request().url());
      const q = url.searchParams.get('query') ?? '';
      const items = q
        ? [{ conversation: { id: 'hit', title: '匹配的会话', updatedAt: Date.now() }, lastMessage: null, messageCount: 1 }]
        : [
            { conversation: { id: 'c1', title: '第一条历史', updatedAt: Date.now() }, lastMessage: null, messageCount: 2 },
            { conversation: { id: 'c2', title: '第二条历史', updatedAt: Date.now() - 86400000 * 2 }, lastMessage: null, messageCount: 3 },
          ];
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ pinnedItems: [], items, nextCursor: null }) });
    });

    await page.goto(`/knowledge?vault=${vault.id}&file=doc.md`);
    await expect(page.locator('.kb-shell')).toBeVisible({ timeout: 5_000 });
    await expect(page.locator('.kb-header-filename-center').first()).toBeVisible({ timeout: 10_000 }); // selectedFile 就绪后再点：否则 filePath=null、面板不带 @文档
    await page.locator('[data-testid="kb-btn-ask-tab"]').click();

    await page.locator('[data-testid="kb-chat-session-history"]').click();
    await expect(page.locator('[data-testid="composer-history-dropdown"]')).toBeVisible();
    await expect(page.locator('[data-testid="composer-history-item"]')).toHaveCount(2);

    // 输入搜索词 → 防抖后按 query 过滤（daemon 返回命中的 1 条）
    await page.locator('[data-testid="composer-history-search"]').fill('匹配');
    await expect(page.locator('[data-testid="composer-history-item"]')).toHaveCount(1, { timeout: 5_000 });
    await expect(page.locator('[data-testid="composer-history-item"]')).toContainText('匹配的会话');
  });

  test('历史下拉 hover 支持重命名与两步删除', async ({ page }) => {
    await mockChatRun(page);
    await mockHistoryConv(page);
    // PATCH（重命名）与 DELETE（删除）conv-h
    await page.route('**/api/conversations/conv-h', async (route) => {
      if (route.request().method() === 'PATCH') {
        const body = JSON.parse(route.request().postData() ?? '{}');
        await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ id: 'conv-h', title: body.title }) });
      } else if (route.request().method() === 'DELETE') {
        await route.fulfill({ status: 204, body: '' });
      } else {
        await route.continue();
      }
    });

    await page.goto(`/knowledge?vault=${vault.id}&file=doc.md`);
    await expect(page.locator('.kb-shell')).toBeVisible({ timeout: 5_000 });
    await expect(page.locator('.kb-header-filename-center').first()).toBeVisible({ timeout: 10_000 }); // selectedFile 就绪后再点：否则 filePath=null、面板不带 @文档
    await page.locator('[data-testid="kb-btn-ask-tab"]').click();
    await page.locator('[data-testid="kb-chat-session-history"]').click();

    const item = page.locator('[data-testid="composer-history-item"]');
    await expect(item).toHaveCount(1);

    // hover → 动作按钮出现
    await item.hover();
    await expect(item.locator('[data-testid="composer-history-rename"]')).toBeVisible();
    await expect(item.locator('[data-testid="composer-history-delete"]')).toBeVisible();

    // 重命名：✏️ → 输入框 → 新标题 → Enter → 标题更新
    await item.locator('[data-testid="composer-history-rename"]').click();
    const input = item.locator('[data-testid="composer-history-rename-input"]');
    await expect(input).toBeVisible();
    await input.fill('改后的标题');
    await input.press('Enter');
    await expect(item.locator('.composer-history-title')).toHaveText('改后的标题');

    // 删除：🗑️ → 两步确认 → 行消失
    await item.hover();
    await item.locator('[data-testid="composer-history-delete"]').click();
    await expect(item.locator('[data-testid="composer-history-delete"]')).toHaveText('确认?');
    await item.locator('[data-testid="composer-history-delete"]').click();
    await expect(page.locator('[data-testid="composer-history-item"]')).toHaveCount(0);
  });

  test('历史下拉按当前知识库过滤（与历史记录页默认口径一致）', async ({ page }) => {
    // 用户报障：对话内的历史下拉没按知识库过滤，混进别的库的会话，
    // 和专门打开的「历史记录」页数据对不上。
    await mockChatRun(page);
    const listRequests: URL[] = [];
    await page.route(/\/api\/conversations(?:\?|$)/, async (route) => {
      listRequests.push(new URL(route.request().url()));
      await route.fulfill({
        status: 200, contentType: 'application/json',
        body: JSON.stringify({
          pinnedItems: [],
          items: [{ conversation: { id: 'conv-h', title: '本库会话', updatedAt: Date.now() }, lastMessage: null, messageCount: 1 }],
          nextCursor: null,
        }),
      });
    });

    await page.goto(`/knowledge?vault=${vault.id}&file=doc.md`);
    await expect(page.locator('.kb-shell')).toBeVisible({ timeout: 5_000 });
    await expect(page.locator('.kb-header-filename-center').first()).toBeVisible({ timeout: 10_000 }); // selectedFile 就绪后再点：否则 filePath=null、面板不带 @文档
    await page.locator('[data-testid="kb-btn-ask-tab"]').click();
    await page.locator('[data-testid="kb-chat-session-history"]').click();
    await expect(page.locator('[data-testid="composer-history-item"]')).toHaveCount(1);

    // 口径提示：让用户知道下拉只列本库（否则像「历史没了」）
    await expect(page.locator('[data-testid="composer-history-scope"]'))
      .toContainText(vault.name);

    // 请求必须带「当前库 + 未归属会话」——这才是历史页 `__current__` 的口径：
    // 少了 vaultId 会混进别的库，少了 includeUnassociated 会漏掉渠道会话。
    const listReq = listRequests.find((u) => u.pathname === '/api/conversations');
    expect(listReq?.searchParams.get('vaultId')).toBe(vault.id);
    expect(listReq?.searchParams.get('includeUnassociated')).toBe('1');
  });

  test('历史下拉高亮当前会话（分不清在看哪条）', async ({ page }) => {
    // 用户报障：会话里打开历史记录，列表里看不出当前是哪一条。
    await mockChatRun(page);
    await mockHistoryConv(page);
    await page.goto(`/knowledge?vault=${vault.id}&file=doc.md`);
    await expect(page.locator('.kb-shell')).toBeVisible({ timeout: 5_000 });
    await expect(page.locator('.kb-header-filename-center').first()).toBeVisible({ timeout: 10_000 }); // selectedFile 就绪后再点：否则 filePath=null、面板不带 @文档
    await page.locator('[data-testid="kb-btn-ask-tab"]').click();

    // 从历史下拉打开 conv-h → 当前会话就是它
    await page.locator('[data-testid="kb-chat-session-history"]').click();
    await page.locator('[data-testid="kb-chat-panel"] [data-testid="composer-history-item"]')
      .filter({ hasText: '历史问题' }).click();
    await expect(page.locator('[data-testid="kb-chat-session-tab"] .chat-session-tab-title'))
      .toHaveText('历史问题', { timeout: 5_000 });

    // 再开历史下拉 → 当前那条要高亮（左侧强调条 + 「当前」标记）
    await page.locator('[data-testid="kb-chat-session-history"]').click();
    const current = page.locator('[data-testid="kb-chat-panel"] [data-testid="composer-history-item"]')
      .filter({ hasText: '历史问题' });
    await expect(current).toHaveAttribute('data-current', 'true', { timeout: 5_000 });
    await expect(current.locator('[data-testid="composer-history-current"]')).toHaveText('当前');
  });

  test('切换知识库：旧库的会话标签不再出现在新库，切回旧库自动恢复', async ({ page }) => {
    // 用户报障：切到另一个知识库后，原库的会话标签仍出现在新库的标签栏里，
    // 点进去却查不到内容。会话标签按库隔离：切库即隐藏，切回即恢复。
    await mockChatRun(page);
    // 重新挂载 controller 时会按 conversationId 拉历史；mockChatRun 自带该路由（默认空历史），
    // 避免真实 daemon 对未知 conversation 404 → onLoadError 关标签。

    const vaultB = await createTempVault('e2e-kb-sessions-b');
    try {
      await page.goto(`/knowledge?vault=${vault.id}&file=doc.md`);
      await expect(page.locator('.kb-shell')).toBeVisible({ timeout: 5_000 });

      // 库 A 里开一个问答会话
      await expect(page.locator('.kb-header-filename-center').first()).toBeVisible({ timeout: 10_000 }); // selectedFile 就绪后再点：否则 filePath=null、面板不带 @文档
      await page.locator('[data-testid="kb-btn-ask-tab"]').click();
      await expect(page.locator('[data-testid="kb-chat-session-tab"]')).toHaveCount(1);
      const input = page.locator('[data-testid="kb-chat-panel"] [data-testid="composer-input"]');
      await input.fill('A 库的问题');
      await page.locator('[data-testid="composer-send"]').click();
      await expect(activeMessages(page)).toContainText('A 库的问题');

      // 切到库 B → A 的会话标签不该再出现（内容也不再串台）
      await page.goto(`/knowledge?vault=${vaultB.id}`);
      await expect(page.locator('.kb-shell')).toBeVisible({ timeout: 5_000 });
      await expect(page.locator('[data-testid="kb-chat-session-tab"]')).toHaveCount(0);

      // 切回库 A → 标签与内容都回来
      await page.goto(`/knowledge?vault=${vault.id}`);
      await expect(page.locator('.kb-shell')).toBeVisible({ timeout: 5_000 });
      await expect(page.locator('[data-testid="kb-chat-session-tab"]')).toHaveCount(1);
      await expect(page.locator('[data-testid="kb-chat-session-tab"] .chat-session-tab-title'))
        .toHaveText('A 库的问题');
    } finally {
      await cleanupTempVault(vaultB);
    }
  });

  test('后台会话流式输出不清空当前会话的勾选态（pruneSelection 门控）', async ({ page }) => {
    // 面板把每个会话标签都挂载（非活动者 display:none），messageSelectionStore 是模块级单例。
    // 旧逻辑：任意视图的 messages 变化都会用自己的 id 集合 pruneStale → 后台标签一动就
    // 清空当前标签的勾选态。回归保护：非活动视图（pruneSelection=false）不得 prune。
    //
    // 长脚本 + frameDelay：每个 SSE 连接都会收到完整流，保证 A 进入勾选态后 B 仍在后台输出。
    const delta = (t: string) => ({ type: 'text_delta', delta: t });
    const longStream = [
      { type: 'status', label: 'running', model: 'claude-sonnet-4-5' },
      ...Array.from({ length: 24 }, (_, i) => delta(i === 23 ? '末句-END' : '继续 ')),
      { type: 'turn_end', stopReason: 'end_turn' },
      { type: 'usage', usage: { input_tokens: 10, output_tokens: 5 }, costUsd: 0.001 },
    ];
    await mockChatRun(page, { frameDelay: 200, script: longStream });
    await page.goto(`/knowledge?vault=${vault.id}&file=doc.md`);
    await expect(page.locator('.kb-shell')).toBeVisible({ timeout: 5_000 });

    const panel = page.locator('[data-testid="kb-chat-panel"]');
    // 每个会话都常驻一份 DOM，非活动者 display:none —— 一律限定到可见（活动）会话。
    const activeSession = panel.locator('.file-chat-session:visible');
    const activeInput = activeSession.locator('[data-testid="composer-input"]');
    const activeSend = activeSession.locator('[data-testid="composer-send"]');
    const activeMsgs = activeSession.locator('.file-chat-messages');

    // 会话 A：发一条并等它跑完（末句出现 = 流结束，消息集稳定，勾选 id 不会被自身流变化冲掉）。
    await page.locator('[data-testid="kb-btn-ask-tab"]').click();
    await activeInput.fill('A 的问题');
    await activeSend.click();
    await expect(activeMsgs).toContainText('末句-END', { timeout: 20_000 });

    // 新建会话 B（成为活动标签）。
    await page.locator('[data-testid="kb-chat-session-new"]').click();
    await expect(page.locator('[data-testid="kb-chat-session-tab"]')).toHaveCount(2);

    // 在 B 里发一条（长流）→ B 先流式一段时间。
    await activeInput.fill('B 的问题');
    await activeSend.click();
    await expect(activeMsgs.locator('[data-testid="assistant-message"]')).toBeVisible({ timeout: 10_000 });

    // 切回会话 A —— A 活动、持有勾选态；B 退到后台继续流式输出。
    await page.locator('[data-testid="kb-chat-session-tab"]').first().click();
    await expect(activeMsgs).toContainText('A 的问题');

    // A 进入勾选态：末条助手 ⋯ → 删除 → 预勾选 user + assistant = 2。
    const aLastAssistant = activeMsgs.locator('[data-testid="assistant-message"]').last();
    await aLastAssistant.hover();
    await aLastAssistant.locator('[data-testid="msg-overflow-btn"]').click();
    await panel.locator('[data-testid="overflow-item-delete"]').click();
    await expect(activeSession.locator('[data-testid="selection-confirm-bar"]')).toContainText('已选 2 条');

    // 关键窗口：等后台会话 B 再来几个 token（B 的 messages 因此变化）。
    // 旧逻辑会用 B 的 id 集合 pruneStale —— A 的选中 id 不在其中，被静默清空成「已选 0 条」。
    await page.waitForTimeout(1_500);

    // 门控生效：A 的勾选态不受后台会话影响，条数不变。
    await expect(activeSession.locator('[data-testid="selection-confirm-bar"]')).toContainText('已选 2 条');
  });
});
