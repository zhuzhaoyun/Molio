import { test, expect, type Page } from '@playwright/test';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { clickNav } from './helpers/navigation';

/**
 * @area graph
 * @priority P1
 *
 * trunk 视图（全局视图语义 LOD，T2）：大库（>500 节点，过默认 minNodes 门）全局视图
 * 默认进枝干视图——几十个 trunk 对象（簇团 + hub + 聚合边）。
 * fixture：6 目录 × 85 文件 = 510 md（目录内互链 3 条 + 全员链 1 个总目录 hub），
 * LCG 固定种子可复现；LPA 聚出 6 簇（目录还原），总目录为唯一 hub。
 * E2E 不设 MOLIO_GRAPH_TRUNK_MIN_NODES（共享 daemon env 会波及其他 spec）——
 * 靠 510 文件过默认 500 门。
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
  // 死链（未解析 wikilink）：真实库标配。LayoutService 喂 worker 的边必须裁掉死链端点
  //（forceLink "node not found"，H2 探针实测）——本 fixture 恒带一条钉住该回归
  writeFileSync(path.join(dir, `主题00`, `${name(0)}.md`), `# ${name(0)}\n\n- 关联 [[不存在的那种目标]]\n`);
  writeFileSync(path.join(dir, '总目录.md'), '# 总目录\n\n索引页。\n');
}

/**
 * 「真团巨库」（500-clique 核心 + 30 卫星 + hub）：换核（Louvain）后 degenerate 的
 * 正确形状——团是真实单社区，最大簇份额 ~94% > 50% → quality=degenerate。
 * 旧形状（520 随机链库）在 Louvain 下聚小社区、不再巨团（换核语义修正，非回归）。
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
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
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
 *  指示器与 setTrunkData 落引擎之间有窗，慢机 nightly 一夜 4 条同签名速败实抓
 *  （findBlobScreen → null / blobs[0] 读 .x 于 undefined）。一次性采样快照/坐标前统一先过这道闸。 */
async function waitForTrunkNodes(page: Page): Promise<void> {
  await page.waitForFunction(
    () => !!window.__graphEngine?.getSnapshot()?.nodes.some((n) => /^c\d+$/.test(n.key)),
    null,
    { timeout: 8000, polling: 150 },
  );
}

/** 从引擎快照找一个簇 blob（key 形如 cN）→ 屏幕坐标 + sim 坐标（收起回位断言用） */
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

async function expandedContains(page: Page, key: string): Promise<boolean> {
  return page.evaluate((k) => window.__graphEngine?.getTrunkExpandedClusters().includes(k) ?? false, key);
}

/** 等相机动画息止（视口签名连续 3 次采样不变）。坐标依赖的点击（如 chip）必须先过这道闸：
 *  focusNode 的 600ms 动画飞行途中采样屏幕坐标，慢机上点击会落在旧位置（CI 实抓）。 */
async function waitForViewportStable(page: Page): Promise<void> {
  await page.waitForFunction(
    () => {
      const w = window;
      const v = w.__graphEngine?.getViewport();
      if (!v) return false;
      const sig = `${v.tx.toFixed(2)}|${v.ty.toFixed(2)}|${v.k.toFixed(3)}`;
      if (w.__vpSig === sig) w.__vpStable = (w.__vpStable ?? 0) + 1;
      else w.__vpStable = 0;
      w.__vpSig = sig;
      return w.__vpStable >= 3;
    },
    null,
    { timeout: 8000, polling: 150 },
  );
}

test('大库全局视图默认进枝干：indicator + 开关激活 + trunk 对象 ≤45', async ({ page }) => {
  await gotoGraph(page);
  await expect(page.locator('[data-testid="graph-trunk-indicator"]')).toBeVisible({ timeout: 20000 });
  const toggle = page.locator('[data-testid="graph-view-mode-toggle"]');
  await expect(toggle).toBeVisible();
  await expect(toggle).toHaveClass(/is-active/);
  // 引擎快照：trunk 对象数（簇+hub）远小于全量 510+。
  // 必须 poll：indicator 可见只证 graphData 已到 React，__graphEngine 挂载与
  // setTrunkData 推送在异步引擎创建链后——慢 CI 上采样会落在「指示器已亮、
  // 引擎还没数据」的窗口（第二次 CI flake 的机制，本地窗口为 0 不可复现）
  await expect
    .poll(() => page.evaluate(() => window.__graphEngine?.getSnapshot()?.nodes.length ?? -1))
    .toBeGreaterThan(0);
  const count = await page.evaluate(() => window.__graphEngine?.getSnapshot()?.nodes.length ?? -1);
  expect(count).toBeLessThanOrEqual(45);
});

test('搜索联动（trunk 态）：簇名匹配高亮留 trunk；成员命中按拍板 A 切全量并定位', async ({ page }) => {
  await gotoGraph(page);
  await expect(page.locator('[data-testid="graph-trunk-indicator"]')).toBeVisible({ timeout: 20000 });

  // ① 搜簇名（fixture 目录名 = 簇 label）：选项带 data-kind="cluster"，选中后仍 trunk + 高亮该簇。
  // 选择统一走键盘 Enter（组件 onKeyDown 路径）——慢 CI 上鼠标点击要与下拉重渲染
  // 赛跑 actionability（"element is not stable/detached" flake），键盘无此依赖。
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

  // ② 搜簇成员文件名：H2 真展开（替换拍板 A）——仍 trunk、该簇展开、成员选中定位（k>1）、开关不翻转
  await page.fill('[data-testid="graph-search-input"]', '笔记00042');
  const nodeOpt = page.locator('[data-testid="graph-search-option"]').first();
  await expect(nodeOpt).toBeVisible({ timeout: 5000 });
  const nodeKey = await nodeOpt.getAttribute('data-key');
  await page.press('[data-testid="graph-search-input"]', 'Enter');
  // 轮询真实状态（引擎推送 + focusNode 动画），不赌固定 sleep
  await expect
    .poll(() => page.evaluate(() => window.__graphEngine?.getTrunkMode()))
    .toBe(true);
  await expect
    .poll(() => page.evaluate(() => window.__graphEngine?.getSelectedKey()))
    .toBe(nodeKey);
  await expect
    .poll(() => page.evaluate(() => window.__graphEngine?.getTrunkExpandedClusters().length))
    .toBeGreaterThan(0);
  await expect
    .poll(() => page.evaluate(() => window.__graphEngine?.getViewport().k ?? 0))
    .toBeGreaterThan(1);
  await expect(page.locator('[data-testid="graph-trunk-indicator"]')).toBeVisible();
  await expect(page.locator('[data-testid="graph-view-mode-toggle"]')).toHaveClass(/is-active/);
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
  // 切到全量（511+ 节点）——远焦全局视角下可见标签必须被 cap 住（旧规则 150 预算 + 焦点全显会远超）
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

test('点击簇团展开/收起（H2）：成员注入 + chip 收回 + blob 回原位不跳', async ({ page }) => {
  await gotoGraph(page);
  await expect(page.locator('[data-testid="graph-trunk-indicator"]')).toBeVisible({ timeout: 20000 });
  const blob = await findBlobScreen(page);
  expect(blob).toBeTruthy();
  const before = await page.evaluate(() => window.__graphEngine?.getSnapshot()?.nodes.length ?? -1);
  await page.mouse.click(blob!.sx, blob!.sy);
  // 250ms 点击 defer 窗后展开（双击抑制），poll 兑现
  await expect
    .poll(() => expandedContains(page, blob!.key), { timeout: 5000 })
    .toBe(true);
  // 成员注入：数据驱动口径（换核后簇大小由 Louvain 决定，不再锚定目录 85）——
  // 展开后快照 ≈ before − 1（blob 撤）+ 簇 size（成员进，含流式批次）
  const graphJson = await (await fetch(`${DAEMON_API}/graph/${vaultId}`)).json();
  const clicked = (graphJson?.communities?.clusters ?? []).find((c: { id: string }) => c.id === blob!.key);
  const expandedCount = await page.evaluate(() => window.__graphEngine?.getSnapshot()?.nodes.length ?? -1);
  expect(expandedCount).toBeGreaterThan(before + Math.min(5, (clicked?.size ?? 6) - 1));
  // chip 收回：点 chip 屏幕坐标（canvas CSS px + boundingRect 偏移）→ 回 trunk 全 blob
  const chip = await page.evaluate(
    (k) => {
      const eng = window.__graphEngine;
      const pos = eng?.getTrunkCollapseChipPos(k) ?? null;
      if (!pos || !eng) return null;
      const rect = eng.canvas.getBoundingClientRect();
      return { sx: rect.left + pos.sx, sy: rect.top + pos.sy };
    },
    blob!.key,
  );
  expect(chip).toBeTruthy();
  await page.mouse.click(chip!.sx, chip!.sy);
  await expect
    .poll(() => expandedContains(page, blob!.key), { timeout: 5000 })
    .toBe(false);
  const after = await page.evaluate(() => window.__graphEngine?.getSnapshot()?.nodes.length ?? -1);
  expect(after).toBeLessThanOrEqual(45);
  // blob 回展开前坐标（缓存回位，不跳位）
  const back = await page.evaluate(
    (k) => window.__graphEngine?.getSnapshot()?.nodes.find((n) => n.key === k) ?? null,
    blob!.key,
  );
  expect(back).toBeTruthy();
  expect(Math.abs(back!.x - blob!.bx)).toBeLessThan(0.5);
  expect(Math.abs(back!.y - blob!.by)).toBeLessThan(0.5);
});

test('双击簇团 no-op（T2 deferred minor，H2 兑现）', async ({ page }) => {
  await gotoGraph(page);
  await expect(page.locator('[data-testid="graph-trunk-indicator"]')).toBeVisible({ timeout: 20000 });
  const blob = await findBlobScreen(page);
  expect(blob).toBeTruthy();
  await page.mouse.dblclick(blob!.sx, blob!.sy);
  await page.waitForTimeout(600); // 250ms defer 窗 + 余量
  expect(await page.evaluate(() => window.__graphEngine?.getTrunkExpandedClusters().length)).toBe(0);
  expect(await page.evaluate(() => window.__graphEngine?.getTrunkMode())).toBe(true);
});

test('刷新保态（H2 代拍 O）：后台刷新不重置视口、展开态按身份保住', async ({ page }) => {
  await gotoGraph(page);
  await expect(page.locator('[data-testid="graph-trunk-indicator"]')).toBeVisible({ timeout: 20000 });
  const blob = await findBlobScreen(page);
  expect(blob).toBeTruthy();
  await page.mouse.click(blob!.sx, blob!.sy);
  await expect
    .poll(() => expandedContains(page, blob!.key), { timeout: 5000 })
    .toBe(true);
  const vp = await page.evaluate(() => window.__graphEngine?.getViewport());
  // 直接写盘新增一个孤立 md → tree-changed → 防抖刷新（crumb +1：trunk-crumbs 徽标从无到有 = 刷新落地）
  writeFileSync(path.join(vaultDir, '刷新观察.md'), '# 刷新观察\n\n无链接孤立节点。\n');
  await expect(page.locator('.graph-trunk-crumbs')).toBeVisible({ timeout: 30000 });
  // 视口未被程序重置（preserveViewport），展开态保住（同簇身份 ≥80% 重合）
  const vp2 = await page.evaluate(() => window.__graphEngine?.getViewport());
  expect(Math.abs(vp2.k - vp.k)).toBeLessThan(0.01);
  expect(Math.abs(vp2.tx - vp.tx)).toBeLessThan(0.01);
  expect(Math.abs(vp2.ty - vp.ty)).toBeLessThan(0.01);
  expect(await expandedContains(page, blob!.key)).toBe(true);
});

test('巨簇分批展开（H2 代拍 F）：degenerate 库主簇流式注入，全程不 refit', async ({ page }) => {
  await gotoGraph(page, degenerateVaultId);
  await expect(page.locator('[data-testid="graph-trunk-indicator"]')).toBeVisible({ timeout: 30000 });
  const blob = await findBlobScreen(page);
  expect(blob).toBeTruthy();
  const before = await page.evaluate(() => window.__graphEngine?.getSnapshot()?.nodes.length ?? -1);
  const vp = await page.evaluate(() => window.__graphEngine?.getViewport());
  await page.mouse.click(blob!.sx, blob!.sy);
  // 流式注入：快照节点数最终显著增长（degenerate 主簇数百成员，首批 300 + 余批流式）
  await expect
    .poll(() => page.evaluate(() => window.__graphEngine?.getSnapshot()?.nodes.length ?? -1), { timeout: 20000 })
    .toBeGreaterThan(before + 100);
  // 视口全程不被程序改写（展开不 refit）
  const vp2 = await page.evaluate(() => window.__graphEngine?.getViewport());
  expect(Math.abs(vp2.k - vp.k)).toBeLessThan(0.01);
  expect(Math.abs(vp2.tx - vp.tx)).toBeLessThan(1);
  expect(Math.abs(vp2.ty - vp.ty)).toBeLessThan(1);
});

test('展开后空闲红线（H2）：动画与批次停息后状态稳定，#415 不回退', async ({ page }) => {
  await gotoGraph(page);
  await expect(page.locator('[data-testid="graph-trunk-indicator"]')).toBeVisible({ timeout: 20000 });
  const blob = await findBlobScreen(page);
  expect(blob).toBeTruthy();
  await page.mouse.click(blob!.sx, blob!.sy);
  await expect
    .poll(() => expandedContains(page, blob!.key), { timeout: 5000 })
    .toBe(true);
  // 过渡动画（350ms+stagger）与批次流息止后，快照与标签计数不再变化（空闲期无持续重绘的 proxy；
  // render=0 的直接测量由 scripts/graph-perf-probe.mjs 承担）
  await page.waitForTimeout(1200);
  const sample = () =>
    page.evaluate(() =>
      JSON.stringify({
        n: window.__graphEngine?.getSnapshot()?.nodes.length ?? -1,
        labels: window.__graphEngine?.getVisibleLabelCount() ?? -1,
        vp: window.__graphEngine?.getViewport(),
      }),
    );
  const s1 = await sample();
  await page.waitForTimeout(600);
  const s2 = await sample();
  expect(s2).toBe(s1);
});

test('终审 #1：已展开簇的成员搜索只定位——收起再展开仍回簇位（位置缓存不被原点锚覆写）', async ({ page }) => {
  await gotoGraph(page);
  await expect(page.locator('[data-testid="graph-trunk-indicator"]')).toBeVisible({ timeout: 20000 });
  await waitForTrunkNodes(page);
  // 挑离原点最远的簇 blob（判别度：腐化时成员会跳到原点锚）
  const blob = await page.evaluate(() => {
    const eng = window.__graphEngine;
    const snap = eng?.getSnapshot();
    const blobs = (snap?.nodes ?? []).filter((n) => /^c\d+$/.test(n.key));
    let best = blobs[0];
    for (const b of blobs) if (Math.hypot(b.x, b.y) > Math.hypot(best.x, best.y)) best = b;
    const rect = eng!.canvas.getBoundingClientRect();
    const t = eng!.getViewport();
    return { sx: rect.left + (best.x + rect.width / 2) * t.k + t.tx, sy: rect.top + (best.y + rect.height / 2) * t.k + t.ty, key: best.key, bx: best.x, by: best.y };
  });
  expect(blob).toBeTruthy();
  await page.mouse.click(blob!.sx, blob!.sy);
  await expect
    .poll(() => expandedContains(page, blob!.key), { timeout: 5000 })
    .toBe(true);
  // 展开后拿一个成员 key（非 hub 的 .md）
  const member = await page.evaluate(() => {
    const snap = window.__graphEngine?.getSnapshot();
    const m = snap?.nodes.find((n) => n.key.endsWith('.md') && n.key !== '总目录.md');
    return m?.key ?? null;
  });
  expect(member).toBeTruthy();
  // 二次搜索同簇成员（旧缺陷路径：已展开仍走展开 → 原点锚 mini-sim 覆写缓存）
  await page.click('[data-testid="graph-search-open"]');
  await page.fill('[data-testid="graph-search-input"]', member!.split('/').pop()!.replace(/\.md$/, ''));
  await page.press('[data-testid="graph-search-input"]', 'Enter');
  await expect
    .poll(() => page.evaluate(() => window.__graphEngine?.getSelectedKey()))
    .toBe(member);
  // 相机动画（focusNode 600ms）飞行途中采样 chip 屏幕坐标会打在旧位置——慢机 CI 实抓；
  // 先等视口稳定再取坐标点击（与流式完成的稳定性判据同款纪律，不赌固定 sleep）
  await waitForViewportStable(page);
  // 搜索聚焦（k=1.5 钉成员）后，远簇的质心 chip 可能被推出视口（Louvain 布局下实测
  // c6 的 chip 落在视口右上外侧）——fit 全图保证 chip 可点，再取坐标。位置断言走
  // sim 坐标（与视口无关），fit 不影响本用例的判别力。
  await page.evaluate(() => window.__graphEngine?.fitView({ animate: false }));
  await waitForViewportStable(page);
  // 收起（chip）→ 再搜索（缓存重展开）：成员质心必须回到 blob 原位附近，而非原点
  const chip = await page.evaluate(
    (k) => {
      const eng = window.__graphEngine;
      const pos = eng?.getTrunkCollapseChipPos(k) ?? null;
      if (!pos || !eng) return null;
      const rect = eng.canvas.getBoundingClientRect();
      return { sx: rect.left + pos.sx, sy: rect.top + pos.sy };
    },
    blob!.key,
  );
  await page.mouse.click(chip!.sx, chip!.sy);
  await expect
    .poll(() => expandedContains(page, blob!.key), { timeout: 5000 })
    .toBe(false);
  await page.fill('[data-testid="graph-search-input"]', member!.split('/').pop()!.replace(/\.md$/, ''));
  await page.press('[data-testid="graph-search-input"]', 'Enter');
  await expect
    .poll(() => expandedContains(page, blob!.key), { timeout: 5000 })
    .toBe(true);
  const centroid = await page.evaluate(
    (k) => {
      const snap = window.__graphEngine?.getSnapshot();
      const members = (snap?.nodes ?? []).filter((n) => n.key.endsWith('.md') && n.key !== '总目录.md');
      if (members.length === 0) return null;
      return {
        x: members.reduce((s, m) => s + m.x, 0) / members.length,
        y: members.reduce((s, m) => s + m.y, 0) / members.length,
      };
    },
    blob!.key,
  );
  expect(centroid).toBeTruthy();
  expect(Math.hypot(centroid!.x - blob!.bx, centroid!.y - blob!.by)).toBeLessThan(250);
});

test('终审 #2：收起后的簇不被后台刷新复活', async ({ page }) => {
  await gotoGraph(page);
  await expect(page.locator('[data-testid="graph-trunk-indicator"]')).toBeVisible({ timeout: 20000 });
  const blob = await findBlobScreen(page);
  expect(blob).toBeTruthy();
  await page.mouse.click(blob!.sx, blob!.sy);
  await expect
    .poll(() => expandedContains(page, blob!.key), { timeout: 5000 })
    .toBe(true);
  // 收起 → 写文件触发后台刷新（crumb 徽标出现 = 刷新落地）
  const chip = await page.evaluate(
    (k) => {
      const eng = window.__graphEngine;
      const pos = eng?.getTrunkCollapseChipPos(k) ?? null;
      if (!pos || !eng) return null;
      const rect = eng.canvas.getBoundingClientRect();
      return { sx: rect.left + pos.sx, sy: rect.top + pos.sy };
    },
    blob!.key,
  );
  await page.mouse.click(chip!.sx, chip!.sy);
  await expect
    .poll(() => expandedContains(page, blob!.key), { timeout: 5000 })
    .toBe(false);
  writeFileSync(path.join(vaultDir, '刷新不复活.md'), '# 刷新不复活\n\n孤立节点。\n');
  await expect(page.locator('.graph-trunk-crumbs')).toBeVisible({ timeout: 30000 });
  // 已收起 = 不得复活（刷新只匹配 live 条目）
  expect(await expandedContains(page, blob!.key)).toBe(false);
  expect(await page.evaluate(() => window.__graphEngine?.getTrunkExpandedClusters().length)).toBe(0);
});

test('终审 #3：expand B → collapse B → expand A，A↔B 连接仍在（spoke 与展开态解耦）', async ({ page }) => {
  await gotoGraph(page);
  await expect(page.locator('[data-testid="graph-trunk-indicator"]')).toBeVisible({ timeout: 20000 });
  await waitForTrunkNodes(page);
  // 拿两个簇 blob
  const blobs = await page.evaluate(() => {
    const eng = window.__graphEngine;
    const snap = eng?.getSnapshot();
    const rect = eng!.canvas.getBoundingClientRect();
    const t = eng!.getViewport();
    return (snap?.nodes ?? [])
      .filter((n) => /^c\d+$/.test(n.key))
      .slice(0, 2)
      .map((b) => ({
        sx: rect.left + (b.x + rect.width / 2) * t.k + t.tx,
        sy: rect.top + (b.y + rect.height / 2) * t.k + t.ty,
        key: b.key,
      }));
  });
  expect(blobs.length).toBe(2);
  const chipAt = (key: string) =>
    page.evaluate((k) => {
      const eng = window.__graphEngine;
      const pos = eng?.getTrunkCollapseChipPos(k) ?? null;
      if (!pos || !eng) return null;
      const rect = eng.canvas.getBoundingClientRect();
      return { sx: rect.left + pos.sx, sy: rect.top + pos.sy };
    }, key);
  // 对照：直接展开 A（此刻无他簇展开）→ 边数含 A↔B spokes → 收起
  await page.mouse.click(blobs[0]!.sx, blobs[0]!.sy);
  await expect
    .poll(() => expandedContains(page, blobs[0]!.key), { timeout: 5000 })
    .toBe(true);
  const controlLinks = await page.evaluate(() => window.__graphEngine?.getLinkCount() ?? -1);
  const chipA = await chipAt(blobs[0]!.key);
  await page.mouse.click(chipA!.sx, chipA!.sy);
  await expect
    .poll(() => expandedContains(page, blobs[0]!.key), { timeout: 5000 })
    .toBe(false);
  // 场景：展开 B → 收起 B → 再展开 A——A 的载荷必须仍带 A↔B spoke（旧缺陷：expandedIds
  // 取了含已收起 B 的页面缓存 → 误发真实边 → 端点不在场被丢 → A↔B 连接消失）
  await page.mouse.click(blobs[1]!.sx, blobs[1]!.sy);
  await expect
    .poll(() => expandedContains(page, blobs[1]!.key), { timeout: 5000 })
    .toBe(true);
  const chipB = await chipAt(blobs[1]!.key);
  await page.mouse.click(chipB!.sx, chipB!.sy);
  await expect
    .poll(() => expandedContains(page, blobs[1]!.key), { timeout: 5000 })
    .toBe(false);
  await page.mouse.click(blobs[0]!.sx, blobs[0]!.sy);
  await expect
    .poll(() => expandedContains(page, blobs[0]!.key), { timeout: 5000 })
    .toBe(true);
  const scenarioLinks = await page.evaluate(() => window.__graphEngine?.getLinkCount() ?? -1);
  expect(scenarioLinks).toBe(controlLinks);
});

test('chip 双击：一次收起、无重复边、不触发空白 fit（验收反馈修复钉）', async ({ page }) => {
  await gotoGraph(page);
  await expect(page.locator('[data-testid="graph-trunk-indicator"]')).toBeVisible({ timeout: 20000 });
  const blob = await findBlobScreen(page);
  expect(blob).toBeTruthy();
  const baseLinks = await page.evaluate(() => window.__graphEngine?.getLinkCount() ?? -1);
  const baseVp = await page.evaluate(() => window.__graphEngine?.getViewport());
  await page.mouse.click(blob!.sx, blob!.sy);
  await expect
    .poll(() => expandedContains(page, blob!.key), { timeout: 5000 })
    .toBe(true);
  const chip = await page.evaluate(
    (k) => {
      const eng = window.__graphEngine;
      const pos = eng?.getTrunkCollapseChipPos(k) ?? null;
      if (!pos || !eng) return null;
      const rect = eng.canvas.getBoundingClientRect();
      return { sx: rect.left + pos.sx, sy: rect.top + pos.sy };
    },
    blob!.key,
  );
  expect(chip).toBeTruthy();
  // 双击 chip：第一次触发收起，第二次被重入守卫吃掉——不得双份重建聚合边
  await page.mouse.dblclick(chip!.sx, chip!.sy);
  await expect
    .poll(() => expandedContains(page, blob!.key), { timeout: 5000 })
    .toBe(false);
  await page.waitForTimeout(600);
  const links = await page.evaluate(() => window.__graphEngine?.getLinkCount() ?? -1);
  expect(links).toBe(baseLinks); // 回到 trunk 基线边数（重复边会让它 > base）
  // 双击落在 chip 上不触发空白 fit：视口不被程序改写
  const vp = await page.evaluate(() => window.__graphEngine?.getViewport());
  expect(Math.abs(vp.k - baseVp.k)).toBeLessThan(0.01);
  expect(Math.abs(vp.tx - baseVp.tx)).toBeLessThan(1);
  expect(Math.abs(vp.ty - baseVp.ty)).toBeLessThan(1);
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

test('预装版全库图谱逐节点显示，枝干选择在本地服务换端口后仍生效', async ({ page }) => {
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
  await toggle.click();
  await waitForTrunkNodes(page);
  // A new sidecar port has a fresh localStorage origin but shares the desktop partition's host cookie.
  await page.evaluate(() => localStorage.removeItem('molio.graph.settings'));
  await page.goto(route);
  await expect(toggle).toHaveAttribute('aria-pressed', 'true');
  await waitForTrunkNodes(page);
});

// ─── 嵌套子域（换核设计 §五：形态 A + 下钻）───
// 门控：本用例需要 daemon 以 MOLIO_GRAPH_TRUNK_MIN_NODES=0 MOLIO_GRAPH_RECURSE_CAP=8
// 启动（小图 + 低递归门造 children；真实尺度 mergeable fixture 无法合成——团不并、
// 环粘不住，见实现 ledger）。默认 e2e 运行不带 env → 跳过；手动/专项：
//   MOLIO_GRAPH_TRUNK_MIN_NODES=0 MOLIO_GRAPH_RECURSE_CAP=8 pnpm --filter @molio/web exec playwright test graph-trunk -g 子域
const childrenEnv = !!process.env.MOLIO_GRAPH_RECURSE_CAP;

test('嵌套子域：容器+子域在场、点子域下钻、收起复原', async ({ page }) => {
  test.skip(!childrenEnv, '需 MOLIO_GRAPH_TRUNK_MIN_NODES=0 MOLIO_GRAPH_RECURSE_CAP=8 启动 e2e daemon');
  // fixture A 文件化：fa/fb 两 K5 桥 10 条 + fx 30-clique 膨胀器 → L1 [10, 30]，
  // cap 8 → 10-簇 children [5,5]、30-clique 不可分无 children
  const dir = mkdtempSync(path.join(tmpdir(), 'molio-e2e-graph-children-'));
  const K5 = (folder: string, p: string) => {
    mkdirSync(path.join(dir, folder), { recursive: true });
    for (let i = 0; i < 5; i++) {
      const links = Array.from({ length: 5 }, (_, j) => (j === i ? null : `[[${folder}/${p}${j}]]`)).filter(Boolean);
      writeFileSync(path.join(dir, folder, `${p}${i}.md`), `# ${p}${i}\n\n${links.map((l) => `- ${l}`).join('\n')}\n`);
    }
  };
  K5('fa', 'a');
  K5('fb', 'b');
  mkdirSync(path.join(dir, 'fx'), { recursive: true });
  for (let i = 0; i < 30; i++) {
    const links = Array.from({ length: 30 }, (_, j) => (j === i ? null : `[[fx/x${j}]]`)).filter(Boolean);
    writeFileSync(path.join(dir, 'fx', `x${i}.md`), `# x${i}\n\n${links.map((l) => `- ${l}`).join('\n')}\n`);
  }
  // 桥：a_i—b_i 与 a_i—b_{(i+1)%5}（共 10 条）
  for (let i = 0; i < 5; i++) {
    const extra = [`[[fb/b${i}]]`, `[[fb/b${(i + 1) % 5}]]`].map((l) => `- ${l}`).join('\n');
    writeFileSync(path.join(dir, 'fa', `a${i}.md`), `# a${i}\n\n${Array.from({ length: 5 }, (_, j) => (j === i ? null : `[[fa/a${j}]]`)).filter(Boolean).map((l) => `- ${l}`).join('\n')}\n${extra}\n`);
  }
  const vid = await createVault('e2e-graph-trunk-children', dir);
  await gotoGraph(page, vid);
  await expect(page.locator('[data-testid="graph-trunk-indicator"]')).toBeVisible({ timeout: 20000 });
  await waitForTrunkNodes(page);

  // ① 容器+子域在场：10-簇有 children [5,5]；30-clique 无
  await expect
    .poll(
      async () => {
        const v = await page.evaluate(() => window.__graphEngine?.getTrunkChildrenInfo() ?? []);
        return v.length === 1 && v[0]!.children.length === 2 ? v : null;
      },
      { timeout: 10000 },
    )
    .toBeTruthy();
  const childrenInfo = await page.evaluate(() => window.__graphEngine?.getTrunkChildrenInfo() ?? []);
  const parent = childrenInfo[0]!;
  expect(parent.children.map((c) => c.size).sort((a, b) => a - b)).toEqual([5, 5]);

  // ② 点子域下钻：换算屏幕坐标（父 sim 坐标 + 子域偏移 → transform）
  const child = parent.children[0]!;
  const click = await page.evaluate(
    ({ parentId, dx, dy }) => {
      const eng = window.__graphEngine;
      const snap = eng?.getSnapshot();
      const node = snap?.nodes.find((n) => n.key === parentId);
      if (!node) return null;
      const rect = eng!.canvas.getBoundingClientRect();
      const t = eng!.getViewport();
      return {
        sx: rect.left + (node.x + dx + rect.width / 2) * t.k + t.tx,
        sy: rect.top + (node.y + dy + rect.height / 2) * t.k + t.ty,
      };
    },
    { parentId: parent.id, dx: child.x, dy: child.y },
  );
  expect(click).toBeTruthy();
  await page.mouse.click(click!.sx, click!.sy);
  await expect
    .poll(() => page.evaluate(() => window.__graphEngine?.getTrunkExpandedClusters() ?? []), { timeout: 15000 })
    .toContain(parent.children[0]!.id);

  // ③ 收起复原（终审 #5 硬化：chip 是展开的必然产物，等它出现即可；断言落到
  // 引擎态——展开列表清空 + 节点数回落 trunk 基线 + 子域层重建）
  await expect
    .poll(() => page.evaluate(() => window.__graphEngine?.getTrunkCollapseChipPos('__any__') !== undefined), { timeout: 3000 })
    .toBe(true); // 引擎 API 在场（真 chip 位置下一步取）
  const chipPos = await page.evaluate((k) => {
    const eng = window.__graphEngine;
    const pos = eng?.getTrunkCollapseChipPos(k) ?? null;
    if (!pos) return null;
    const rect = eng!.canvas.getBoundingClientRect();
    return { sx: rect.left + pos.sx, sy: rect.top + pos.sy };
  }, parent.children[0]!.id);
  expect(chipPos).toBeTruthy();
  const baseline = await page.evaluate(() => window.__graphEngine?.getSnapshot()?.nodes.length ?? -1);
  await page.mouse.click(chipPos!.sx, chipPos!.sy);
  await expect
    .poll(() => page.evaluate(() => window.__graphEngine?.getTrunkExpandedClusters() ?? []), { timeout: 10000 })
    .toEqual([]);
  await expect
    .poll(() => page.evaluate(() => window.__graphEngine?.getSnapshot()?.nodes.length ?? -1), { timeout: 10000 })
    .toBeLessThan(baseline); // 成员撤场回落（blob 回位 ±1）
  await expect
    .poll(
      async () => {
        const v = await page.evaluate(() => window.__graphEngine?.getTrunkChildrenInfo() ?? []);
        return v.length === 1 && v[0]!.children.length === 2 ? v : null;
      },
      { timeout: 10000 },
    )
    .toBeTruthy(); // 子域层随 blob 复建
});

// ─── 「其他」容器（2026-12-02：超额簇折容器带子域）───
// 门控：本用例需要 daemon 以 MOLIO_GRAPH_TRUNK_MIN_NODES=0 MOLIO_GRAPH_TRUNK_MAX_CLUSTERS=4
// 启动（小图 + 低 cap 造超额场景；fixture 与 RECURSE_CAP 用例互不波及——各自独立门控）。
// 默认 e2e 运行不带 env → 跳过；手动/专项：
//   MOLIO_GRAPH_TRUNK_MIN_NODES=0 MOLIO_GRAPH_TRUNK_MAX_CLUSTERS=4 pnpm --filter @molio/web exec playwright test graph-trunk -g 其他
// ⚠️ 别把 MAX_CLUSTERS 与 RECURSE_CAP 同时开跑全量：低 RECURSE_CAP 会让默认 fixture 的
// 85 人簇全带 children，点击语义变为缩放聚焦（2026-12-03 拍板），H2 展开用例会红。
const otherEnv = !!process.env.MOLIO_GRAPH_TRUNK_MAX_CLUSTERS;

test('其他容器：超额簇折容器带子域、碎屑指示消失、点子域下钻', async ({ page }) => {
  test.skip(!otherEnv, '需 MOLIO_GRAPH_TRUNK_MIN_NODES=0 MOLIO_GRAPH_TRUNK_MAX_CLUSTERS=4 启动 e2e daemon');
  // 6 个互不相连的 K5（da..df）→ 6 真簇；cap=4 保留 4，超额 2 折 1 个容器（children [5,5]）。
  // 旧语义（落碎屑）下碎屑指示 = 10；新语义 crumb=0 → 指示不渲染。
  const dir = mkdtempSync(path.join(tmpdir(), 'molio-e2e-graph-other-'));
  for (const folder of ['da', 'db', 'dc', 'dd', 'de', 'df']) {
    mkdirSync(path.join(dir, folder), { recursive: true });
    for (let i = 0; i < 5; i++) {
      const links = Array.from({ length: 5 }, (_, j) => (j === i ? null : `[[${folder}/n${j}]]`)).filter(Boolean);
      writeFileSync(path.join(dir, folder, `n${i}.md`), `# n${i}\n\n${links.map((l) => `- ${l}`).join('\n')}\n`);
    }
  }
  const vid = await createVault('e2e-graph-trunk-other', dir);
  await gotoGraph(page, vid);
  await expect(page.locator('[data-testid="graph-trunk-indicator"]')).toBeVisible({ timeout: 20000 });
  await waitForTrunkNodes(page);

  // ① 容器在场：唯一带 children 的一级簇，children [5,5]
  await expect
    .poll(
      async () => {
        const v = await page.evaluate(() => window.__graphEngine?.getTrunkChildrenInfo() ?? []);
        return v.length === 1 && v[0]!.children.length === 2 ? v : null;
      },
      { timeout: 10000 },
    )
    .toBeTruthy();
  const info = await page.evaluate(() => window.__graphEngine?.getTrunkChildrenInfo() ?? []);
  const container = info[0]!;
  expect(container.children.map((c) => c.size).sort((a, b) => a - b)).toEqual([5, 5]);

  // ② 碎屑指示消失：crumbCount=0（旧语义这里是 10）
  await expect(page.locator('[data-testid="graph-trunk-indicator"] .graph-trunk-crumbs')).toHaveCount(0);

  // ③ 点容器子域下钻：走 H2 展开机器（嵌套 id）
  const child = container.children[0]!;
  const click = await page.evaluate(
    ({ parentId, dx, dy }) => {
      const eng = window.__graphEngine;
      const snap = eng?.getSnapshot();
      const node = snap?.nodes.find((n) => n.key === parentId);
      if (!node) return null;
      const rect = eng!.canvas.getBoundingClientRect();
      const t = eng!.getViewport();
      return {
        sx: rect.left + (node.x + dx + rect.width / 2) * t.k + t.tx,
        sy: rect.top + (node.y + dy + rect.height / 2) * t.k + t.ty,
      };
    },
    { parentId: container.id, dx: child.x, dy: child.y },
  );
  expect(click).toBeTruthy();
  await page.mouse.click(click!.sx, click!.sy);
  await expect
    .poll(() => page.evaluate(() => window.__graphEngine?.getTrunkExpandedClusters() ?? []), { timeout: 15000 })
    .toContain(child.id);

  // ④ 搜索联动（Review Focus #5 实测）：搜索框默认收起，先点开；容器子域拍平
  // 进搜索候选——'de' 只命中子域簇一项（文件节点 label 是 n0 等，不会撞，
  // 簇候选项带 ◍ 前缀；label span 无 testid 只有 class），点选走 topIdOf 高亮不炸
  await page.locator('[data-testid="graph-search-open"]').click();
  await page.locator('[data-testid="graph-search-input"]').fill('de');
  await expect(page.locator('[data-testid="graph-search-results"]')).toBeVisible();
  await expect(page.locator('[data-testid="graph-search-option"]')).toHaveCount(1);
  await page.locator('[data-testid="graph-search-option"]').click();
});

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

/** 等「6×K5 + cap=4」容器场景就位：唯一带 children 的一级簇，children [5,5]。 */
async function waitForOtherContainer(page: Page): Promise<{
  id: string;
  children: Array<{ id: string; label: string; size: number; x: number; y: number; r: number }>;
}> {
  await expect
    .poll(
      async () => {
        const v = await page.evaluate(() => window.__graphEngine?.getTrunkChildrenInfo() ?? []);
        return v.length === 1 && v[0]!.children.length === 2 ? v[0] : null;
      },
      { timeout: 10000 },
    )
    .toBeTruthy();
  return (await page.evaluate(() => window.__graphEngine?.getTrunkChildrenInfo() ?? []))[0]!;
}

/** 点某 blob（一级簇）本体：sim 坐标 → 屏幕坐标后真实 mouse click。
 *  子域 hitArea（= max(r, 6)，小 fixture 的 6 地板会盖掉大半团）且圆心恒是最大
 *  子域落位——按 16 角 × 半径步进采样，找「所有子域 hitArea 外、blob 拾取带
 *  （1.5R）内」的点击点；找不到说明子域铺满拾取带，测试失败。 */
async function clickBlobRim(page: Page, parentId: string): Promise<void> {
  const click = await page.evaluate((pid) => {
    const eng = window.__graphEngine;
    const snap = eng?.getSnapshot();
    const node = snap?.nodes.find((n) => n.key === pid);
    if (!node) return null;
    const entry = eng?.getTrunkChildrenInfo().find((e) => e.id === pid);
    const parentR = 4 + Math.sqrt(entry?.size ?? 0); // trunkBlobRadius，nodeScale=1
    const children = entry?.children ?? [];
    const clear = (x: number, y: number): boolean =>
      children.every((c) => Math.hypot(x - c.x, y - c.y) > Math.max(c.r, 6) + 0.3);
    for (let a = 0; a < 16; a++) {
      const th = (a / 16) * 2 * Math.PI;
      for (let dist = parentR * 1.02; dist <= parentR * 1.4; dist += 0.5) {
        const x = Math.cos(th) * dist;
        const y = Math.sin(th) * dist;
        if (!clear(x, y)) continue;
        const rect = eng!.canvas.getBoundingClientRect();
        const t = eng!.getViewport();
        return {
          sx: rect.left + (node.x + x + rect.width / 2) * t.k + t.tx,
          sy: rect.top + (node.y + y + rect.height / 2) * t.k + t.ty,
        };
      }
    }
    return null;
  }, parentId);
  expect(click).toBeTruthy();
  await page.mouse.click(click!.sx, click!.sy);
}

test('容器点击 = 缩放聚焦不摊成员（验收反馈：点「其他·196」砸出 196 个单节点根治）', async ({ page }) => {
  test.skip(!otherEnv, '需 MOLIO_GRAPH_TRUNK_MIN_NODES=0 MOLIO_GRAPH_TRUNK_MAX_CLUSTERS=4 启动 e2e daemon');
  const dir = mkdtempSync(path.join(tmpdir(), 'molio-e2e-graph-focus-'));
  makeSixK5Vault(dir);
  const vid = await createVault('e2e-graph-trunk-focus', dir);
  await gotoGraph(page, vid);
  await expect(page.locator('[data-testid="graph-trunk-indicator"]')).toBeVisible({ timeout: 20000 });
  await waitForTrunkNodes(page);
  const container = await waitForOtherContainer(page);

  const before = await page.evaluate(() => ({
    expanded: window.__graphEngine?.getTrunkExpandedClusters() ?? [],
    selected: window.__graphEngine?.getSelectedKey() ?? null,
  }));
  expect(before.expanded).toEqual([]);

  // 点容器本体（躲开子域 hitArea 的环带）——旧语义（#443 拍板保留的「一级点击 =
  // 整簇展开」）会把容器全部成员摊成单节点、子域层撤场；新语义 = 缩放聚焦
  // （相机对准 + 选中反馈），成员级下钻交给容器内的子域块（点谁摊谁）
  await clickBlobRim(page, container.id);

  // 单击有延迟派发窗口（双击取消窗），给足时间后：不摊成员
  await page.waitForTimeout(1500);
  expect(await page.evaluate(() => window.__graphEngine?.getTrunkExpandedClusters() ?? [])).toEqual([]);
  // 聚焦反馈：容器被选中（focusTrunkCluster 的 selectNode；旧路径不选中 → RED 判据）
  await expect
    .poll(() => page.evaluate(() => window.__graphEngine?.getSelectedKey() ?? null), { timeout: 5000 })
    .toBe(container.id);
  // 子域层仍在场（未被展开撤场）
  const after = await page.evaluate(() => window.__graphEngine?.getTrunkChildrenInfo() ?? []);
  expect(after.length).toBe(1);
});

test('子域标签 LOD：聚焦浮现、远景隐藏（验收反馈：容器上密密麻麻压字根治）', async ({ page }) => {
  test.skip(!otherEnv, '需 MOLIO_GRAPH_TRUNK_MIN_NODES=0 MOLIO_GRAPH_TRUNK_MAX_CLUSTERS=4 启动 e2e daemon');
  const dir = mkdtempSync(path.join(tmpdir(), 'molio-e2e-graph-childlabel-'));
  makeSixK5Vault(dir);
  const vid = await createVault('e2e-graph-trunk-childlabel', dir);
  await gotoGraph(page, vid);
  await expect(page.locator('[data-testid="graph-trunk-indicator"]')).toBeVisible({ timeout: 20000 });
  await waitForTrunkNodes(page);
  const container = await waitForOtherContainer(page);

  // 聚焦容器（上一用例拍板的点击语义）
  await clickBlobRim(page, container.id);
  await expect
    .poll(() => page.evaluate(() => window.__graphEngine?.getSelectedKey() ?? null), { timeout: 5000 })
    .toBe(container.id);

  // 聚焦后：子域标签浮现（getter 未实现 → RED；聚焦动画 600ms + 延迟启动余量交给 poll——
  // 动画中途 k 未达标，门控会正确地先藏后亮，所以必须等真实条件而非采样一次）
  await expect
    .poll(() => page.evaluate(() => window.__graphEngine?.getTrunkChildLabelStats?.()?.visible ?? 0), {
      timeout: 15000,
    })
    .toBeGreaterThan(0);
  await expect
    .poll(() => page.evaluate(() => window.__graphEngine?.getTrunkChildLabelStats?.() ?? null), { timeout: 8000 })
    .toEqual(expect.objectContaining({ total: 2 }));

  // 远景（k=0.3，子域屏幕直径 ≈1px）：常显标签全部隐藏——「全局视图不画子域名」，
  // 完整名仍有 hover 通道（预算外子域 pointerover 浮现）
  await page.evaluate((pid) => window.__graphEngine?.focusNode(pid, { targetK: 0.3 }), container.id);
  await expect
    .poll(() => page.evaluate(() => window.__graphEngine?.getTrunkChildLabelStats?.() ?? null), { timeout: 8000 })
    .toEqual(expect.objectContaining({ total: 2, visible: 0 }));
});
