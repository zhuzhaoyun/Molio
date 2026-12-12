import { test, expect } from '@playwright/test';
import { gotoHome, gotoChatSpa, sendMessage, clickNav } from './helpers/navigation';
import { mockChatRun, unmockAll, SCRIPTS } from './helpers/mock-sse';
import { createTempVault, cleanupTempVault } from './helpers/cleanup';

/**
 * @area chat
 * @priority P1
 *
 * 会话产出聚合面板（主页 dock）——本次会话 Molio 写入的 KB 文件 rollup。
 * 纯前端聚合（aggregateSessionOutput）；外部引用（读过的文件 / 网页 URL）只在
 * 消息内联 SourceChips 展示，不进产出面板。触及 HomePage.tsx / App.tsx →
 * 全量 E2E 门禁；CLAUDE.md「UI 改动与 E2E 同 commit」。
 */

// 写入产物（全部绝对路径）：产出文档 3 篇（新建 1 / 更新 2）+ 脚本 1 个 +
// 登记元文件 3 个（各级 INDEX.md / log.md / hot.md → 折叠区）+ 同一 hot.md 的 ./ 相对形态
// （对齐真实 agent：上报形态不稳定、还会把构建脚本写进 vault）。vaultPath 动态注入。
// 另含两类「必须完全不出现」的写入：隐藏目录（.molio/agent 的中间产物）与库外路径
// （Claude Code 自己的 memory 文件）—— 它们的预览与定位必然失败。
const OUTSIDE_PATH = '/tmp/molio-e2e-outside/memory/MEMORY.md';
function buildAbsRun(vaultPath: string) {
  const news = `${vaultPath}/wiki/2026-08-27-新闻要点.md`;
  const review = `${vaultPath}/wiki/2026-08-27-要闻综述.md`;
  const deep = `${vaultPath}/wiki/2026-08-27-深度报道.md`;
  return [
    { type: 'status', label: 'running', model: 'claude-sonnet-4-5' },
    // 新建一篇产出文档
    { type: 'tool_use', id: 'w1', name: 'Write', input: { file_path: news, content: '# 新闻要点\n\n近端上下文正文\n' } },
    { type: 'tool_result', toolUseId: 'w1', content: '已写入', isError: false },
    // 改一篇已有文档：先 Read（覆写判据的依据）再 Edit 带 old/new → 变更 tab 的 ±行数来源。
    // 这条以前挂在 INDEX.md 上 —— 元文件已归折叠区，±diff 覆盖必须落在真正的产出文档上。
    { type: 'tool_use', id: 'r1', name: 'Read', input: { file_path: review } },
    { type: 'tool_result', toolUseId: 'r1', content: '全文 318 字', isError: false },
    { type: 'tool_use', id: 'w2', name: 'Edit', input: {
      file_path: review, old_string: '摘要\n全文 318 字\n结尾', new_string: '摘要\n全文 319 字\n结尾',
    } },
    { type: 'tool_result', toolUseId: 'w2', content: '已更新', isError: false },
    // 覆写既有文档的 Write（先 Read 过）→ 必须是「更新」而不是「新建」：判据是会话内
    // 该路径出现过没有，不是用了哪个工具（用户报障即「每次都显示新建」）。
    { type: 'tool_use', id: 'r2', name: 'Read', input: { file_path: deep } },
    { type: 'tool_result', toolUseId: 'r2', content: '旧稿正文', isError: false },
    { type: 'tool_use', id: 'w3', name: 'Write', input: { file_path: deep, content: '# 深度报道\n\n重写后的正文\n' } },
    { type: 'tool_result', toolUseId: 'w3', content: '已写入', isError: false },
    // 登记元文件（各级 INDEX.md / log.md / hot.md）：agent 每次操作都重写一遍，但不是产出 → 折叠区
    { type: 'tool_use', id: 'w4', name: 'Edit', input: { file_path: `${vaultPath}/wiki/INDEX.md`, old_string: '内容页共 318 页', new_string: '内容页共 319 页' } },
    { type: 'tool_result', toolUseId: 'w4', content: '已更新', isError: false },
    { type: 'tool_use', id: 'w5', name: 'Edit', input: { file_path: `${vaultPath}/wiki/log.md` } },
    { type: 'tool_result', toolUseId: 'w5', content: '已更新', isError: false },
    { type: 'tool_use', id: 'w6', name: 'Write', input: { file_path: `${vaultPath}/wiki/hot.md`, content: '# 热点\n' } },
    { type: 'tool_result', toolUseId: 'w6', content: '已写入', isError: false },
    // 构建脚本也写进 vault（库内非文档）
    { type: 'tool_use', id: 'w7', name: 'Write', input: { file_path: `${vaultPath}/scripts/build_report.py`, content: 'import re\n\nprint("build report")\n' } },
    { type: 'tool_result', toolUseId: 'w7', content: '已写入', isError: false },
    // 同一 hot.md 的另一种上报形态 —— 聚合层应去重，不得出现两个 hot.md
    { type: 'tool_use', id: 'w8', name: 'Edit', input: { file_path: './wiki/hot.md' } },
    { type: 'tool_result', toolUseId: 'w8', content: '已更新', isError: false },
    // 隐藏目录（agent 中间产物）—— 不进面板任何一栏
    { type: 'tool_use', id: 'w9', name: 'Write', input: { file_path: `${vaultPath}/.molio/wiki-build/plan.md`, content: '# 页面规划' } },
    { type: 'tool_result', toolUseId: 'w9', content: '已写入', isError: false },
    // 库外路径（Claude Code memory）—— 不进面板任何一栏
    { type: 'tool_use', id: 'w10', name: 'Write', input: { file_path: OUTSIDE_PATH, content: '# Memory' } },
    { type: 'tool_result', toolUseId: 'w10', content: '已写入', isError: false },
    { type: 'text_delta', delta: '归档完成。' },
    { type: 'turn_end', stopReason: 'end_turn' },
    { type: 'usage', usage: { input_tokens: 900, output_tokens: 120 }, costUsd: 0.02 },
  ] as const;
}

// Write 产物 1 个 + WebSearch 来源 2 个（来源不再进面板，仅用于验证「外部引用不混入产出」）
const outputRun = [
  { type: 'status', label: 'running' },
  { type: 'tool_use', id: 'w1', name: 'Write', input: { file_path: '产出/总结.md' } },
  { type: 'tool_result', toolUseId: 'w1', content: '已写入', isError: false },
  { type: 'tool_use', id: 'ws1', name: 'WebSearch', input: { query: '今日科技新闻' } },
  { type: 'tool_result', toolUseId: 'ws1', content: '英伟达 https://www.ithome.com/a\n小米 https://36kr.com/p/1', isError: false },
  { type: 'text_delta', delta: '已整理完毕。' },
  { type: 'turn_end', stopReason: 'end_turn' },
  { type: 'usage', usage: { input_tokens: 400, output_tokens: 60 }, costUsd: 0.02 },
];

test.describe('Home 会话产出面板', () => {
  test.afterEach(async ({ page }) => {
    await unmockAll(page);
  });

  test('dock 默认关闭；toggle 打开后聚合写入/stats（外部引用不混入）', async ({ page }) => {
    await mockChatRun(page, { script: outputRun });
    await gotoHome(page);
    // 默认关闭：面板不在 DOM
    await expect(page.locator('[data-testid="session-output-panel"]')).toHaveCount(0);
    await sendMessage(page, '整理产出');
    // 完成态：有工具 → hasWorkBlock → 工作块折叠摘要头
    await expect(page.locator('[data-testid="work-timeline-summary"]')).toBeVisible({ timeout: 15_000 });
    // toggle 打开
    await page.locator('[data-testid="home-output-toggle"]').click();
    const panel = page.locator('[data-testid="session-output-panel"]');
    await expect(panel).toBeVisible();
    // 写入 1 项（label=basename 总结.md）
    await expect(panel.locator('[data-testid="session-output-write"]')).toHaveCount(1);
    await expect(panel.locator('[data-testid="session-output-write"]')).toContainText('总结.md');
    // 来源不混入概览：引用在独立 tab（session-output-tab-sources），概览内不得出现引用条目
    await expect(panel.locator('[data-testid="session-output-source"]')).toHaveCount(0);
    // stats 行
    await expect(panel.locator('[data-testid="session-output-stats"]')).toContainText('写入 1 · 1 轮');
  });

  test('引用 tab：URL 来源单独成组（不与产出同屏）', async ({ page }) => {
    await mockChatRun(page, { script: outputRun });
    await gotoHome(page);
    await sendMessage(page, '整理产出');
    await expect(page.locator('[data-testid="work-timeline-summary"]')).toBeVisible({ timeout: 15_000 });
    await page.locator('[data-testid="home-output-toggle"]').click();
    const panel = page.locator('[data-testid="session-output-panel"]');

    await panel.locator('[data-testid="session-output-tab-sources"]').click();
    // outputRun 只有 WebSearch 的 2 条 URL → 文件组为空，URL 折叠组出现
    await expect(panel.locator('[data-testid="session-output-source"]')).toHaveCount(0);
    const urlGroup = panel.locator('[data-testid="session-output-sources-urls"]');
    await expect(urlGroup).toBeVisible();
    await expect(urlGroup).toContainText('网页链接 2');
    // URL 行必须是真 <a>：新窗口打开（target=_blank）+ 原样 href——review 记录此前未断言
    const urlRows = urlGroup.locator('a[data-testid="session-output-source-url"]');
    await expect(urlRows).toHaveCount(2);
    await expect(urlRows.filter({ hasText: 'ithome.com' })).toHaveAttribute('href', 'https://www.ithome.com/a');
    await expect(urlRows.filter({ hasText: '36kr.com' })).toHaveAttribute('href', 'https://36kr.com/p/1');
    await expect(urlRows.first()).toHaveAttribute('target', '_blank');
  });

  test('引用 tab：显示本会话读入的文件 + 计数', async ({ page }) => {
    const vault = await createTempVault('e2e-dock-sources');
    try {
      await page.addInitScript((id) => { localStorage.setItem('molio.activeVaultId', id); }, vault.id);
      await mockChatRun(page, { script: buildAbsRun(vault.path) });
      await gotoHome(page);
      await sendMessage(page, '归档');
      await expect(page.locator('[data-testid="work-timeline-summary"]')).toBeVisible({ timeout: 15_000 });
      await page.locator('[data-testid="home-output-toggle"]').click();
      const panel = page.locator('[data-testid="session-output-panel"]');

      await panel.locator('[data-testid="session-output-tab-sources"]').click();
      const sources = panel.locator('[data-testid="session-output-source"]');
      await expect(sources).toHaveCount(2); // r1 Read 要闻综述 + r2 Read 深度报道
      await expect(sources.filter({ hasText: '要闻综述' })).toHaveCount(1);
    } finally {
      await cleanupTempVault(vault);
    }
  });

  /**
   * 点击引用行 → dock 内预览打开（md 渲染）。真机验收（2026-10-20）人工覆盖过
   * 该路径，但自动化一直缺失——review 记录的测试缺口之一。
   * 前置：文件必须真实存在于 temp vault（mock 只回放事件，不落盘），预览的
   * 内容拉取才拿得到正文。
   */
  test('引用 tab：点击文件行 → dock 内预览打开', async ({ page }) => {
    const vault = await createTempVault('e2e-sources-preview');
    try {
      const { writeFileSync, mkdirSync } = await import('node:fs');
      const { join } = await import('node:path');
      mkdirSync(join(vault.path, 'wiki'), { recursive: true });
      writeFileSync(join(vault.path, 'wiki', '要闻综述.md'), '# 要闻综述\n\n预览用正文', 'utf-8');
      await page.addInitScript((id) => { localStorage.setItem('molio.activeVaultId', id); }, vault.id);
      await mockChatRun(page, { script: buildAbsRun(vault.path) });
      await gotoHome(page);
      await sendMessage(page, '归档');
      await expect(page.locator('[data-testid="work-timeline-summary"]')).toBeVisible({ timeout: 15_000 });
      await page.locator('[data-testid="home-output-toggle"]').click();
      const panel = page.locator('[data-testid="session-output-panel"]');

      await panel.locator('[data-testid="session-output-tab-sources"]').click();
      await panel.locator('[data-testid="session-output-source"]').filter({ hasText: '要闻综述' }).click();
      await expect(panel.locator('[data-testid="session-output-preview-back"]')).toBeVisible();
      await expect(panel.locator('[data-testid="session-output-preview-filename"]')).toContainText('要闻综述');
      // 返回引用列表
      await panel.locator('[data-testid="session-output-preview-back"]').click();
      await expect(panel.locator('[data-testid="session-output-source"]')).toHaveCount(2);
    } finally {
      await cleanupTempVault(vault);
    }
  });

  /**
   * 计数语义 = 引用次数，不是「有几条消息引用过」。
   * 回归背景：extractSources 的 chip 口径在单条消息内就按 target 去重，于是同一轮里
   * 读了 2 次同一文件，面板 badge 却显示 1 —— 一排「1」看着像坏掉的数字。
   */
  test('引用 tab：计数 = 引用次数（同一轮读两次同一文件 → 2）', async ({ page }) => {
    const vault = await createTempVault('e2e-sources-count');
    try {
      await page.addInitScript((id) => { localStorage.setItem('molio.activeVaultId', id); }, vault.id);
      const f = `${vault.path}/wiki/a.md`;
      await mockChatRun(page, {
        script: [
          { type: 'status', label: 'running' },
          { type: 'tool_use', id: 'r1', name: 'Read', input: { file_path: f } },
          { type: 'tool_result', toolUseId: 'r1', content: 'x', isError: false },
          { type: 'tool_use', id: 'r2', name: 'Read', input: { file_path: f } },
          { type: 'tool_result', toolUseId: 'r2', content: 'x', isError: false },
          { type: 'text_delta', delta: 'done' },
          { type: 'turn_end', stopReason: 'end_turn' },
          { type: 'usage', usage: { input_tokens: 10, output_tokens: 5 }, costUsd: 0 },
        ],
      });
      await gotoHome(page);
      await sendMessage(page, '读两遍');
      await expect(page.locator('[data-testid="work-timeline-summary"]')).toBeVisible({ timeout: 15_000 });
      await page.locator('[data-testid="home-output-toggle"]').click();
      const panel = page.locator('[data-testid="session-output-panel"]');

      await panel.locator('[data-testid="session-output-tab-sources"]').click();
      const sources = panel.locator('[data-testid="session-output-source"]');
      await expect(sources).toHaveCount(1);
      await expect(sources.first().locator('[data-testid="session-output-source-count"]')).toHaveText('2');
    } finally {
      await cleanupTempVault(vault);
    }
  });

  /**
   * 登记骨架（INDEX/log/hot）是 wiki 技能每次启动必读的导航文件 —— 真机验收里它们
   * 占主列表 4/15，「乱」有一半是它们贡献的。必须折进「索引·日志」组（与产出面板
   * 对同名文件的处理对齐），主列表只留真实内容。
   */
  test('引用 tab：登记骨架折叠进「索引·日志」组，不占主列表', async ({ page }) => {
    const vault = await createTempVault('e2e-sources-meta');
    try {
      await page.addInitScript((id) => { localStorage.setItem('molio.activeVaultId', id); }, vault.id);
      await mockChatRun(page, {
        script: [
          { type: 'status', label: 'running' },
          { type: 'tool_use', id: 'r1', name: 'Read', input: { file_path: `${vault.path}/wiki/信用卡诈骗罪.md` } },
          { type: 'tool_result', toolUseId: 'r1', content: '正文', isError: false },
          { type: 'tool_use', id: 'm1', name: 'Read', input: { file_path: `${vault.path}/wiki/INDEX.md` } },
          { type: 'tool_result', toolUseId: 'm1', content: '索引', isError: false },
          { type: 'tool_use', id: 'm2', name: 'Read', input: { file_path: `${vault.path}/hot.md` } },
          { type: 'tool_result', toolUseId: 'm2', content: '缓存', isError: false },
          { type: 'text_delta', delta: 'done' },
          { type: 'turn_end', stopReason: 'end_turn' },
          { type: 'usage', usage: { input_tokens: 10, output_tokens: 5 }, costUsd: 0 },
        ],
      });
      await gotoHome(page);
      await sendMessage(page, '问点东西');
      await expect(page.locator('[data-testid="work-timeline-summary"]')).toBeVisible({ timeout: 15_000 });
      await page.locator('[data-testid="home-output-toggle"]').click();
      const panel = page.locator('[data-testid="session-output-panel"]');

      await panel.locator('[data-testid="session-output-tab-sources"]').click();
      // 主列表只有真实内容文件
      const sources = panel.locator('[data-testid="session-output-source"]');
      await expect(sources).toHaveCount(1);
      await expect(sources.first()).toContainText('信用卡诈骗罪.md');
      // 骨架归折叠组：默认收起（details 子元素不渲染为可见），组头带计数。
      // 注意断言用可见性而非 DOM 计数 —— <details> 收起时子元素仍在 DOM。
      const metaGroup = panel.locator('[data-testid="session-output-sources-meta"]');
      await expect(metaGroup).toBeVisible();
      await expect(metaGroup).toContainText('索引·日志 2');
      const metaItems = panel.locator('[data-testid="session-output-meta-item"]');
      await expect(metaItems).toHaveCount(2);
      await expect(metaItems.first()).toBeHidden(); // 收起时不占视觉
      // 展开可见是哪几份
      await metaGroup.locator('summary').click();
      await expect(metaItems.first()).toBeVisible();
      await expect(metaGroup).toContainText('INDEX.md');
      // 统计只数真实内容文件，骨架不冒充「引用 N 个文件」
      await expect(panel.locator('[data-testid="session-output-stats"]')).toContainText('引用 1 个文件 · 共 1 次');
    } finally {
      await cleanupTempVault(vault);
    }
  });

  /**
   * 面板必须自己说明「少了什么」：消息内联的引用标签照单全收库外文件、隐藏目录、
   * 检索目录，面板按「点得开才算数」过滤掉了它们 —— 不说明就会让人以为面板漏了。
   * 同时标题/统计随 tab 变：引用 tab 里写「会话产出 · 写入 0 · 1 轮」是错的。
   */
  test('引用 tab：标题/统计随 tab 变；未展示的引用明说并可展开', async ({ page }) => {
    const vault = await createTempVault('e2e-sources-omitted');
    try {
      await page.addInitScript((id) => { localStorage.setItem('molio.activeVaultId', id); }, vault.id);
      await mockChatRun(page, {
        script: [
          { type: 'status', label: 'running' },
          { type: 'tool_use', id: 'r1', name: 'Read', input: { file_path: `${vault.path}/wiki/keep.md` } },
          { type: 'tool_result', toolUseId: 'r1', content: 'x', isError: false },
          { type: 'tool_use', id: 'o1', name: 'Read', input: { file_path: '/outside/memory/MEMORY.md' } },
          { type: 'tool_result', toolUseId: 'o1', content: 'x', isError: false },
          { type: 'tool_use', id: 'h1', name: 'Read', input: { file_path: `${vault.path}/.molio/cache/x.md` } },
          { type: 'tool_result', toolUseId: 'h1', content: 'x', isError: false },
          { type: 'tool_use', id: 'g1', name: 'Grep', input: { pattern: '罪', path: `${vault.path}/wiki` } },
          { type: 'tool_result', toolUseId: 'g1', content: 'x', isError: false },
          { type: 'text_delta', delta: 'done' },
          { type: 'turn_end', stopReason: 'end_turn' },
          { type: 'usage', usage: { input_tokens: 10, output_tokens: 5 }, costUsd: 0 },
        ],
      });
      await gotoHome(page);
      await sendMessage(page, '问点东西');
      await expect(page.locator('[data-testid="work-timeline-summary"]')).toBeVisible({ timeout: 15_000 });
      await page.locator('[data-testid="home-output-toggle"]').click();
      const panel = page.locator('[data-testid="session-output-panel"]');

      // 概览 tab：标题是「会话产出」
      await expect(panel.locator('[data-testid="session-output-title"]')).toHaveText('会话产出');
      await panel.locator('[data-testid="session-output-tab-sources"]').click();
      // 引用 tab：标题换成「会话引用」，统计不再说「写入 0」
      await expect(panel.locator('[data-testid="session-output-title"]')).toHaveText('会话引用');
      await expect(panel.locator('[data-testid="session-output-stats"]')).toContainText('引用 1 个文件');
      await expect(panel.locator('[data-testid="session-output-stats"]')).not.toContainText('写入');

      // 未展示分组：2 条（真库外 MEMORY.md / 检索目录 wiki）
      // —— `.molio/cache/x.md` 是**库内**路径（过程产物），归「媒体与过程产物」折叠组，
      //    不是「库外」：它能预览，只是不是答案的依据。
      const omitted = panel.locator('[data-testid="session-output-sources-omitted"]');
      await expect(omitted).toBeVisible();
      await expect(omitted).toContainText('另有 2 条未展示');
      // 展开能看到是哪几条
      await omitted.locator('summary').click();
      await expect(omitted).toContainText('MEMORY.md');

      // 媒体与过程产物组：库内过程产物单独成组（与消息内联引用区同口径）
      const media = panel.locator('[data-testid="session-output-sources-media"]');
      await expect(media).toBeVisible();
      await expect(media).toContainText('媒体与过程产物');
      await media.locator('summary').click();
      await expect(media).toContainText('x.md');
    } finally {
      await cleanupTempVault(vault);
    }
  });

  test('跨消息聚合去重：两轮 Write 同路径 → 只显示一次', async ({ page }) => {
    await mockChatRun(page, { script: outputRun });
    await gotoHome(page);
    await sendMessage(page, '第一轮');
    await expect(page.locator('[data-testid="work-timeline-summary"]')).toBeVisible({ timeout: 15_000 });
    await sendMessage(page, '第二轮');
    await expect(page.locator('[data-testid="assistant-message"]')).toHaveCount(2, { timeout: 15_000 });
    await page.locator('[data-testid="home-output-toggle"]').click();
    const panel = page.locator('[data-testid="session-output-panel"]');
    // writes 跨消息按 path 去重 → 仍 1 项；turns=2
    await expect(panel.locator('[data-testid="session-output-write"]')).toHaveCount(1);
    await expect(panel.locator('[data-testid="session-output-stats"]')).toContainText('2 轮');
  });

  test('点击写入项 → 面板内嵌预览渲染文件内容；返回恢复列表（不跳转知识库）', async ({ page }) => {
    const vault = await createTempVault('e2e-dock-preview');
    try {
      // 真实 vault 存在 → 写入项可点；拦截 readFile 返回 mock 内容（不依赖真实文件落盘）
      await page.addInitScript((id) => { localStorage.setItem('molio.activeVaultId', id); }, vault.id);
      await page.route('**/knowledge/vaults/*/files/**', (route) => {
        return route.fulfill({
          json: {
            path: '产出/总结.md',
            content: '# Mock 预览标题\n\n预览正文内容段落',
            size: 100,
            modifiedAt: Date.now(),
          },
        });
      });
      await mockChatRun(page, { script: outputRun });
      await gotoHome(page);
      await sendMessage(page, '整理产出');
      await expect(page.locator('[data-testid="work-timeline-summary"]')).toBeVisible({ timeout: 15_000 });
      await page.locator('[data-testid="home-output-toggle"]').click();
      const panel = page.locator('[data-testid="session-output-panel"]');
      // 点击写入项 → 预览视图出现，mock 内容渲染可见
      await panel.locator('[data-testid="session-output-write"]').click();
      await expect(panel.locator('[data-testid="session-output-preview"]')).toBeVisible();
      await expect(panel.locator('[data-testid="session-output-preview"]')).toContainText('Mock 预览标题');
      await expect(panel.locator('[data-testid="session-output-preview"]')).toContainText('预览正文内容段落');
      // 仍在整页对话（未跳转知识库）—— 不打破对话注意力
      await expect(page).toHaveURL(/\/chat$/);
      // 返回 → 列表恢复
      await panel.locator('[data-testid="session-output-preview-back"]').click();
      await expect(panel.locator('[data-testid="session-output-write"]')).toHaveCount(1);
      await expect(panel.locator('[data-testid="session-output-preview"]')).toHaveCount(0);
    } finally {
      await cleanupTempVault(vault);
    }
  });

  test('无产出会话显示空态', async ({ page }) => {
    await mockChatRun(page, { script: SCRIPTS.simpleTextReply });
    await gotoHome(page);
    await sendMessage(page, '纯问答');
    // 无工具 → 无工作块 → 完成态信号用独立 usage-footer
    await expect(page.locator('[data-testid="usage-footer"]')).toBeVisible({ timeout: 15_000 });
    await page.locator('[data-testid="home-output-toggle"]').click();
    const panel = page.locator('[data-testid="session-output-panel"]');
    await expect(panel.locator('[data-testid="session-output-empty"]')).toBeVisible();
    await expect(panel.locator('[data-testid="session-output-write"]')).toHaveCount(0);
  });

  test('只写了脚本的会话：不冒充「没有写入产出的记录」，只给折叠区', async ({ page }) => {
    // 空态判据若只看 docs 清单，一个「只生成脚本」的会话会同时显示
    // 「该会话没有写入产出的记录」和「其他写入 1 项」—— 自相矛盾。
    await mockChatRun(page, {
      script: [
        { type: 'status', label: 'running' },
        { type: 'tool_use', id: 's1', name: 'Write', input: { file_path: 'scripts/build_report.py', content: 'print(1)\n' } },
        { type: 'tool_result', toolUseId: 's1', content: '已写入', isError: false },
        { type: 'text_delta', delta: '脚本就绪。' },
        { type: 'turn_end', stopReason: 'end_turn' },
        { type: 'usage', usage: { input_tokens: 400, output_tokens: 60 }, costUsd: 0.02 },
      ],
    });
    await gotoHome(page);
    await sendMessage(page, '生成脚本');
    await expect(page.locator('[data-testid="work-timeline-summary"]')).toBeVisible({ timeout: 15_000 });
    await page.locator('[data-testid="home-output-toggle"]').click();
    const panel = page.locator('[data-testid="session-output-panel"]');

    // 先钉住面板已渲染出内容（否则 toHaveCount(0) 在内容落地前就秒过 = 假绿）
    const toggle = panel.locator('[data-testid="session-output-others-toggle"]');
    await expect(toggle).toBeVisible();
    await expect(toggle).toContainText('其他写入 1 项');
    await expect(panel.locator('[data-testid="session-output-empty"]')).toHaveCount(0);
    await expect(panel.locator('[data-testid="session-output-write"]')).toHaveCount(0);

    // 默认收起 → 条目不在 DOM；展开后才出现
    await expect(panel.locator('[data-testid="session-output-other-item"]')).toHaveCount(0);
    await toggle.click();
    await expect(panel.locator('[data-testid="session-output-other-item"]')).toHaveCount(1);
    await expect(panel.locator('[data-testid="session-output-other-item"]')).toContainText('build_report.py');
  });

  test('点击定位 → 展开工作块并高亮生成该文件的工具步（不触发预览）', async ({ page }) => {
    await mockChatRun(page, { script: outputRun });
    await gotoHome(page);
    await sendMessage(page, '整理产出');
    await expect(page.locator('[data-testid="work-timeline-summary"]')).toBeVisible({ timeout: 15_000 });
    await page.locator('[data-testid="home-output-toggle"]').click();
    const panel = page.locator('[data-testid="session-output-panel"]');
    // hover 写入行 → 定位按钮可见（stopPropagation：不打开预览）
    await panel.locator('[data-testid="session-output-write"]').hover();
    await panel.locator('[data-testid="session-output-locate"]').click();
    await expect(page.locator('[data-testid="session-output-preview"]')).toHaveCount(0);
    // 折叠的工作块自动展开，目标工具行（Write w1）出现在 DOM 并被闪烁标记
    const target = page.locator('.work-block-detail [data-tool-id="w1"]');
    await expect(target).toBeVisible({ timeout: 5_000 });
    await expect(target).toHaveClass(/evidence-flash/);
  });

  test('绝对路径写入项预览：readFile 请求保留 %2F 编码；形态归一化去重；py 走代码视图', async ({ page }) => {
    const vault = await createTempVault('e2e-dock-abs-path');
    try {
      await page.addInitScript((id) => { localStorage.setItem('molio.activeVaultId', id); }, vault.id);
      // 拦 readFile：断言 URL 里绝对路径保持 %2F 编码；若被还原成真实斜杠则判死。
      // .py 返回代码内容，验证预览走代码视图而非 markdown 渲染。
      let sawEncoded = false;
      let sawRawSlash = false;
      const newsAbs = `${vault.path}/wiki/2026-08-27-新闻要点.md`;
      const reviewAbs = `${vault.path}/wiki/2026-08-27-要闻综述.md`;
      const deepAbs = `${vault.path}/wiki/2026-08-27-深度报道.md`;
      const pyAbs = `${vault.path}/scripts/build_report.py`;
      const hotAbs = `${vault.path}/wiki/hot.md`;
      await page.route('**/knowledge/vaults/*/files/**', (route) => {
        const rawUrl = route.request().url();
        if (rawUrl.includes(encodeURIComponent(newsAbs))) sawEncoded = true;
        if (/\/files\/\//.test(rawUrl)) sawRawSlash = true;
        const decoded = decodeURIComponent(rawUrl);
        const isPy = decoded.endsWith('.py');
        return route.fulfill({
          json: {
            path: isPy ? pyAbs : newsAbs,
            content: isPy
              ? 'import re\n\nprint("build report")\n'
              : '# 新闻要点\n\n近端上下文正文',
            size: 100, modifiedAt: Date.now(),
          },
        });
      });
      await mockChatRun(page, { script: buildAbsRun(vault.path) });
      await gotoHome(page);
      await sendMessage(page, '归档');
      await expect(page.locator('[data-testid="work-timeline-summary"]')).toBeVisible({ timeout: 15_000 });
      await page.locator('[data-testid="home-output-toggle"]').click();
      const panel = page.locator('[data-testid="session-output-panel"]');

      // ── 三层分流 ──
      // 主列表：3 篇库内文档，分「新建 1 / 更新 2」两段（清单一列到底会被读成全是新建）
      await expect(panel.locator('[data-testid="session-output-write"]')).toHaveCount(3);
      await expect(panel.locator('[data-testid="session-output-section-creates"]')).toContainText('新建 1');
      await expect(panel.locator('[data-testid="session-output-section-updates"]')).toContainText('更新 2');
      await expect(panel.locator('[data-testid="session-output-stats"]')).toContainText('写入 3 · 1 轮');
      // kind 判据是「会话里该路径出现过没有」，不是工具名：新建的 Write → create；
      // Read 过的文档再用 Write 覆写 → update（用户报障的核心：一切 Write 都标成了新建）
      await expect(panel.locator(`[data-path=${JSON.stringify(newsAbs)}]`)).toHaveAttribute('data-kind', 'create');
      await expect(panel.locator(`[data-path=${JSON.stringify(deepAbs)}]`)).toHaveAttribute('data-kind', 'update');
      await expect(panel.locator(`[data-path=${JSON.stringify(reviewAbs)}]`)).toHaveAttribute('data-kind', 'update');
      // 折叠区（登记元文件 INDEX.md·log.md·hot.md + 脚本）默认收起：条目不进 DOM
      await expect(panel.locator('[data-testid="session-output-others-toggle"]')).toContainText('其他写入 4 项');
      await expect(panel.locator('[data-testid="session-output-others-toggle"]')).toContainText('索引·日志·脚本');
      await expect(panel.locator('[data-testid="session-output-other-item"]')).toHaveCount(0);
      // 隐藏目录与库外写入：任何一栏都不得出现
      await expect(panel.locator('[data-path*=".molio"]')).toHaveCount(0);
      await expect(panel.locator(`[data-path=${JSON.stringify(OUTSIDE_PATH)}]`)).toHaveCount(0);
      await expect(panel).not.toContainText('MEMORY.md');
      await expect(panel).not.toContainText('plan.md');

      // md 预览正常渲染（不是「无法读取」错误）
      await panel.locator(`[data-path=${JSON.stringify(newsAbs)}]`).click();
      await expect(panel.locator('[data-testid="session-output-preview"]')).toContainText('近端上下文正文', { timeout: 5_000 });
      await panel.locator('[data-testid="session-output-preview-back"]').click();

      // 展开折叠区 → 元文件与脚本出现（可追溯，但不占主列表）
      await panel.locator('[data-testid="session-output-others-toggle"]').click();
      await expect(panel.locator('[data-testid="session-output-other-item"]')).toHaveCount(4);
      const others = panel.locator('[data-testid="session-output-others"]');
      await expect(others).toContainText('build_report.py');
      await expect(others).toContainText('INDEX.md');
      await expect(others).toContainText('log.md');
      // hot.md 的 ./ 相对形态不产生第二行
      await expect(panel.locator(`[data-path=${JSON.stringify(hotAbs)}]`)).toHaveCount(1);
      await expect(panel.locator('[data-testid="session-output-write"]').filter({ hasText: 'hot.md' })).toHaveCount(0);

      // .py 脚本 → 等宽代码视图原文展示，不被 markdown 吞掉
      await panel.locator(`[data-path=${JSON.stringify(pyAbs)}]`).click();
      const codeView = panel.locator('.session-output-preview-code');
      await expect(codeView).toBeVisible({ timeout: 5_000 });
      await expect(codeView).toContainText('print("build report")');
      await panel.locator('[data-testid="session-output-preview-back"]').click();

      // ── 变更 tab：WorkBuddy 式两级 —— 文件概要行（±行数）默认全折叠，点击展开逐条 diff ──
      await panel.locator('[data-testid="session-output-tab-changes"]').click();
      // 只余 3 个产出文档分组：登记元文件（INDEX.md / log.md / hot.md）、脚本、隐藏目录、
      // 库外写入都不进变更序列 —— 用户不关心的文件在变更 tab 同样不该占位。
      await expect(panel.locator('[data-testid="session-output-change-group"]')).toHaveCount(3);
      const changesBody = panel.locator('[data-testid="session-output-changes"]');
      for (const absent of ['INDEX.md', 'hot.md', 'log.md', 'build_report.py']) {
        await expect(changesBody).not.toContainText(absent);
      }
      // 折叠态：不渲染任何 diff
      await expect(panel.locator('[data-testid="session-output-diff"]')).toHaveCount(0);
      // 更新过的产出文档概要：Edit(318→319) 各一行 → +1 −1
      const reviewFile = panel.locator('[data-testid="session-output-change-file"]', { hasText: '要闻综述.md' });
      await expect(reviewFile.locator('.is-add')).toHaveText('+1');
      await expect(reviewFile.locator('.is-del')).toHaveText('−1');
      // 点击展开 → 行级 diff 出现（−318 / +319）
      await reviewFile.click();
      const reviewGroup = panel.locator('[data-testid="session-output-change-group"]', { hasText: '要闻综述.md' });
      await expect(reviewGroup.locator('[data-testid="session-output-diff-del"]').first()).toContainText('318');
      await expect(reviewGroup.locator('[data-testid="session-output-diff-add"]').first()).toContainText('319');
      // 手风琴单开：展开新建的文档后上一组收起（− 行全消失，只剩这组的 +全文）
      await panel.locator('[data-testid="session-output-change-file"]', { hasText: '新闻要点.md' }).click();
      await expect(panel.locator('[data-testid="session-output-diff-del"]')).toHaveCount(0);
      const newsGroup = panel.locator('[data-testid="session-output-change-group"]', { hasText: '新闻要点.md' });
      await expect(newsGroup.locator('[data-testid="session-output-change"]')).toHaveCount(1);
      await expect(newsGroup.locator('[data-testid="session-output-change"]')).toContainText('新建文件');
      await expect(newsGroup.locator('[data-testid="session-output-diff-add"]').first()).toContainText('新闻要点');
      // 覆写既有文档的 Write（先 Read 过）→ update 且旧内容未记录 → 占位说明，不出伪 diff
      const deepGroup = panel.locator('[data-testid="session-output-change-group"]', { hasText: '深度报道.md' });
      await deepGroup.locator('[data-testid="session-output-change-file"]').click();
      await expect(deepGroup.locator('[data-testid="session-output-change"]')).toContainText('编辑');
      await expect(deepGroup.locator('[data-testid="session-output-diff"]')).toHaveCount(0);

      // 回到概览，写入列表恢复（折叠区保持展开）
      await panel.locator('[data-testid="session-output-tab-overview"]').click();
      await expect(panel.locator('[data-testid="session-output-write"]')).toHaveCount(3);

      expect(sawEncoded).toBe(true);
      expect(sawRawSlash).toBe(false);
    } finally {
      await cleanupTempVault(vault);
    }
  });

  test('切换知识库 → 旧 vault 的会话在新 vault 里整体隐藏（切回原库即恢复）', async ({ page }) => {
    // 会话标签按库隔离（2026-11 用户报障：切库后旧库的会话标签仍出现在新库、
    // 点进去查不到内容）。新语义：切库 → 旧会话在新库不可见（不是「重置成空壳」），
    // 切回原库 → 会话与内容原样恢复。
    const vaultA = await createTempVault('e2e-reset-a');
    const vaultB = await createTempVault('e2e-reset-b');
    try {
      await page.addInitScript((id) => { localStorage.setItem('molio.activeVaultId', id); }, vaultA.id);
      // 切回原库时 controller 按 conversationId 从「DB」拉历史 → 给 mock 一条持久化消息，
      // 断言「内容原样回来」。（mockChatRun 自带该路由，别再叠一层 page.route——会被它盖掉。）
      await mockChatRun(page, {
        script: outputRun,
        persistedMessages: [{ id: 'm1', role: 'user', content: '整理产出', timestamp: Date.now() }],
      });
      await gotoHome(page);
      await sendMessage(page, '整理产出');
      await expect(page.locator('[data-testid="work-timeline-summary"]')).toBeVisible({ timeout: 15_000 });
      // 先确认 vault A 上下文里有产出
      await page.locator('[data-testid="home-output-toggle"]').click();
      const panel = page.locator('[data-testid="session-output-panel"]');
      await expect(panel.locator('[data-testid="session-output-write"]')).toHaveCount(1);
      // 去知识库页，URL 驱动就地切 vault（KB 页 URL→store effect 触发 setActiveVaultId）
      await clickNav(page, 'knowledge');
      await expect(page.locator('.kb-vault-bar')).toBeVisible();
      // 等 URL→vaultStore 的切换真正生效（vault bar 换成 B）再回主页。旧实现靠
      // `vault-switch-notice` 出现来做这个同步；提示条已在 L2a 移除，改用 vault bar 名称。
      // 用 toPass 重试：SPA 下 pushState+popstate 驱动就地切库在整跑高负载时偶发不生效
      // （vault bar 仍停在 A），交替 URL 强制 searchParams 变化后重发即可收敛。
      await expect(async () => {
        await page.evaluate((vid) => {
          window.history.pushState({}, '', '/knowledge');
          window.dispatchEvent(new PopStateEvent('popstate'));
          window.history.pushState({}, '', `/knowledge?vault=${vid}`);
          window.dispatchEvent(new PopStateEvent('popstate'));
        }, vaultB.id);
        await expect(page.locator('.kb-vault-bar__name')).toHaveText(vaultB.name, { timeout: 1_500 });
      }).toPass({ timeout: 15_000 });
      // 回主页 → 旧 vault 的会话在新 vault 里**整体不可见**：没有旧消息，
      // 也不该再有「带旧会话的全屏 shell」（那是旧会话的宿主）。
      await gotoChatSpa(page);
      await expect(page.locator('[data-testid="assistant-message"]')).toHaveCount(0);
      await expect(page.locator('.home-page.chat-active')).toHaveCount(0);
      // 关键回归判据：旧 vault 的写入项不得残留
      await expect(page.locator('[data-testid="session-output-write"]')).toHaveCount(0);

      // 切回原库 → 会话回来（标签 + 历史内容从 DB 重新载入）
      await clickNav(page, 'knowledge');
      await expect(page.locator('.kb-vault-bar')).toBeVisible();
      await expect(async () => {
        await page.evaluate((vid) => {
          window.history.pushState({}, '', '/knowledge');
          window.dispatchEvent(new PopStateEvent('popstate'));
          window.history.pushState({}, '', `/knowledge?vault=${vid}`);
          window.dispatchEvent(new PopStateEvent('popstate'));
        }, vaultA.id);
        await expect(page.locator('.kb-vault-bar__name')).toHaveText(vaultA.name, { timeout: 1_500 });
      }).toPass({ timeout: 15_000 });
      await gotoChatSpa(page);
      await expect(page.locator('.home-page.chat-active')).toBeVisible({ timeout: 5_000 });
      // 内容原样回来（历史从 DB 重载）。**不要**断言「没有 assistant-message」——
      // 切回后 controller 会重订阅那条仍在跑的 run（kb-chat-resume 的直播恢复），
      // 回复会重新流一遍，assistant 消息出现与否取决于时序。
      await expect(page.locator('.home-chat-log')).toContainText('整理产出', { timeout: 5_000 });
    } finally {
      await cleanupTempVault(vaultA);
      await cleanupTempVault(vaultB);
    }
  });
});
