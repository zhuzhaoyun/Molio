import { test, expect, type Page } from '@playwright/test';
import type { GraphData } from '@molio/contracts';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { clickNav } from './helpers/navigation';

/**
 * @area graph
 * @priority P1
 *
 * trunk 视图（全局视图语义 LOD，T2）+ 进入式导航（T3：点圆 = 进入单焦点模型——
 * 复合簇进 L1 子簇场景、叶子簇进成员层子图；面包屑/‹返回/Esc 三手势；刷新保态）。
 * fixture：6 目录 × 85 文件 = 510 md（目录内互链 3 条 + 全员链 1 个总目录 hub），
 * LCG 固定种子可复现；LPA 聚出 6 簇（目录还原），总目录为唯一 hub。
 * E2E 不设 MOLIO_GRAPH_TRUNK_MIN_NODES（共享 daemon env 会波及其他 spec）——
 * 靠 510 文件过默认 500 门（默认 RECURSE_CAP=300 → 85 人簇无 children，全叶子）。
 */

const DAEMON_API = `http://localhost:${process.env.MOLIO_E2E_DAEMON_PORT ?? '3100'}/api`;

const DIRS = 6;
const PER_DIR = 85; // 6×85 = 510 > 500（默认 minNodes 门）
const TOTAL = DIRS * PER_DIR;

function makeTrunkVault(dir: string): void {
  // LCG（确定性，与 scripts/make-synth-vault.mjs 同法）
  let seed = 20261118;
  const rnd = () => ((seed = (seed * 1664525 + 1013904223) >>> 0) / 2 ** 32);
  const ri = (excl: number) => Math.floor(rnd() * excl);

  const name = (i: number) => `笔记${String(i).padStart(5, '0')}`; // 文件名全局唯一（wikilink 裸名解析）
  for (let d = 0; d < DIRS; d++) {
    mkdirSync(path.join(dir, `主题${String(d).padStart(2, '0')}`), { recursive: true });
  }
  for (let i = 0; i < TOTAL; i++) {
    const dirIdx = i % DIRS;
    const dirName = `主题${String(dirIdx).padStart(2, '0')}`;
    const lines = [`# ${name(i)}`, ''];
    // 3 条同目录互链（目录内聚 → LPA 还原目录）+ 1 条总目录（hub）
    for (let j = 0; j < 3; j++) {
      const peer = ((Math.floor(i / DIRS) + 1 + j + ri(5)) % PER_DIR) * DIRS + dirIdx;
      if (peer !== i) lines.push(`- 关联 [[${name(peer)}]]`);
    }
    lines.push(`- 索引 [[总目录]]`);
    lines.push('', `正文段落 ${i}：占位。`);
    writeFileSync(path.join(dir, dirName, `${name(i)}.md`), lines.join('\n') + '\n');
  }
  // 死链（未解析 wikilink）：真实库标配，钉住「死链不进布局/不进簇」的回归
  writeFileSync(path.join(dir, `主题00`, `${name(0)}.md`), `# ${name(0)}\n\n- 关联 [[不存在的那种目标]]\n`);
  writeFileSync(path.join(dir, '总目录.md'), '# 总目录\n\n索引页。\n');
}

/**
 * 「真团巨库」（500-clique 核心 + 30 卫星 + hub）：换核（Louvain）后 degenerate 的
 * 正确形状——团是真实单社区，最大簇份额 ~94% > 50% → quality=degenerate。
 */
function makeDegenerateVault(dir: string): void {
  const core = 500;
  const sats = 30;
  const coreName = (i: number) => `团${String(i).padStart(4, '0')}`;
  for (let i = 0; i < core; i++) {
    const lines = [`# ${coreName(i)}`, ''];
    for (let j = 0; j < core; j++) {
      if (j !== i) lines.push(`- 关联 [[${coreName(j)}]]`);
    }
    lines.push('- 索引 [[总目录]]', '', '占位。');
    writeFileSync(path.join(dir, `${coreName(i)}.md`), lines.join('\n') + '\n');
  }
  for (let s = 0; s < sats; s++) {
    const lines = [`# 卫${String(s).padStart(3, '0')}`, '', `- 关联 [[${coreName((s * 17) % core)}]]`, '- 索引 [[总目录]]', '', '占位。'];
    writeFileSync(path.join(dir, `卫${String(s).padStart(3, '0')}.md`), lines.join('\n') + '\n');
  }
  writeFileSync(path.join(dir, '总目录.md'), '# 总目录\n\n索引页。\n');
}

let vaultId: string;
let vaultDir: string;
let smallVaultId: string;
let smallVaultDir: string;
let degenerateVaultId: string;
let degenerateVaultDir: string;
/** env 门控组用例体内自建的 vault/临时目录（afterAll 统一兜底清理，见其注） */
const gatedVaults: Array<[string | undefined, string | undefined]> = [];

async function createVault(name: string, dir: string): Promise<string> {
  const res = await fetch(`${DAEMON_API}/knowledge/vaults`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name, path: dir }),
  });
  if (!res.ok) throw new Error(`create vault ${name} failed: ${res.status}`);
  return (await res.json()).id;
}

test.beforeAll(async () => {
  // 清理上一次跑挂的残留 vault（graph-settings.spec.ts 同款防御）
  const existing = await (await fetch(`${DAEMON_API}/knowledge/vaults`)).json();
  for (const v of existing.vaults ?? existing) {
    if ((v.name ?? '').startsWith('e2e-graph-trunk')) {
      await fetch(`${DAEMON_API}/knowledge/vaults/${v.id}`, { method: 'DELETE' });
    }
  }
  vaultDir = mkdtempSync(path.join(tmpdir(), 'molio-graph-trunk-'));
  makeTrunkVault(vaultDir);
  vaultId = await createVault('e2e-graph-trunk', vaultDir);

  smallVaultDir = mkdtempSync(path.join(tmpdir(), 'molio-graph-trunk-small-'));
  writeFileSync(path.join(smallVaultDir, 'a.md'), '# A\n\n[[b]]\n');
  writeFileSync(path.join(smallVaultDir, 'b.md'), '# B\n');
  smallVaultId = await createVault('e2e-graph-trunk-small', smallVaultDir);

  degenerateVaultDir = mkdtempSync(path.join(tmpdir(), 'molio-graph-trunk-deg-'));
  makeDegenerateVault(degenerateVaultDir);
  degenerateVaultId = await createVault('e2e-graph-trunk-degenerate', degenerateVaultDir);
});

test.afterAll(async () => {
  for (const [id, dir] of [
    [vaultId, vaultDir],
    [smallVaultId, smallVaultDir],
    [degenerateVaultId, degenerateVaultDir],
  ] as Array<[string | undefined, string | undefined]>) {
    if (id) await fetch(`${DAEMON_API}/knowledge/vaults/${id}`, { method: 'DELETE' });
    // 单跑配色用例很快，建库时后台安装的技能可能仍在写入临时目录。
    if (dir) rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
  }
  // env 门控组（复合簇三用例）在用例体内建库：断言中途失败会跳过行内清理，
  // 统一在这里兜底删库+删临时目录，避免泄漏进共享 daemon 的 vault 列表
  for (const [id, dir] of gatedVaults) {
    if (id) await fetch(`${DAEMON_API}/knowledge/vaults/${id}`, { method: 'DELETE' });
    if (dir) rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
  }
  gatedVaults.length = 0;
});

test.beforeEach(async ({ page }) => {
  await page.addInitScript((id) => localStorage.setItem('molio.activeVaultId', id), vaultId);
});

async function gotoGraph(page: Page, id: string = vaultId): Promise<void> {
  await page.addInitScript((vid) => localStorage.setItem('molio.activeVaultId', vid), id);
  await page.goto(`/knowledge?vault=${id}`);
  await clickNav(page, 'graph');
  await expect(page.locator('.graph-page')).toBeVisible({ timeout: 5000 });
  await expect(page.locator('[data-testid="graph-canvas"] canvas')).toBeVisible({ timeout: 15000 });
}

/** 引擎快照等来 trunk 节点（首个 cN 簇 blob 在场）。指示器可见 ≠ 快照已就位——React 提交
 *  指示器与 setTrunkData 落引擎之间有窗，慢机 nightly 一夜 4 条同签名速败实抓。 */
async function waitForTrunkNodes(page: Page): Promise<void> {
  await page.waitForFunction(
    () => !!window.__graphEngine?.getSnapshot()?.nodes.some((n) => /^c\d+$/.test(n.key)),
    null,
    { timeout: 8000, polling: 150 },
  );
}

/** 引擎快照 key 列表（形态断言：cN 形 = trunk 总览；cN.M 形 = L1 子簇；笔记0xxxx 形 = 成员层） */
function snapshotKeys(page: Page): Promise<string[]> {
  return page.evaluate(() => (window.__graphEngine?.getSnapshot()?.nodes ?? []).map((n) => n.key));
}

/** 面包屑 chip 数（进入式导航层级断言用；不可见时为 0） */
function crumbsCount(page: Page): Promise<number> {
  return page.locator('[data-testid="graph-crumbs"] .graph-crumb').count();
}

/** 从引擎快照找一个簇 blob（key 形如 cN）→ 屏幕坐标 + sim 坐标 */
async function findBlobScreen(page: Page): Promise<{ sx: number; sy: number; key: string; bx: number; by: number } | null> {
  await waitForTrunkNodes(page);
  return page.evaluate(() => {
    const eng = window.__graphEngine;
    const snap = eng?.getSnapshot();
    if (!snap) return null;
    const blob = snap.nodes.find((n) => /^c\d+$/.test(n.key));
    if (!blob) return null;
    const rect = eng!.canvas.getBoundingClientRect();
    const t = eng!.getViewport();
    return {
      sx: rect.left + (blob.x + rect.width / 2) * t.k + t.tx,
      sy: rect.top + (blob.y + rect.height / 2) * t.k + t.ty,
      key: blob.key,
      bx: blob.x,
      by: blob.y,
    };
  });
}

/** 从引擎快照找**叶子**簇 blob（getTrunkClustersInfo 里 hasChildren:false）→ 屏幕坐标。
 *  子域 hitArea 层已随就地展开机器删除——点圆心即点 blob 本体。 */
async function findLeafBlobScreen(page: Page): Promise<{ sx: number; sy: number; key: string } | null> {
  await waitForTrunkNodes(page);
  return page.evaluate(() => {
    const eng = window.__graphEngine;
    const snap = eng?.getSnapshot();
    if (!snap || !eng) return null;
    const composite = new Set(eng.getTrunkClustersInfo().filter((c) => c.hasChildren).map((c) => c.id));
    const blob = snap.nodes.find((n) => /^c\d+$/.test(n.key) && !composite.has(n.key));
    if (!blob) return null;
    const rect = eng.canvas.getBoundingClientRect();
    const t = eng.getViewport();
    return {
      sx: rect.left + (blob.x + rect.width / 2) * t.k + t.tx,
      sy: rect.top + (blob.y + rect.height / 2) * t.k + t.ty,
      key: blob.key,
    };
  });
}

/** 从引擎快照找指定簇 blob → 屏幕坐标（复合簇进入用；点圆心） */
async function findBlobScreenByKey(page: Page, key: string): Promise<{ sx: number; sy: number } | null> {
  return page.evaluate((k) => {
    const eng = window.__graphEngine;
    const snap = eng?.getSnapshot();
    const blob = snap?.nodes.find((n) => n.key === k);
    if (!blob || !eng) return null;
    const rect = eng.canvas.getBoundingClientRect();
    const t = eng.getViewport();
    return {
      sx: rect.left + (blob.x + rect.width / 2) * t.k + t.tx,
      sy: rect.top + (blob.y + rect.height / 2) * t.k + t.ty,
    };
  }, key);
}

test('大库全局视图默认进枝干：indicator + 开关激活 + trunk 对象 ≤45', async ({ page }) => {
  await gotoGraph(page);
  await expect(page.locator('[data-testid="graph-trunk-indicator"]')).toBeVisible({ timeout: 20000 });
  const toggle = page.locator('[data-testid="graph-view-mode-toggle"]');
  await expect(toggle).toBeVisible();
  await expect(toggle).toHaveClass(/is-active/);
  // 引擎快照：trunk 对象数（簇+hub）远小于全量 510+。
  // 必须 poll：indicator 可见只证 graphData 已到 React，__graphEngine 挂载与
  // setTrunkData 推送在异步引擎创建链后（慢 CI 上采样会落在「指示器已亮、引擎没数据」的窗口）
  await expect
    .poll(() => page.evaluate(() => window.__graphEngine?.getSnapshot()?.nodes.length ?? -1))
    .toBeGreaterThan(0);
  const count = await page.evaluate(() => window.__graphEngine?.getSnapshot()?.nodes.length ?? -1);
  expect(count).toBeLessThanOrEqual(45);
});

function graphColors(page: Page, keys?: string[]) {
  return page.evaluate(keys => {
    type Node = { id: string; trunkCluster?: object };
    const engine = (window as unknown as {
      __graphEngine?: { nodes: Node[]; colorOfNode(n: Node): string };
    }).__graphEngine;
    const included = keys && new Set(keys);
    const select = (cluster: boolean) => [...new Set(
      engine?.nodes
        .filter(n => !!n.trunkCluster === cluster && (!included || included.has(n.id)))
        .map(n => engine.colorOfNode(n)),
    )];
    return [select(true), select(false)];
  }, keys);
}

async function preferCommunityColors(page: Page) {
  await page.addInitScript(() => localStorage.setItem('molio.graph.settings', JSON.stringify({
    version: 7, colorBy: 'community', clusterColorBy: 'cluster', theme: 'light',
  })));
}

test('枝干图默认统一簇色，按簇着色只改变簇，切换全量图保留两种偏好', async ({ page }) => {
  await gotoGraph(page);
  await waitForTrunkNodes(page);
  const colors = () => graphColors(page);
  await page.locator('.graph-settings-btn').click();
  const panel = page.locator('.graph-settings-panel');
  await panel.getByTestId('graph-tab-appearance').click();
  await expect(panel.getByTestId('graph-color-by-select')).toHaveCount(0);
  const clusterColor = panel.getByTestId('graph-cluster-color-select');
  await expect(clusterColor).toHaveValue('uniform');
  await panel.getByTestId('graph-theme-select').selectOption('light');
  await expect.poll(colors).toEqual([['#DFE6EA'], ['#8899AA']]);
  await clusterColor.selectOption('cluster');
  await expect.poll(async () => (await colors())[0].length).toBeGreaterThan(1);
  const [light, hubs] = await colors();
  expect(hubs).toEqual(['#8899AA']);
  await panel.getByTestId('graph-theme-select').selectOption('dark');
  await expect.poll(async () => (await colors())[0]).not.toEqual(light);
  const [dark, darkHubs] = await colors();
  expect(dark.length).toBeGreaterThan(1);
  expect(darkHubs).toEqual(hubs);
  await panel.getByTestId('graph-tab-legend').click();
  await expect(panel.getByTestId('graph-cluster-color-hint')).toBeVisible();
  await expect(panel.getByTestId('graph-community-hint')).toHaveCount(0);
  await panel.getByTestId('graph-tab-appearance').click();
  await clusterColor.selectOption('uniform');
  await expect.poll(colors).toEqual([['#334252'], ['#8899AA']]);
  await panel.getByTestId('graph-tab-legend').click();
  await expect(panel.getByTestId('graph-cluster-legend')).toBeVisible();
  await expect(panel.locator('.graph-legend__item').filter({ hasText: '文档 / 源文件' })).toBeVisible();

  // 保留全量图的显式偏好，但不能把社区色带到枝干图里的普通笔记上。
  const toggle = page.getByTestId('graph-view-mode-toggle');
  await toggle.click();
  await expect.poll(async () => (await snapshotKeys(page)).length).toBeGreaterThan(100);
  await page.locator('.graph-settings-btn').click();
  await panel.getByTestId('graph-tab-legend').click();
  await expect(panel.getByTestId('graph-cluster-legend')).toHaveCount(0);
  await expect(panel.locator('.graph-legend__item').filter({ hasText: '死链接' })).toBeVisible();
  await panel.getByTestId('graph-tab-appearance').click();
  await expect(clusterColor).toHaveCount(0);
  await panel.getByTestId('graph-color-by-select').selectOption('community');
  await expect.poll(async () => (await colors())[1].length).toBeGreaterThan(3);
  await toggle.click();
  await expect.poll(colors).toEqual([['#334252'], ['#8899AA']]);
  await page.locator('.graph-settings-btn').click();
  await panel.getByTestId('graph-tab-appearance').click();
  await clusterColor.selectOption('cluster');
  await expect.poll(colors).toEqual([dark, hubs]);
  await expect.poll(() => page.evaluate(() => JSON.parse(localStorage.getItem('molio.graph.settings') || '{}').clusterColorBy)).toBe('cluster');
  await page.reload();
  await clickNav(page, 'graph');
  await waitForTrunkNodes(page);
  await expect.poll(colors).toEqual([dark, hubs]);
  await toggle.click();
  await expect.poll(async () => (await colors())[1].length).toBeGreaterThan(3);
  await page.locator('.graph-settings-btn').click();
  await panel.getByTestId('graph-tab-appearance').click();
  await expect(panel.getByTestId('graph-color-by-select')).toHaveValue('community');
  await panel.getByTestId('graph-settings-reset').click();
  await expect(clusterColor).toHaveValue('uniform');
  await expect.poll(async () => (await colors())[0].length).toBe(1);
});

test('叶子簇固定按笔记类型着色，退出后仍使用全量图的社区偏好', async ({ page }) => {
  await preferCommunityColors(page);
  // 保留真实的分簇和连线，给每个叶子簇补上两类笔记，避免“一律灰色”也能通过。
  await page.route('**/api/graph/' + vaultId, async route => {
    const data: GraphData = await (await route.fetch()).json();
    const nodes = new Map(data.nodes.map(n => [n.key, n]));
    for (const c of data.communities!.clusters) {
      nodes.get(c.memberIds[0])!.nodeType = 'concept';
      nodes.get(c.memberIds[1])!.nodeType = 'comparison';
    }
    await route.fulfill({ json: data });
  });
  await gotoGraph(page);
  const leaf = await findLeafBlobScreen(page);
  expect(leaf).toBeTruthy();
  await page.mouse.click(leaf!.sx, leaf!.sy);
  await expect.poll(async () => (await snapshotKeys(page)).some(k => k.endsWith('.md') && k !== '总目录.md')).toBe(true);
  await expect.poll(async () => (await graphColors(page))[1].sort()).toEqual(['#8899AA', '#8B5CF6', '#D97706']);
  const members = await snapshotKeys(page);
  await page.locator('.graph-settings-btn').click();
  await page.getByTestId('graph-tab-appearance').click();
  await expect(page.getByTestId('graph-member-color-hint')).toBeVisible();
  await expect(page.getByTestId('graph-color-by-select')).toHaveCount(0);
  await expect(page.getByTestId('graph-cluster-color-select')).toHaveCount(0);
  await page.getByTestId('graph-tab-legend').click();
  await expect(page.locator('.graph-legend__item')).toHaveText(['文档 / 源文件', '概念 / 实体', '对比 / 问答']);
  await expect(page.getByTestId('graph-community-hint')).toHaveCount(0);
  await page.getByTestId('graph-view-mode-toggle').click();
  await expect.poll(async () => (await graphColors(page))[1].length).toBeGreaterThan(3);
  // 在全量图中，同一个叶子簇的这些笔记应重新共享同一种社区色。
  expect((await graphColors(page, members))[1]).toHaveLength(1);
  await page.locator('.graph-settings-btn').click();
  await page.getByTestId('graph-tab-appearance').click();
  await expect(page.getByTestId('graph-color-by-select')).toHaveValue('community');
});

test('簇名要给外环留出间距，调整大小后整个外环仍可点击', async ({ page }) => {
  await gotoGraph(page);
  await waitForTrunkNodes(page);
  // 直接比较两份 Pixi 屏幕包围盒，连同相机缩放和环的实际线宽一起验。
  const geometry = () => page.evaluate(() => {
    type Shape = { getBounds(): { minY: number; maxY: number } };
    type Group = Shape & { getLocalBounds(): { minY: number }; hitArea: { contains(x: number, y: number): boolean } };
    type Entry = { forceShow: boolean; gfx: Group; label?: Shape & { visible: boolean } };
    const { previousLabels } = window.__graphEngine as unknown as { previousLabels: Entry[] };
    const clusters = previousLabels.filter(n => n.forceShow && n.label?.visible);
    const radii = clusters.map(n => -n.gfx.getLocalBounds().minY);
    return {
      radius: Math.max(0, ...radii),
      clear: clusters.length > 0 && clusters.every(n => n.gfx.getBounds().minY - n.label!.getBounds().maxY > 2),
      clickable: clusters.every((n, i) => n.gfx.hitArea.contains(0, radii[i] - 0.1)),
    };
  });
  await expect.poll(geometry).toMatchObject({ clear: true, clickable: true });
  const before = await geometry();
  await page.locator('.graph-settings-btn').click();
  await page.getByTestId('graph-tab-appearance').click();
  await page.getByTestId('graph-node-scale').fill('3');
  await expect.poll(async () => (await geometry()).radius).toBeGreaterThan(before.radius);
  await expect.poll(geometry).toMatchObject({ clear: true, clickable: true });
});

test('搜索联动（trunk 态）：簇名匹配高亮留 trunk；成员命中进入成员层 + 定位', async ({ page }) => {
  await preferCommunityColors(page);
  await gotoGraph(page);
  await expect(page.locator('[data-testid="graph-trunk-indicator"]')).toBeVisible({ timeout: 20000 });

  // ① 搜簇名（fixture 目录名 = 簇 label）：选项带 data-kind="cluster"，选中后仍 trunk + 高亮该簇。
  // 选择统一走键盘 Enter（组件 onKeyDown 路径）——慢 CI 上鼠标点击要与下拉重渲染
  // 赛跑 actionability，键盘无此依赖。
  await page.click('[data-testid="graph-search-open"]');
  await page.fill('[data-testid="graph-search-input"]', '主题');
  const clusterOpt = page.locator('[data-testid="graph-search-option"][data-kind="cluster"]').first();
  await expect(clusterOpt).toBeVisible({ timeout: 5000 });
  const clusterId = await clusterOpt.getAttribute('data-key');
  await page.press('[data-testid="graph-search-input"]', 'Enter');
  await expect
    .poll(() => page.evaluate(() => window.__graphEngine?.getTrunkMode()))
    .toBe(true);
  await expect
    .poll(() => page.evaluate(() => window.__graphEngine?.getSelectedKey()))
    .toBe(clusterId);

  // ② 搜簇成员文件名（进入式导航）：命中成员 → 进入该簇的成员层（搜索路径直换 + 定位）
  // ——快照出现成员真节点、面包屑两级、该成员被选中；仍处 trunk 导航语境（开关不翻转）。
  await page.fill('[data-testid="graph-search-input"]', '笔记00042');
  const nodeOpt = page.locator('[data-testid="graph-search-option"]').first();
  await expect(nodeOpt).toBeVisible({ timeout: 5000 });
  const nodeKey = await nodeOpt.getAttribute('data-key');
  await page.press('[data-testid="graph-search-input"]', 'Enter');
  await expect
    .poll(() => page.evaluate(() => window.__graphEngine?.getSelectedKey()))
    .toBe(nodeKey);
  // 成员层：引擎退全量态、快照是成员 key 形（笔记0xxxx）
  await expect
    .poll(() => page.evaluate(() => window.__graphEngine?.getTrunkMode()))
    .toBe(false);
  await expect
    .poll(async () => ((await snapshotKeys(page)) ?? []).some((k) => /笔记\d{5}\.md$/.test(k)))
    .toBe(true);
  const crumbs = page.locator('[data-testid="graph-crumbs"]');
  await expect(crumbs).toBeVisible({ timeout: 5000 });
  expect(await crumbsCount(page)).toBe(2);
  await expect(page.locator('[data-testid="graph-view-mode-toggle"]')).toHaveClass(/is-active/);
  await expect.poll(() => graphColors(page)).toEqual([[], ['#8899AA']]);
});

test('枝干图可搜索长簇名的末尾，纯标签变更后自动更新候选', async ({ page }) => {
  const dir = mkdtempSync(path.join(tmpdir(), 'molio-trunk-tags-'));
  let id: string | undefined;
  try {
    const wiki = path.join(dir, 'wiki');
    mkdirSync(wiki);
    // 20 个独立的 25 节点团，只有每团首篇带主题标签，改一篇即可重命名。
    const initial = '电化学超长测试前缀一二三四五六七八九终点';
    const setTag = (group: number, tag: string) =>
      writeFileSync(path.join(wiki, `n${group}-0.md`), `---\r\ntags: [化学, ${tag}]\r\n---\r\n`);
    for (let group = 0; group < 20; group++) {
      setTag(group, group === 0 ? initial : `主题${group}`);
      for (let i = 1; i < 25; i++) {
        const links = Array.from({ length: i }, (_, j) => `[[n${group}-${j}]]`);
        writeFileSync(path.join(wiki, `n${group}-${i}.md`), links.join(' '));
      }
    }
    id = await createVault('e2e-graph-trunk-tags', dir);
    await gotoGraph(page, id);
    await waitForTrunkNodes(page);
    await page.getByTestId('graph-search-open').click();
    const input = page.getByTestId('graph-search-input');
    const cluster = page.locator('[data-testid="graph-search-option"][data-kind="cluster"]');
    await input.fill('终点');
    await expect(cluster).toHaveCount(1);
    await expect(cluster).toContainText(initial);
    const key = await cluster.getAttribute('data-key');
    setTag(0, '氧化还原');
    await expect(cluster).toHaveCount(0, { timeout: 15_000 });
    await input.fill('氧化还原');
    await expect(cluster).toContainText('氧化还原');
    await expect(cluster).toHaveAttribute('data-key', key!);
  } finally {
    if (id) await fetch(`${DAEMON_API}/knowledge/vaults/${id}`, { method: 'DELETE' });
    rmSync(dir, { recursive: true, force: true });
  }
});

test('切换持久化：trunk→full 后 reload 仍是全量；再点回枝干', async ({ page }) => {
  await gotoGraph(page);
  await expect(page.locator('[data-testid="graph-trunk-indicator"]')).toBeVisible({ timeout: 20000 });

  await page.click('[data-testid="graph-view-mode-toggle"]');
  await expect(page.locator('[data-testid="graph-trunk-indicator"]')).toBeHidden({ timeout: 10000 });
  // 指示器隐藏 ≠ 引擎已换全量数据（同一落引擎窗口）——poll 等全量节点在场
  await expect
    .poll(() => page.evaluate(() => window.__graphEngine?.getSnapshot()?.nodes.length ?? -1), { timeout: 8000 })
    .toBeGreaterThan(100); // 全量 511+ 节点（对照 trunk ≤45）

  // 落盘有 300ms 防抖；reload 后仍应保持全量（显式选择必须尊重——用户偏好规则）
  await page.waitForTimeout(600);
  await page.reload();
  await clickNav(page, 'graph');
  await expect(page.locator('[data-testid="graph-canvas"] canvas')).toBeVisible({ timeout: 15000 });
  await expect(page.locator('[data-testid="graph-trunk-indicator"]')).toBeHidden({ timeout: 10000 });
  const stored = await page.evaluate(() => JSON.parse(localStorage.getItem('molio.graph.settings') ?? '{}'));
  expect(stored.globalView).toBe('full');
  expect(stored.version).toBe(7);

  // 点回枝干（还原默认，不污染后续用例——settings 是 localStorage 全局的）
  await page.click('[data-testid="graph-view-mode-toggle"]');
  await expect(page.locator('[data-testid="graph-trunk-indicator"]')).toBeVisible({ timeout: 10000 });
  await page.waitForTimeout(600);
});

test('小库（无 communities）：开关不渲染，与现状一致', async ({ page }) => {
  await gotoGraph(page, smallVaultId);
  await expect(page.locator('[data-testid="graph-canvas"] canvas')).toBeVisible({ timeout: 15000 });
  await page.waitForTimeout(800);
  await expect(page.locator('[data-testid="graph-view-mode-toggle"]')).toHaveCount(0);
  await expect(page.locator('[data-testid="graph-trunk-indicator"]')).toHaveCount(0);
  // 全量行为照旧：两个节点都在引擎里（poll 引擎就绪，同首用例的竞态注）
  await expect
    .poll(() => page.evaluate(() => window.__graphEngine?.getSnapshot()?.nodes.length ?? -1))
    .toBe(2);
});

test('筛选偏离默认：开关置灰，图走全量（不静默留在 trunk）', async ({ page }) => {
  await gotoGraph(page);
  await expect(page.locator('[data-testid="graph-trunk-indicator"]')).toBeVisible({ timeout: 20000 });
  await page.click('.graph-settings-btn');
  const panel = page.locator('.graph-settings-panel');
  await expect(panel).toBeVisible({ timeout: 5000 });
  // 关掉「孤立节点」→ 三开关偏离默认 → trunk 让位（fail-open 到全量），开关 disabled
  const orphans = panel.locator('.graph-settings__checkbox').filter({ hasText: '孤立节点' }).locator('input');
  await orphans.uncheck();
  await expect(page.locator('[data-testid="graph-trunk-indicator"]')).toBeHidden({ timeout: 10000 });
  await expect(page.locator('[data-testid="graph-view-mode-toggle"]')).toBeDisabled();
  // 同上：fail-open 切全量也是异步落引擎——poll 等全量节点在场
  await expect
    .poll(() => page.evaluate(() => window.__graphEngine?.getSnapshot()?.nodes.length ?? -1), { timeout: 8000 })
    .toBeGreaterThan(100); // 渲染的是全量
  // 还原（不污染后续用例）
  await orphans.check();
  await expect(page.locator('[data-testid="graph-trunk-indicator"]')).toBeVisible({ timeout: 10000 });
});

test('degenerate 库：横幅提示但仍渲染 trunk（不白屏不自动退全量）', async ({ page }) => {
  await gotoGraph(page, degenerateVaultId);
  await expect(page.locator('[data-testid="graph-trunk-indicator"]')).toBeVisible({ timeout: 30000 });
  await expect(page.locator('[data-testid="graph-trunk-banner"]')).toBeVisible();
  // 图仍在渲染：trunk 模式活着（poll 引擎就绪，同首用例的竞态注）
  await expect
    .poll(() => page.evaluate(() => window.__graphEngine?.getTrunkMode() ?? false))
    .toBe(true);
});

test('单击铁律：trunk 态点 hub 节点 = 打开文件', async ({ page }) => {
  await gotoGraph(page);
  await expect(page.locator('[data-testid="graph-trunk-indicator"]')).toBeVisible({ timeout: 20000 });
  await waitForTrunkNodes(page);
  // 从 snapshot 找 hub（key 以 .md 结尾且非簇 id cN）→ 换算屏幕坐标点击
  const hubScreen = await page.evaluate(() => {
    const eng = window.__graphEngine;
    const snap = eng?.getSnapshot();
    if (!snap) return null;
    const hub = snap.nodes.find((n) => n.key === '总目录.md') ?? snap.nodes.find((n) => n.key.endsWith('.md'));
    if (!hub) return null;
    const rect = eng!.canvas.getBoundingClientRect();
    const t = eng!.getViewport();
    return {
      sx: rect.left + (hub.x + rect.width / 2) * t.k + t.tx,
      sy: rect.top + (hub.y + rect.height / 2) * t.k + t.ty,
      key: hub.key,
    };
  });
  expect(hubScreen).toBeTruthy();
  await page.mouse.click(hubScreen!.sx, hubScreen!.sy);
  // 打开文件：KB 主内容显示 总目录.md 的内容（正文「索引页。」）
  await expect(page.getByText('索引页。')).toBeVisible({ timeout: 10000 });
});

test('全量图标签 LOD：同屏可见标签 ≤60（统一规则防汤，H2）', async ({ page }) => {
  await gotoGraph(page);
  await expect(page.locator('[data-testid="graph-trunk-indicator"]')).toBeVisible({ timeout: 20000 });
  // 切到全量（511+ 节点）——远焦全局视角下可见标签必须被 cap 住
  await page.click('[data-testid="graph-view-mode-toggle"]');
  await expect(page.locator('[data-testid="graph-trunk-indicator"]')).toBeHidden({ timeout: 10000 });
  await expect
    .poll(() => page.evaluate(() => window.__graphEngine?.getSnapshot()?.nodes.length ?? -1))
    .toBeGreaterThan(100);
  await expect
    .poll(() => page.evaluate(() => window.__graphEngine?.getVisibleLabelCount() ?? -1))
    .toBeLessThanOrEqual(60);
  // 还原（不污染后续用例——settings 是 localStorage 全局的；落盘 300ms 防抖）
  await page.click('[data-testid="graph-view-mode-toggle"]');
  await expect(page.locator('[data-testid="graph-trunk-indicator"]')).toBeVisible({ timeout: 10000 });
  await page.waitForTimeout(600);
});

test('双击簇团 no-op：快照 keys 不变 + 面包屑不出现（T2 deferred minor，H2 兑现）', async ({ page }) => {
  await gotoGraph(page);
  await expect(page.locator('[data-testid="graph-trunk-indicator"]')).toBeVisible({ timeout: 20000 });
  const blob = await findBlobScreen(page);
  expect(blob).toBeTruthy();
  const before = await snapshotKeys(page);
  await page.mouse.dblclick(blob!.sx, blob!.sy);
  await page.waitForTimeout(600); // 250ms defer 窗 + 余量
  expect(await snapshotKeys(page)).toEqual(before);
  expect(await page.evaluate(() => window.__graphEngine?.getTrunkMode())).toBe(true);
  await expect(page.locator('[data-testid="graph-crumbs"]')).toHaveCount(0);
  // round 4：双击的第一击已上即时选中环——no-op 语义应一并撤掉（不留残环）
  expect(await page.evaluate(() => window.__graphEngine?.getSelectedKey() ?? null)).toBeNull();
});

test('簇点击即时选中：单击瞬间上选中环，零死等（round 4 丝滑度钉）', async ({ page }) => {
  await gotoGraph(page);
  await expect(page.locator('[data-testid="graph-trunk-indicator"]')).toBeVisible({ timeout: 20000 });
  const blob = await findBlobScreen(page);
  expect(blob).toBeTruthy();
  await page.mouse.click(blob!.sx, blob!.sy);
  // 第一个采样点即断言：drag end 同步 selectNode（先于 250ms 进入 defer 派发）——
  // 「点击→有反应」零延迟，取消窗从死等变蓄势
  expect(await page.evaluate(() => window.__graphEngine?.getSelectedKey() ?? null)).toBe(blob!.key);
});

test('选择残留回归（终审 Important-2）：trunk 选中簇后切全量，簇 id 选择清除不压暗', async ({ page }) => {
  await gotoGraph(page);
  await expect(page.locator('[data-testid="graph-trunk-indicator"]')).toBeVisible({ timeout: 20000 });
  // 搜索选中一个簇（selectedId = c1..cN）——键盘 Enter 选择（慢 CI 鼠标 actionability 竞态，见搜索联动用例注）
  await page.click('[data-testid="graph-search-open"]');
  await page.fill('[data-testid="graph-search-input"]', '主题');
  const clusterOpt = page.locator('[data-testid="graph-search-option"][data-kind="cluster"]').first();
  await expect(clusterOpt).toBeVisible();
  await page.press('[data-testid="graph-search-input"]', 'Enter');
  await expect
    .poll(() => page.evaluate(() => window.__graphEngine?.getSelectedKey() ?? null))
    .toBeTruthy();
  // 点开关切全量：新节点集里没有簇 id → 选择必须被清除（否则全量图整体压暗）
  await page.click('[data-testid="graph-view-mode-toggle"]');
  await expect
    .poll(() => page.evaluate(() => window.__graphEngine?.getTrunkMode()))
    .toBe(false);
  expect(await page.evaluate(() => window.__graphEngine?.getSelectedKey())).toBeNull();
});

// ─── 进入式导航（T3）：点圆 = 进入单焦点模型 ───

test('枝干视图滚轮逐级进退，小幅滚动只调整镜头', async ({ page }) => {
  await gotoGraph(page);
  const leaf = await findLeafBlobScreen(page);
  expect(leaf).toBeTruthy();
  await page.mouse.move(leaf!.sx, leaf!.sy);
  await page.mouse.wheel(0, -120);
  await page.waitForTimeout(300);
  expect(await crumbsCount(page)).toBe(0);
  await page.mouse.wheel(0, -520);
  await expect.poll(() => crumbsCount(page)).toBe(2);
  await expect.poll(() => page.evaluate(() => window.__graphEngine?.getTrunkMode())).toBe(false);
  await page.waitForFunction(() => window.__graphEngine?.getLayoutState().transitioning === false);
  // 从全景缩小三格（d3 比例约 0.607），停下仍应能查看全图。
  const fit = await page.evaluate(() => window.__graphEngine!.getViewport().k);
  for (let i = 0; i < 3; i++) await page.mouse.wheel(0, 120);
  await expect.poll(() => page.evaluate(() => window.__graphEngine!.getViewport().k)).toBeLessThan(fit * 0.65);
  await page.waitForTimeout(350);
  expect(await crumbsCount(page)).toBe(2);
  // 已经缩得比较小的时候，单独再滚一格仍然只是缩放。
  await page.mouse.wheel(0, 120);
  await page.waitForTimeout(350);
  expect(await crumbsCount(page)).toBe(2);
  // 已在全景外，另一次明确的缩小手势才返回。
  await page.mouse.wheel(0, 620);
  await expect.poll(() => crumbsCount(page)).toBe(0);
  await waitForTrunkNodes(page);
});

for (const cached of [false, true]) {
  test(`成员层进入后完整容纳所有节点（${cached ? '恢复布局' : '首次布局'}）`, async ({ page }) => {
    await gotoGraph(page);
    const leaf = await findLeafBlobScreen(page);
    expect(leaf).toBeTruthy();
    await page.route('**/layout/*', async route => {
      if (!cached || route.request().method() !== 'GET') return route.fulfill({ status: 204 });
      const count = await page.evaluate(() => {
        const e = window.__graphEngine;
        return e && !e.getTrunkMode() ? e.getSnapshot()?.nodes.length : 0;
      });
      if (!count) return route.continue();
      // 模拟拖动保存过的布局，整体偏移，不能沿用默认布局取景。
      const coords = new Float32Array(count * 2);
      for (let i = 0; i < count; i++) {
        coords[i * 2] = 3000 + (i % 10) * 100;
        coords[i * 2 + 1] = Math.floor(i / 10) * 100;
      }
      await route.fulfill({ body: Buffer.from(coords.buffer), contentType: 'application/octet-stream' });
    });
    await page.mouse.click(leaf!.sx, leaf!.sy);
    await page.waitForFunction((cached) => {
      const e = window.__graphEngine;
      return e && !e.getTrunkMode() && !e.getLayoutState().transitioning &&
        e.getSimState().alpha <= 0.001 && (!cached || e.getSnapshot()?.nodes[0]?.x === 3000);
    }, cached, { timeout: 15000 });
    const outside = await page.evaluate(() => {
      const { nodes, view } = window.__graphEngine!.getSnapshot()!;
      return nodes.filter(n => n.x < view.x || n.x > view.x + view.w || n.y < view.y || n.y > view.y + view.h).length;
    });
    expect(outside).toBe(0);
  });
}

test('点叶子簇进入成员层：真节点在场 + 面包屑 + Esc 返回 root', async ({ page }) => {
  await gotoGraph(page);
  await expect(page.locator('[data-testid="graph-trunk-indicator"]')).toBeVisible({ timeout: 20000 });
  const leaf = await findLeafBlobScreen(page);
  expect(leaf).toBeTruthy();
  await page.mouse.click(leaf!.sx, leaf!.sy);
  // 进入成员层：快照出现成员 key（笔记0xxxx 形）+ 面包屑可见且 chip 数 2（root › 该簇）
  await expect
    .poll(async () => ((await snapshotKeys(page)) ?? []).some((k) => /笔记\d{5}\.md$/.test(k)), { timeout: 8000 })
    .toBe(true);
  const crumbs = page.locator('[data-testid="graph-crumbs"]');
  await expect(crumbs).toBeVisible({ timeout: 5000 });
  expect(await crumbsCount(page)).toBe(2);
  await expect
    .poll(() => page.evaluate(() => window.__graphEngine?.getTrunkMode()))
    .toBe(false);
  // Esc 退一层：快照回 cN 形 + crumbs 隐藏
  await page.keyboard.press('Escape');
  await expect
    .poll(async () => {
      const keys = (await snapshotKeys(page)) ?? [];
      return keys.some((k) => /^c\d+$/.test(k)) && !keys.some((k) => /笔记\d{5}\.md$/.test(k));
    }, { timeout: 8000 })
    .toBe(true);
  await expect(page.locator('[data-testid="graph-crumbs"]')).toHaveCount(0);
});

test('面包屑跳回任意级 + ‹返回按钮', async ({ page }) => {
  await gotoGraph(page);
  await expect(page.locator('[data-testid="graph-trunk-indicator"]')).toBeVisible({ timeout: 20000 });
  const leaf = await findLeafBlobScreen(page);
  expect(leaf).toBeTruthy();

  // 进入成员层 → 点面包屑首 chip（root）→ 回 root
  await page.mouse.click(leaf!.sx, leaf!.sy);
  await expect(page.locator('[data-testid="graph-crumbs"]')).toBeVisible({ timeout: 8000 });
  await page.click('[data-testid="graph-crumb"][data-depth="0"]');
  await expect
    .poll(async () => {
      const keys = (await snapshotKeys(page)) ?? [];
      return keys.some((k) => /^c\d+$/.test(k)) && !keys.some((k) => /笔记\d{5}\.md$/.test(k));
    }, { timeout: 8000 })
    .toBe(true);
  await expect(page.locator('[data-testid="graph-crumbs"]')).toHaveCount(0);

  // 再进一层 → 点 ‹返回按钮 → 回上一层（root）
  // 退出先换景再缩回全景，等镜头到位才计算下次点击的屏幕坐标。
  await page.waitForFunction(() => window.__graphEngine?.getLayoutState().transitioning === false);
  const leaf2 = await findLeafBlobScreen(page);
  expect(leaf2).toBeTruthy();
  await page.mouse.click(leaf2!.sx, leaf2!.sy);
  await expect(page.locator('[data-testid="graph-crumbs"]')).toBeVisible({ timeout: 8000 });
  expect(await crumbsCount(page)).toBe(2);
  await page.click('[data-testid="graph-layer-back"]');
  await expect
    .poll(async () => {
      const keys = (await snapshotKeys(page)) ?? [];
      return keys.some((k) => /^c\d+$/.test(k)) && !keys.some((k) => /笔记\d{5}\.md$/.test(k));
    }, { timeout: 8000 })
    .toBe(true);
  await expect(page.locator('[data-testid="graph-crumbs"]')).toHaveCount(0);
});

test('刷新保态：深层进入后触发文件变更 → 仍在当前层', async ({ page }) => {
  await preferCommunityColors(page);
  await gotoGraph(page);
  await expect(page.locator('[data-testid="graph-trunk-indicator"]')).toBeVisible({ timeout: 20000 });
  const leaf = await findLeafBlobScreen(page);
  expect(leaf).toBeTruthy();
  await page.mouse.click(leaf!.sx, leaf!.sy);
  await expect
    .poll(async () => ((await snapshotKeys(page)) ?? []).some((k) => /笔记\d{5}\.md$/.test(k)), { timeout: 8000 })
    .toBe(true);
  const before = await snapshotKeys(page);
  // 从成员层快照拿一个成员 key——新文件链该成员，Louvain 会把它并进同一簇（成员
  // 集只增不减 → revalidateNavStack 重合度 1.0，栈不截断）
  const member = before.find((k) => /笔记\d{5}\.md$/.test(k))!;
  const bare = member.split('/').pop()!.replace(/\.md$/, '');
  writeFileSync(path.join(vaultDir, '新成员.md'), `# 新成员\n\n- 关联 [[${bare}]]\n`);
  // 刷新落地的判据就是结果本身：tree-changed → 防抖（511 节点 = 800ms）→ 重新拉取 →
  // 深层分支重派生成员子图 → 新成员出现在快照里。轮询真实状态，不赌固定 sleep。
  await expect
    .poll(async () => {
      const keys = (await snapshotKeys(page)) ?? [];
      return keys.includes('新成员.md') && !keys.some((k) => /^c\d+$/.test(k));
    }, { timeout: 30000 })
    .toBe(true);
  expect(await crumbsCount(page)).toBe(2);
  await expect.poll(() => graphColors(page)).toEqual([[], ['#8899AA']]);
});

// ─── hover 浮卡（T4）：悬停簇团 → 篇数 +（复合）子簇清单比例条 ───

test('Esc 让位既有气泡：ℹ 统计开着时 Esc 只关统计、不退导航层', async ({ page }) => {
  await gotoGraph(page);
  await expect(page.locator('[data-testid="graph-trunk-indicator"]')).toBeVisible({ timeout: 20000 });
  const leaf = await findLeafBlobScreen(page);
  expect(leaf).toBeTruthy();
  await page.mouse.click(leaf!.sx, leaf!.sy);
  await expect(page.locator('[data-testid="graph-crumbs"]')).toBeVisible({ timeout: 8000 });
  // 开 ℹ 统计气泡（成员层：统计走成员子图口径）
  await page.click('.graph-stats-ctrl button');
  const pop = page.locator('.graph-stats-pop');
  await expect(pop).toBeVisible({ timeout: 5000 });
  // Esc：只关气泡，导航层不动（面包屑仍在 = 没退层）
  await page.keyboard.press('Escape');
  await expect(pop).toBeHidden({ timeout: 5000 });
  await expect(page.locator('[data-testid="graph-crumbs"]')).toBeVisible();
  expect(await crumbsCount(page)).toBe(2);
});

test('Esc 不抢隐藏 tab：图谱 tab keep-alive 隐藏时 Esc 不退其导航层', async ({ page }) => {
  await gotoGraph(page);
  await expect(page.locator('[data-testid="graph-trunk-indicator"]')).toBeVisible({ timeout: 20000 });
  const leaf = await findLeafBlobScreen(page);
  expect(leaf).toBeTruthy();
  await page.mouse.click(leaf!.sx, leaf!.sy);
  await expect(page.locator('[data-testid="graph-crumbs"]')).toBeVisible({ timeout: 8000 });
  expect(await crumbsCount(page)).toBe(2);
  // 切到文件 tab（图谱 pane keep-alive 隐藏）→ 在文档视图按 Esc → 图谱导航层必须不动
  const indexFile = page.locator('.kb-tree-item').filter({ hasText: '总目录.md' }).first();
  await expect(indexFile).toBeVisible({ timeout: 10000 });
  await indexFile.click();
  await expect(page.locator('.kb-wtab.is-active')).toContainText('总目录.md', { timeout: 5000 });
  await page.keyboard.press('Escape');
  // 切回图谱 tab：面包屑仍在（层级没被隐藏期的 Esc 弹掉）
  await clickNav(page, 'graph');
  await expect(page.locator('.graph-page')).toBeVisible({ timeout: 10000 });
  await expect(page.locator('[data-testid="graph-crumbs"]')).toBeVisible({ timeout: 5000 });
  expect(await crumbsCount(page)).toBe(2);
});

test('Esc 独占浮层免疫：KB 右键菜单开着时 Esc 只关菜单、不退导航层', async ({ page }) => {
  await gotoGraph(page);
  await expect(page.locator('[data-testid="graph-trunk-indicator"]')).toBeVisible({ timeout: 20000 });
  const leaf = await findLeafBlobScreen(page);
  expect(leaf).toBeTruthy();
  await page.mouse.click(leaf!.sx, leaf!.sy);
  await expect(page.locator('[data-testid="graph-crumbs"]')).toBeVisible({ timeout: 8000 });
  expect(await crumbsCount(page)).toBe(2);
  // 深层时打开 KB 右键菜单（document 层 stopPropagation 独占 Esc 的浮层代表）
  const indexFile = page.locator('.kb-tree-item').filter({ hasText: '总目录.md' }).first();
  await expect(indexFile).toBeVisible({ timeout: 10000 });
  await indexFile.click({ button: 'right' });
  const menu = page.locator('.ctx-menu');
  await expect(menu).toBeVisible({ timeout: 5000 });
  // Esc：只关菜单，导航层不动。导航 Esc 监听必须留在 window 冒泡相位——捕获相位会
  // 先于菜单的 stopPropagation 执行，把「菜单独占的 Esc」拿去退层（换壳复发，此用例钉住）
  await page.keyboard.press('Escape');
  await expect(menu).toBeHidden({ timeout: 5000 });
  await expect(page.locator('[data-testid="graph-crumbs"]')).toBeVisible();
  expect(await crumbsCount(page)).toBe(2);
});

test('hover 簇团浮卡：篇数 · 点击进入 · 离开消失', async ({ page }) => {
  await gotoGraph(page);
  await expect(page.locator('[data-testid="graph-trunk-indicator"]')).toBeVisible({ timeout: 20000 });
  const blob = await findBlobScreen(page);
  expect(blob).toBeTruthy();
  const card = page.locator('[data-testid="graph-hovercard"]');
  await expect(card).toHaveCount(0); // 未悬停：无浮卡
  await page.mouse.move(blob!.sx, blob!.sy);
  await expect(card).toBeVisible({ timeout: 5000 });
  await expect(card).toContainText('篇笔记');
  // 默认 fixture（RECURSE_CAP=300）全叶子：叶子浮卡 = 篇数 + 点击进入
  await expect(card).toContainText('点击进入');
  // 移到画布远角（离簇团）→ 浮卡隐藏
  const canvasBox = await page.locator('[data-testid="graph-canvas"]').boundingBox();
  await page.mouse.move(canvasBox!.x + 2, canvasBox!.y + 2);
  await expect(card).toBeHidden({ timeout: 5000 });
});

test('预装版全库图谱逐节点显示，枝干和着色选择在本地服务换端口后仍生效', async ({ page }) => {
  test.skip(process.env.VITE_MOLIO_HARNESS !== '1', 'Harness distribution');
  const data = await (await fetch(DAEMON_API + '/graph/' + vaultId)).json();
  const keys = data.nodes.map((node: { key: string }) => node.key).sort();
  expect(keys.length).toBeGreaterThan(500);
  const route = '/knowledge?vault=' + vaultId + '&panel=graph';
  await page.goto(route);
  const toggle = page.getByTestId('graph-view-mode-toggle');
  await expect(toggle).toHaveAttribute('aria-pressed', 'false');
  await expect.poll(() => page.evaluate(() => (window.__graphEngine?.getSnapshot()?.nodes ?? [])
    .map(node => node.key).sort()), { timeout: 15000 })
    .toEqual(keys);
  await page.locator('.kb-tree-group-label').filter({ hasText: '主题00' }).first().click({ button: 'right' });
  await page.getByTestId('kb-ctx-local-graph').click();
  await expect(page.getByTestId('graph-scope-back')).toBeVisible();
  await page.evaluate(route => {
    history.pushState({}, '', route);
    dispatchEvent(new PopStateEvent('popstate'));
  }, route);
  await expect(page.getByTestId('graph-scope-back')).toHaveCount(0);
  await expect.poll(() => page.evaluate(() => window.__graphEngine?.getSnapshot()?.nodes.length)).toBe(keys.length);
  const colorBy = page.getByTestId('graph-color-by-select');
  const openAppearance = async () => {
    await page.locator('.graph-settings-btn').click();
    await page.getByTestId('graph-tab-appearance').click();
  };
  await openAppearance();
  await colorBy.selectOption('community');
  await toggle.click();
  await waitForTrunkNodes(page);
  const clusterColor = page.getByTestId('graph-cluster-color-select');
  await openAppearance();
  await clusterColor.selectOption('cluster');
  // A new sidecar port has a fresh localStorage origin but shares the desktop partition's host cookie.
  await page.evaluate(() => localStorage.removeItem('molio.graph.settings'));
  await page.goto(route);
  await expect(toggle).toHaveAttribute('aria-pressed', 'true');
  await waitForTrunkNodes(page);
  await openAppearance();
  await expect(clusterColor).toHaveValue('cluster');
  await toggle.click();
  await openAppearance();
  await expect(colorBy).toHaveValue('community');
  await page.getByTestId('graph-settings-reset').click();
  await page.evaluate(() => localStorage.removeItem('molio.graph.settings'));
  await page.goto(route);
  await expect(toggle).toHaveAttribute('aria-pressed', 'false');
  await openAppearance();
  await expect(colorBy).toHaveValue('type');
  await toggle.click();
  await waitForTrunkNodes(page);
  await openAppearance();
  await expect(clusterColor).toHaveValue('uniform');
});

// ─── 复合簇进入（env 门控：cap 折叠出带 children 的容器）───
// 门控：本组用例需要 daemon 以 MOLIO_GRAPH_TRUNK_MIN_NODES=0 MOLIO_GRAPH_TRUNK_MAX_CLUSTERS=4
// 启动（小图 + 低 cap 造容器；fixture 与 RECURSE_CAP 用例互不波及——各自独立门控）。
// 默认 e2e 运行不带 env → 跳过；手动/专项：
//   MOLIO_GRAPH_TRUNK_MIN_NODES=0 MOLIO_GRAPH_TRUNK_MAX_CLUSTERS=4 pnpm --filter @molio/web exec playwright test graph-trunk -g 复合|L1
const otherEnv = !!process.env.MOLIO_GRAPH_TRUNK_MAX_CLUSTERS;

/** 6×K5 fixture（da..df，目录内全互链）→ cap=4 下 4 真簇 + 1 容器（children [5,5]）。 */
function makeSixK5Vault(dir: string): void {
  for (const folder of ['da', 'db', 'dc', 'dd', 'de', 'df']) {
    mkdirSync(path.join(dir, folder), { recursive: true });
    for (let i = 0; i < 5; i++) {
      const links = Array.from({ length: 5 }, (_, j) => (j === i ? null : `[[${folder}/n${j}]]`)).filter(Boolean);
      writeFileSync(path.join(dir, folder, `n${i}.md`), `# n${i}\n\n${links.map((l) => `- ${l}`).join('\n')}\n`);
    }
  }
}

/** 等「6×K5 + cap=4」容器就位：唯一带 children 的一级簇（daemon 真相直读，不猜折叠序）。 */
async function waitForCompositeContainer(page: Page, vid: string): Promise<{ id: string; childId: string; childLabel: string }> {
  await waitForTrunkNodes(page);
  const res = await fetch(`${DAEMON_API}/graph/${vid}`);
  const json = (await res.json()) as {
    communities?: { clusters?: Array<{ id: string; children?: Array<{ id: string; label: string }> }> };
  };
  const container = (json.communities?.clusters ?? []).find((c) => c.children?.length);
  expect(container).toBeTruthy();
  // 引擎侧同样确认复合簇在场（分段环在场断言：复合簇 blob 存在即环有宿主——环几何
  // 由 trunkScene.test.ts 的 segmentRingAngles 单测钉死，E2E 不重复断言 Graphics 内联绘制）
  await expect
    .poll(() => page.evaluate(() => window.__graphEngine?.getTrunkClustersInfo().some((c) => c.hasChildren) ?? false))
    .toBe(true);
  return { id: container!.id, childId: container!.children![0]!.id, childLabel: container!.children![0]!.label };
}

test('点复合簇进入 L1 子簇层（分段环在场）：子簇 blob + 面包屑 + Esc 回 root', async ({ page }) => {
  test.skip(!otherEnv, '需 MOLIO_GRAPH_TRUNK_MIN_NODES=0 MOLIO_GRAPH_TRUNK_MAX_CLUSTERS=4 启动 e2e daemon');
  await preferCommunityColors(page);
  const dir = mkdtempSync(path.join(tmpdir(), 'molio-e2e-graph-l1-'));
  makeSixK5Vault(dir);
  const vid = await createVault('e2e-graph-trunk-l1', dir);
  gatedVaults.push([vid, dir]);
  await gotoGraph(page, vid);
  await expect(page.locator('[data-testid="graph-trunk-indicator"]')).toBeVisible({ timeout: 20000 });
  const container = await waitForCompositeContainer(page, vid);

  // 点容器圆心（子域 hitArea 层已删——圆心即 blob 本体）→ 进入 L1 子簇场景
  const click = await findBlobScreenByKey(page, container.id);
  expect(click).toBeTruthy();
  await page.mouse.click(click!.sx, click!.sy);
  // L1：快照 keys 变 cN.M 形（子簇 id）+ 面包屑 2 级 + getTrunkClustersInfo 显示子簇
  await expect
    .poll(async () => {
      const keys = (await snapshotKeys(page)) ?? [];
      return keys.length > 0 && keys.every((k) => /^c\d+\.\d+$/.test(k));
    }, { timeout: 8000 })
    .toBe(true);
  await expect(page.locator('[data-testid="graph-crumbs"]')).toBeVisible({ timeout: 5000 });
  expect(await crumbsCount(page)).toBe(2);
  await expect
    .poll(() =>
      page.evaluate(
        (cid) => window.__graphEngine?.getTrunkClustersInfo().some((c) => c.id === cid) ?? false,
        container.childId,
      ),
    )
    .toBe(true);
  // 两个子簇沿用枝干偏好，子簇内切回统一颜色也会同步到上一层。
  await expect.poll(async () => (await graphColors(page))[0].length).toBe(2);
  await page.locator('.graph-settings-btn').click();
  await page.getByTestId('graph-tab-appearance').click();
  await page.getByTestId('graph-cluster-color-select').selectOption('uniform');
  await expect.poll(() => graphColors(page)).toEqual([['#DFE6EA'], []]);
  await page.locator('.graph-settings-btn').click();
  // Esc 回 root：快照回 cN 形（无 cN.M）
  await page.keyboard.press('Escape');
  await expect
    .poll(async () => {
      const keys = (await snapshotKeys(page)) ?? [];
      return keys.some((k) => /^c\d+$/.test(k)) && !keys.some((k) => /\./.test(k));
    }, { timeout: 8000 })
    .toBe(true);
  await expect(page.locator('[data-testid="graph-crumbs"]')).toHaveCount(0);
  await expect.poll(async () => (await graphColors(page))[0]).toEqual(['#DFE6EA']);
});

test('L1 搜索命中子簇名 → 高亮留本层（面包屑不变）', async ({ page }) => {
  test.skip(!otherEnv, '需 MOLIO_GRAPH_TRUNK_MIN_NODES=0 MOLIO_GRAPH_TRUNK_MAX_CLUSTERS=4 启动 e2e daemon');
  const dir = mkdtempSync(path.join(tmpdir(), 'molio-e2e-graph-l1search-'));
  makeSixK5Vault(dir);
  const vid = await createVault('e2e-graph-trunk-l1search', dir);
  gatedVaults.push([vid, dir]);
  await gotoGraph(page, vid);
  await expect(page.locator('[data-testid="graph-trunk-indicator"]')).toBeVisible({ timeout: 20000 });
  const container = await waitForCompositeContainer(page, vid);

  // 进入 L1 → 搜子簇 label：子簇 id 本身是当前场景 blob → 高亮（selectedKey）+ 留本层
  const click = await findBlobScreenByKey(page, container.id);
  expect(click).toBeTruthy();
  await page.mouse.click(click!.sx, click!.sy);
  await expect
    .poll(async () => {
      const keys = (await snapshotKeys(page)) ?? [];
      return keys.length > 0 && keys.every((k) => /^c\d+\.\d+$/.test(k));
    }, { timeout: 8000 })
    .toBe(true);
  await page.click('[data-testid="graph-search-open"]');
  await page.fill('[data-testid="graph-search-input"]', container.childLabel);
  const opt = page.locator('[data-testid="graph-search-option"][data-kind="cluster"]').first();
  await expect(opt).toBeVisible({ timeout: 5000 });
  const optId = await opt.getAttribute('data-key');
  await page.press('[data-testid="graph-search-input"]', 'Enter');
  await expect
    .poll(() => page.evaluate(() => window.__graphEngine?.getSelectedKey()))
    .toBe(optId);
  expect(await crumbsCount(page)).toBe(2); // 留本层：面包屑未变
});

test('hover 复合簇浮卡：子簇清单比例条 · 点击进入 · 离开消失（env 门控）', async ({ page }) => {
  test.skip(!otherEnv, '需 MOLIO_GRAPH_TRUNK_MIN_NODES=0 MOLIO_GRAPH_TRUNK_MAX_CLUSTERS=4 启动 e2e daemon');
  const dir = mkdtempSync(path.join(tmpdir(), 'molio-e2e-graph-hovercard-'));
  makeSixK5Vault(dir);
  const vid = await createVault('e2e-graph-trunk-hovercard', dir);
  gatedVaults.push([vid, dir]);
  await gotoGraph(page, vid);
  await expect(page.locator('[data-testid="graph-trunk-indicator"]')).toBeVisible({ timeout: 20000 });
  const container = await waitForCompositeContainer(page, vid);
  const hover = await findBlobScreenByKey(page, container.id);
  expect(hover).toBeTruthy();
  const card = page.locator('[data-testid="graph-hovercard"]');
  await page.mouse.move(hover!.sx, hover!.sy);
  await expect(card).toBeVisible({ timeout: 5000 });
  await expect(card).toContainText('篇笔记');
  await expect(card).toContainText('个小簇'); // 复合：子簇计数行
  const rows = card.locator('[data-testid="graph-hovercard-row"]');
  expect(await rows.count()).toBeGreaterThanOrEqual(1);
  await expect(rows.first()).toBeVisible();
  await expect(card).toContainText('点击进入'); // 脚注
  const canvasBox = await page.locator('[data-testid="graph-canvas"]').boundingBox();
  await page.mouse.move(canvasBox!.x + 2, canvasBox!.y + 2);
  await expect(card).toBeHidden({ timeout: 5000 });
});

// ─── 终审 + OCR 修复 wave 修复钉（env 门控同上：MAX_CLUSTERS 折叠容器场景）───

test('root 搜索命中子簇名 → 爬祖先高亮父容器（终审 Important 修复钉）', async ({ page }) => {
  test.skip(!otherEnv, '需 MOLIO_GRAPH_TRUNK_MIN_NODES=0 MOLIO_GRAPH_TRUNK_MAX_CLUSTERS=4 启动 e2e daemon');
  const dir = mkdtempSync(path.join(tmpdir(), 'molio-e2e-graph-ancestor-'));
  makeSixK5Vault(dir);
  const vid = await createVault('e2e-graph-trunk-ancestor', dir);
  gatedVaults.push([vid, dir]);
  await gotoGraph(page, vid);
  await expect(page.locator('[data-testid="graph-trunk-indicator"]')).toBeVisible({ timeout: 20000 });
  const container = await waitForCompositeContainer(page, vid);

  // root 层搜子簇 label：root 拍平候选里的子域 id（cN.M 形）不是当前场景 blob——
  // 旧代码静默 no-op（搜了没反应）；修复后沿 dotted id 爬到父容器 blob 高亮
  await page.click('[data-testid="graph-search-open"]');
  await page.fill('[data-testid="graph-search-input"]', container.childLabel);
  const opt = page.locator('[data-testid="graph-search-option"][data-kind="cluster"]').first();
  await expect(opt).toBeVisible({ timeout: 5000 });
  const optId = await opt.getAttribute('data-key');
  expect(optId).toContain('.'); // 选中项确是子簇 id（证明爬祖先真的发生了）
  await page.press('[data-testid="graph-search-input"]', 'Enter');
  await expect
    .poll(() => page.evaluate(() => window.__graphEngine?.getSelectedKey()))
    .toBe(container.id); // 高亮落到父容器 blob（root 场景在场者）
  expect(await page.evaluate(() => window.__graphEngine?.getSelectedKey())).not.toBe(optId);
});

test('enter 过渡中滚轮打断：swap 兜底不丢（OCR 修复钉）', async ({ page }) => {
  test.skip(!otherEnv, '需 MOLIO_GRAPH_TRUNK_MIN_NODES=0 MOLIO_GRAPH_TRUNK_MAX_CLUSTERS=4 启动 e2e daemon');
  const dir = mkdtempSync(path.join(tmpdir(), 'molio-e2e-graph-wheel-'));
  makeSixK5Vault(dir);
  const vid = await createVault('e2e-graph-trunk-wheel', dir);
  gatedVaults.push([vid, dir]);
  await gotoGraph(page, vid);
  await expect(page.locator('[data-testid="graph-trunk-indicator"]')).toBeVisible({ timeout: 20000 });
  const container = await waitForCompositeContainer(page, vid);
  const click = await findBlobScreenByKey(page, container.id);
  expect(click).toBeTruthy();
  await page.mouse.click(click!.sx, click!.sy);
  // 250ms 点击 defer + 第一段相机（430ms）飞行途中滚轮打断：旧代码 zoom 的
  // cancelTransition 杀掉 onDone → swap 永久丢失（面包屑在、画面停在旧场景）
  await page.waitForTimeout(330);
  await page.mouse.wheel(0, -240);
  // 修复后兜底补执行换景：快照含子簇 key + 面包屑仍在（画面与导航栈不脱节）
  await expect
    .poll(async () => {
      const keys = (await snapshotKeys(page)) ?? [];
      return keys.length > 0 && keys.every((k) => /^c\d+\.\d+$/.test(k));
    }, { timeout: 8000 })
    .toBe(true);
  expect(await crumbsCount(page)).toBe(2);
});

test('L1 hover 子簇浮卡：Esc 退层即收卡（终审修复钉）', async ({ page }) => {
  test.skip(!otherEnv, '需 MOLIO_GRAPH_TRUNK_MIN_NODES=0 MOLIO_GRAPH_TRUNK_MAX_CLUSTERS=4 启动 e2e daemon');
  const dir = mkdtempSync(path.join(tmpdir(), 'molio-e2e-graph-cardexit-'));
  makeSixK5Vault(dir);
  const vid = await createVault('e2e-graph-trunk-cardexit', dir);
  gatedVaults.push([vid, dir]);
  await gotoGraph(page, vid);
  await expect(page.locator('[data-testid="graph-trunk-indicator"]')).toBeVisible({ timeout: 20000 });
  const container = await waitForCompositeContainer(page, vid);
  // 进入 L1 → hover 一个子簇 blob → 卡出现
  const click = await findBlobScreenByKey(page, container.id);
  expect(click).toBeTruthy();
  await page.mouse.click(click!.sx, click!.sy);
  await expect
    .poll(async () => {
      const keys = (await snapshotKeys(page)) ?? [];
      return keys.length > 0 && keys.every((k) => /^c\d+\.\d+$/.test(k));
    }, { timeout: 8000 })
    .toBe(true);
  await page.waitForTimeout(1100); // 等换景与第二段相机息止（坐标稳定后再 hover）
  const child = await findBlobScreenByKey(page, container.childId);
  expect(child).toBeTruthy();
  const card = page.locator('[data-testid="graph-hovercard"]');
  await page.mouse.move(child!.sx, child!.sy);
  await expect(card).toBeVisible({ timeout: 5000 });
  // Esc 退层：被悬停的 blob 随换景销毁、Pixi 不补发 pointerleave——修复后浮卡必须收掉
  await page.keyboard.press('Escape');
  await expect(page.locator('[data-testid="graph-crumbs"]')).toHaveCount(0, { timeout: 8000 });
  await expect(card).toBeHidden({ timeout: 5000 });
});

test('点簇后 250ms 内 Esc：换景取消未派发的单击 defer，不拽回（OCR 修复钉）', async ({ page }) => {
  test.skip(!otherEnv, '需 MOLIO_GRAPH_TRUNK_MIN_NODES=0 MOLIO_GRAPH_TRUNK_MAX_CLUSTERS=4 启动 e2e daemon');
  const dir = mkdtempSync(path.join(tmpdir(), 'molio-e2e-graph-defer-'));
  makeSixK5Vault(dir);
  const vid = await createVault('e2e-graph-trunk-defer', dir);
  gatedVaults.push([vid, dir]);
  await gotoGraph(page, vid);
  await expect(page.locator('[data-testid="graph-trunk-indicator"]')).toBeVisible({ timeout: 20000 });
  const container = await waitForCompositeContainer(page, vid);
  // 进入 L1（此刻 navDepth=2，Esc 有层可退）
  const click = await findBlobScreenByKey(page, container.id);
  expect(click).toBeTruthy();
  await page.mouse.click(click!.sx, click!.sy);
  await expect
    .poll(async () => {
      const keys = (await snapshotKeys(page)) ?? [];
      return keys.length > 0 && keys.every((k) => /^c\d+\.\d+$/.test(k));
    }, { timeout: 8000 })
    .toBe(true);
  await page.waitForTimeout(1100); // 进入过渡息止
  // 点一个子簇（叶子 → 成员层，defer 定时器 250ms 排定）→ 窗内 Esc 退层：
  // 修复后换景（setTrunkData）取消未派发 defer；旧代码 defer 稍后照发 → 被拽回深层
  const child = await findBlobScreenByKey(page, container.childId);
  expect(child).toBeTruthy();
  await page.mouse.click(child!.sx, child!.sy);
  await page.waitForTimeout(150); // defer 窗内（250ms 前）
  await page.keyboard.press('Escape');
  await expect(page.locator('[data-testid="graph-crumbs"]')).toHaveCount(0, { timeout: 8000 });
  await page.waitForTimeout(600); // defer 窗 + 余量：不得被拽回深层
  expect(await page.locator('[data-testid="graph-crumbs"]').count()).toBe(0);
  await expect
    .poll(async () => {
      const keys = (await snapshotKeys(page)) ?? [];
      return keys.some((k) => /^c\d+$/.test(k)) && !keys.some((k) => /\./.test(k));
    }, { timeout: 8000 })
    .toBe(true);
});


test('进入过渡第二段：新场景从缩小位长出（相机复位后 k < fit×2）', async ({ page }) => {
  test.skip(!otherEnv, '需 MOLIO_GRAPH_TRUNK_MIN_NODES=0 MOLIO_GRAPH_TRUNK_MAX_CLUSTERS=4 启动 e2e daemon');
  const dir = mkdtempSync(path.join(tmpdir(), 'molio-e2e-graph-grow-'));
  makeSixK5Vault(dir);
  const vid = await createVault('e2e-graph-trunk-grow', dir);
  gatedVaults.push([vid, dir]);
  await gotoGraph(page, vid);
  await expect(page.locator('[data-testid="graph-trunk-indicator"]')).toBeVisible({ timeout: 20000 });
  const container = await waitForCompositeContainer(page, vid);
  const click = await findBlobScreenByKey(page, container.id);
  expect(click).toBeTruthy();

  // k 轨迹 + 溶解层采样（探针照搬：40ms × 32 次 ≈ 1.3s，盖住 250ms 点击 defer + 两段各 430ms）。
  // 语义钉①（相机）：换景瞬间必有一次「复位」（k 单步骤降 >50%——深缩放位换到缩小位）；
  // 复位后的起点 k 必须 < 终态 fit.k×2——即第二段从「缩小位长出」（demo 语义：两段
  // 同向向前飞），而非「深缩放位反向缩出」（旧观感缺陷：起点落在簇间空隙的空白放大帧）。
  // 语义钉②（交叉淡化，round 2+3）：换景窗口内溶解层（data-graph-swap-fade）至少一个
  // 样本在场——无淡化时换景读作「先消失再长出」两次切换；round 3 起 enter 为「边放大边
  // 溶解」400ms（与长出期重叠拉满），溶解窗应 ≥3 个采样点；且事后必须移除（不留残层）。
  const samples: Array<{ k: number; fade: boolean }> = [];
  await page.mouse.click(click!.sx, click!.sy);
  for (let i = 0; i < 32; i++) {
    samples.push(
      await page.evaluate(() => ({
        k: window.__graphEngine?.getViewport().k ?? 0,
        fade: !!document.querySelector('[data-graph-swap-fade]'),
      })),
    );
    await page.waitForTimeout(40);
  }
  const ks = samples.map((s) => s.k);
  const fitK = ks[ks.length - 1]!;
  let resetIdx = -1;
  for (let i = 0; i < ks.length - 1; i++) {
    if (ks[i]! > 1 && ks[i + 1]! < ks[i]! * 0.5) {
      resetIdx = i + 1;
      break;
    }
  }
  expect(resetIdx, '换景复位应存在（第二段起点必须换到缩小位，而非继续深缩放）').toBeGreaterThanOrEqual(0);
  expect(
    ks[resetIdx!]!,
    `复位后起点 k=${ks[resetIdx!]!.toFixed(2)} 应 < fit.k×2（fit.k=${fitK.toFixed(2)}），即新场景以缩小尺寸完整在视野长出`,
  ).toBeLessThan(fitK * 2);
  expect(samples.some((s) => s.fade), '换景溶解层应在场（交叉淡化：旧帧渐隐与新场景长出重叠）').toBe(true);
  // round 3：enter 溶解层「边放大边溶解」400ms——与新场景 430ms 长出期几乎全程重叠
  // （旧簇未淡完时新场景已在长出，串行两段并成一次）。溶解窗应覆盖 ≥3 个采样点。
  const fadeSamples = samples.filter((s) => s.fade);
  expect(fadeSamples.length, `溶解窗应 ≥~400ms（实采 ${fadeSamples.length} 点）`).toBeGreaterThanOrEqual(3);
  // 溶解层自移除（transitionend 400ms / 800ms 兜底）——循环结束再等 400ms 后收验
  await page.waitForTimeout(400);
  expect(
    await page.evaluate(() => !!document.querySelector('[data-graph-swap-fade]')),
    '换景溶解层应已移除（不留残层）',
  ).toBe(false);

  // 终态互补校验：确在 L1 子簇层（轨迹断言之外的在屏事实）
  await expect
    .poll(async () => {
      const keys = (await snapshotKeys(page)) ?? [];
      return keys.length > 0 && keys.every((k) => /^c\d+\.\d+$/.test(k));
    }, { timeout: 8000 })
    .toBe(true);
  expect(await crumbsCount(page)).toBe(2);
});
