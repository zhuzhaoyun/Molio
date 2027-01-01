import { test, expect, type Locator } from '@playwright/test';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { cleanupTempVault, createTempVault } from './helpers/cleanup';
import { gotoHome, sendMessage } from './helpers/navigation';
import { mockChatRun, unmockAll } from './helpers/mock-sse';

/**
 * @area chat
 * @priority P0
 *
 * rule-sandbox 交互块：模型输出 ```rule-sandbox 围栏 JSON 后，聊天内渲染成
 * 可拖动的阈值演示。拖动参数越过阈值 → 判定实时翻转。全部判定在前端完成，
 * 不依赖 runtime 工具调用，也不发任何请求。
 */

const VAULT_ID = 'vault-1';

const SANDBOX_JSON = {
  version: 1,
  kind: 'rule-sandbox',
  title: '负载预警',
  template: 'threshold-axis',
  params: [{ id: 'load', label: '服务器负载', min: 0, max: 100, value: 60, unit: '%', step: 5 }],
  fixed: [{ id: 'threshold', label: '警戒线', value: 80 }],
  verdicts: [
    {
      when: { all: [{ param: 'load', op: '>', value: 'threshold' }] },
      tone: 'error',
      title: '负载过高',
      detail: '超过警戒线，应扩容或限流。',
      sources: [{ path: 'notes/运维手册.md', quote: '负载持续高于 80% 需人工介入' }],
    },
  ],
  defaultVerdict: {
    tone: 'ok', title: '负载正常', detail: '低于警戒线，无需处理。',
    sources: [{ path: 'notes/运维手册.md', quote: '负载低于 80% 属正常区间' }],
  },
};

const SANDBOX_MARKDOWN = `拖动滑块看看负载变化会怎样。

\`\`\`rule-sandbox
${JSON.stringify(SANDBOX_JSON, null, 2)}
\`\`\``;

const SECOND_SANDBOX_JSON = {
  ...SANDBOX_JSON,
  title: '温度预警',
  params: [{ id: 'load', label: '服务器温度', min: 0, max: 100, value: 20, unit: '℃', step: 5 }],
  fixed: [{ id: 'threshold', label: '报警线', value: 60 }],
};

const GRAPH = {
  version: 1, kind: 'rule-sandbox', template: 'geometry-2d', title: '抛物线与 x 轴的交点',
  params: [
    { id: 'a', label: '二次项系数 a', min: -2, max: 2, step: 0.1, value: 1 },
    { id: 'c', label: '常数项 c', min: 5, max: 13, step: 1, value: 8 },
  ],
  xRange: [-1, 7], yRange: [-5, 12],
  vars: { a: 'a', b: -6, c: 'c' },
  sources: [{ path: 'notes/函数.md' }],
};

const CALC = {
  version: 1, kind: 'rule-sandbox', template: 'calculation', title: '单件毛利',
  params: [
    { id: 'price', label: '售价', min: 50, max: 200, step: 1, value: 100, unit: '元' },
    { id: 'factor', label: '折扣系数', min: 0.5, max: 1, step: 0.1, value: 0.8 },
    { id: 'cost', label: '成本', min: 10, max: 100, step: 1, value: 60, unit: '元' },
  ],
  steps: [
    { id: 'paid', label: '成交价', op: 'mul', args: ['price', 'factor'], unit: '元' },
    { id: 'profit', label: '毛利', op: 'sub', args: ['paid', 'cost'], unit: '元',
      condition: { op: '<', value: 0, yes: '亏损', no: '未亏损' } },
  ],
  sources: [{ path: 'test.md' }],
};

const EXPLORER = {
  ...CALC,
  layout: { order: ['result', 'compare', 'controls', 'plot', 'formula'], axis: 'factor', values: [0.5, 0.6, 0.8] },
};

function boardPosition(point: Locator) {
  return point.evaluate(node => {
    const m = (node as unknown as SVGGElement).getScreenCTM()!;
    return { x: m.e, y: m.f, unit: m.a * 30 };
  });
}

function fence(data: unknown) {
  return ['```rule-sandbox', JSON.stringify(data), '```'].join('\n');
}

function scriptFor(markdown: string) {
  return [
    { type: 'status', label: 'running' },
    { type: 'text_delta', delta: markdown },
    { type: 'turn_end', stopReason: 'end_turn' },
    { type: 'usage', usage: { input_tokens: 100, output_tokens: 80 }, costUsd: 0.01 },
  ];
}

// An ordinary chat explicitly has no owning vault and can save to the active one.
test.beforeEach(async ({ page }) => {
  await page.route('**/api/conversations/test-conv-1', route =>
    route.fulfill({ json: { id: 'test-conv-1', vaultId: null, createdAt: 0, updatedAt: 0 } }));
});

test.describe('Rule sandbox interaction block', () => {
  test.beforeEach(async ({ page }) => {
    await page.addInitScript((vid) => {
      try { localStorage.setItem('molio.activeVaultId', vid); } catch { /* ignore */ }
    }, VAULT_ID);

    await page.route('**/api/knowledge/vaults', async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          vaults: [{ id: VAULT_ID, name: 'Test Vault', path: '/tmp/vault', createdAt: 0, updatedAt: 0 }],
        }),
      });
    });

    await page.route('**/api/knowledge/active-vault', async (route) => {
      if (route.request().method() === 'GET') {
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({ vaultId: VAULT_ID, vault: null }),
        });
      } else {
        await route.fulfill({ status: 200, contentType: 'application/json', body: '{}' });
      }
    });

    await page.route('**/api/knowledge/vaults/vault-1/resolve/**', async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ path: 'notes/运维手册.md' }),
      });
    });
  });

  test.afterEach(async ({ page }) => {
    await unmockAll(page);
    await page.unroute('**/api/knowledge/vaults');
    await page.unroute('**/api/knowledge/active-vault');
    await page.unroute('**/api/knowledge/vaults/vault-1/resolve/**');
  });

  test('renders the sandbox card with axis, marker and initial verdict', async ({ page }) => {
    await mockChatRun(page, { script: scriptFor(SANDBOX_MARKDOWN) });
    await gotoHome(page);
    await sendMessage(page, '给我演示一下负载预警');

    await expect(page.locator('[data-testid="sandbox-card"]')).toBeVisible({ timeout: 10_000 });
    await expect(page.locator('[data-testid="sandbox-title"]')).toHaveText('负载预警');
    await expect(page.locator('[data-testid="sandbox-axis"]')).toBeVisible();
    await expect(page.locator('[data-testid="sandbox-marker"][data-marker-id="threshold"]')).toBeVisible();
    await expect(page.locator('[data-testid="sandbox-handle"]')).toHaveAttribute('aria-valuenow', '60');
    await expect(page.locator('[data-testid="sandbox-verdict-title"]')).toHaveText('负载正常');
    await expect(page.locator('[data-testid="sandbox-verdict"]')).toHaveAttribute('data-tone', 'ok');
    await expect(page.locator('[data-testid="sandbox-source"]')).toHaveCount(1);
  });

  test('keyboard arrows flip the verdict across the threshold', async ({ page }) => {
    await mockChatRun(page, { script: scriptFor(SANDBOX_MARKDOWN) });
    await gotoHome(page);
    await sendMessage(page, '给我演示一下负载预警');

    const handle = page.locator('[data-testid="sandbox-handle"]');
    await expect(handle).toBeVisible({ timeout: 10_000 });
    await handle.focus();
    // step=5：60 → 85 跨过警戒线 80
    for (let i = 0; i < 5; i++) await handle.press('ArrowRight');

    await expect(handle).toHaveAttribute('aria-valuenow', '85');
    await expect(page.locator('[data-testid="sandbox-verdict"]')).toHaveAttribute('data-tone', 'error');
    await expect(page.locator('[data-testid="sandbox-verdict-title"]')).toHaveText('负载过高');

    for (let i = 0; i < 5; i++) await handle.press('ArrowLeft');
    await expect(handle).toHaveAttribute('aria-valuenow', '60');
    await expect(page.locator('[data-testid="sandbox-verdict-title"]')).toHaveText('负载正常');
  });

  test('pointer drag clamps at the right end of the axis', async ({ page }) => {
    await mockChatRun(page, { script: scriptFor(SANDBOX_MARKDOWN) });
    await gotoHome(page);
    await sendMessage(page, '给我演示一下负载预警');

    const handle = page.locator('[data-testid="sandbox-handle"]');
    await expect(handle).toBeVisible({ timeout: 10_000 });
    const axis = page.locator('[data-testid="sandbox-axis"]');
    const axisBox = await axis.boundingBox();
    const handleBox = await handle.boundingBox();
    expect(axisBox).not.toBeNull();
    expect(handleBox).not.toBeNull();
    if (!axisBox || !handleBox) return;

    // 拖到轨道右端之外 50px —— 值必须被 clamp 到 max，不能越界。
    await page.mouse.move(
      handleBox.x + handleBox.width / 2,
      handleBox.y + handleBox.height / 2,
    );
    await page.mouse.down();
    await page.mouse.move(axisBox.x + axisBox.width + 50, axisBox.y + axisBox.height / 2, { steps: 8 });
    await page.mouse.up();

    await expect(handle).toHaveAttribute('aria-valuenow', '100');
    await expect(page.locator('[data-testid="sandbox-verdict"]')).toHaveAttribute('data-tone', 'error');
  });

  test('pointer respects the same step as the keyboard, including small decimals', async ({ page }) => {
    const data = {
      ...SANDBOX_JSON,
      params: [{ id: 'load', label: '电流', min: 0, max: 0.4, value: 0.22, unit: 'A', step: 0.001 }],
      fixed: [{ id: 'threshold', label: '临界值', value: 0.224 }],
    };
    await mockChatRun(page, { script: scriptFor(fence(data)) });
    await gotoHome(page);
    await sendMessage(page, '演示电流');
    const axis = page.getByTestId('sandbox-axis');
    const box = (await axis.boundingBox())!;
    await page.mouse.move(box.x + box.width * 0.3, box.y + box.height / 2);
    await page.mouse.down();
    await page.mouse.move(box.x + box.width * 0.5605, box.y + box.height / 2);
    await page.mouse.up();
    const handle = page.getByTestId('sandbox-handle');
    await expect(handle).toHaveAttribute('aria-valuenow', '0.224');
    await expect(page.getByTestId('sandbox-verdict')).toHaveAttribute('data-tone', 'ok');
    await handle.press('ArrowRight');
    await expect(handle).toHaveAttribute('aria-valuetext', '0.225A');
    await expect(page.getByTestId('sandbox-verdict')).toHaveAttribute('data-tone', 'error');
    await page.getByTestId('sandbox-jump').click();
    await expect(handle).toHaveAttribute('aria-valuenow', '0.224');
    await page.getByTestId('sandbox-reset').click();
    await expect(handle).toHaveAttribute('aria-valuenow', '0.22');
  });

  const plane = {
    version: 1, kind: 'rule-sandbox', title: '三角形', template: 'plane-geometry',
    shape: 'triangle', points: [[-4, -2], [4, -2], [0, 3]], sources: [{ path: 'notes/三角形.md' }],
  };

  const rightTriangle = {
    ...plane, title: '勾股定理', shape: 'right-triangle', points: [[2, -1.5], [-2, 1.5], [-2, -1.5]],
    sources: [{ path: 'wiki/勾股定理.md' }],
  };

  test('verified graph presets keep the original and explain the current comparison without pinning twice', async ({ page }) => {
    const graph = { ...GRAPH, alternatives: [{ values: { a: 1, b: -6, c: 10 } }] };
    const triangle = { ...plane, alternatives: [{ points: [[-4, -2], [4, -2], [0, 5]] }] };
    await mockChatRun(page, { script: scriptFor([graph, triangle].map(fence).join('\n\n')) });
    await gotoHome(page);
    await sendMessage(page, '保留原图，比较两组数据');
    const cards = page.getByTestId('sandbox-card');
    await expect(cards).toHaveCount(2);
    for (const card of await cards.all()) {
      const toggle = card.getByTestId('sandbox-compare');
      const guide = card.getByTestId('sandbox-compare-guide');
      const pin = card.getByTestId('sandbox-pin');
      await expect(toggle).toHaveAttribute('aria-pressed', 'true');
      await expect(pin).toBeDisabled();
      await expect(pin).toHaveAttribute('title', /A/);
      await expect(guide).toContainText('已保留');
      await card.getByTestId('sandbox-apply-B').click();
      await expect(guide).toContainText('虚线');
      await expect(card.getByTestId('sandbox-baseline')).toHaveCount(1);
      await expect(pin).toHaveAttribute('title', /B/);
      await toggle.click();
      await expect(guide).toContainText(await toggle.innerText());
      await expect(card.getByTestId('sandbox-baseline')).toHaveCount(0);
      await card.getByTestId('sandbox-apply-A').click();
      await expect(toggle).toHaveAttribute('aria-pressed', 'false');
      await card.getByTestId('sandbox-remove-B').click();
      await expect(guide).toHaveCount(0);
    }
  });

  test('a single generated card compares explicit alternatives and ignores malformed proposals as a group', async ({ page }) => {
    const alternatives = [{ values: { price: 100, factor: 0.6, cost: 60 } },
      { values: { price: 100, factor: 0.5, cost: 60 } }];
    const bad = [alternatives[0], { ...alternatives[1], profit: 800 }];
    const nonNumeric = [{ values: { a: 1, b: -6, c: { toString: 10 } } }];
    await mockChatRun(page, { script: scriptFor([
      fence({ ...CALC, alternatives }), fence({ ...CALC, alternatives: bad }),
      fence({ ...GRAPH, alternatives: nonNumeric }),
    ].join('\n\n')) });
    await gotoHome(page);
    await sendMessage(page, '对比八折、六折和五折');
    const cards = page.getByTestId('sandbox-card');
    await expect(cards).toHaveCount(3);
    await expect(page.getByTestId('sandbox-compare-guide')).toHaveCount(0);
    await expect(page.locator('[data-testid="sandbox-compare"][aria-pressed="true"]')).toHaveCount(0);
    const rows = cards.first().getByTestId('sandbox-scenarios').locator('tbody tr');
    await expect(rows.last().locator('td div')).toHaveText(['20元', '0元', '-10元']);
    await cards.first().getByTestId('sandbox-apply-B').click();
    await expect(cards.first().getByTestId('sandbox-output').last()).toHaveText('0元');
    for (const invalid of [cards.nth(1), cards.last()]) {
      await expect(invalid.getByTestId('sandbox-bad-scenarios')).toBeVisible();
      await expect(invalid.getByTestId('sandbox-pin')).toBeEnabled();
      await expect(invalid.getByTestId('sandbox-scenarios')).toHaveCount(0);
    }
    await expect(page.getByTestId('user-message')).toHaveCount(1);
  });

  test('compare three pinned scenarios, change reference, apply, remove and ask with no implicit sends', async ({ page }) => {
    await mockChatRun(page, { script: scriptFor(fence(CALC)) });
    await gotoHome(page);
    await sendMessage(page, '试算三种折扣');
    const card = page.getByTestId('sandbox-card').first();
    const part = (id: string) => card.getByTestId('sandbox-' + id);
    const step = part('handle').nth(1);
    await part('pin').click();
    await expect(part('pin')).toBeDisabled();
    await step.press('ArrowLeft');
    await expect(part('scenario-current')).toBeVisible();
    await expect(part('scenarios')).toContainText('Δ -10元');
    await part('pin').click();
    await step.press('ArrowLeft');
    await step.press('ArrowLeft');
    await part('pin').click();
    await expect(part('scenario-current')).toHaveCount(0);
    const last = part('scenarios').locator('tbody tr').last();
    await expect(last.locator('td')).toHaveCount(3);
    await expect(last.locator('td').first()).toContainText('20元');
    await expect(last.locator('td').last()).toContainText('亏损');
    await expect(last.locator('td').last()).toContainText('Δ -30元');
    await part('diff-only').check();
    await expect(part('scenarios').locator('tbody tr')).toHaveCount(3);
    await part('diff-only').uncheck();
    await part('baseline-select').selectOption('B');
    await expect(last.locator('td').last()).toContainText('Δ -20元');
    await part('apply-A').click();
    await expect(part('output').last()).toHaveText('20元');
    await part('remove-A').click();
    await expect(part('apply-A')).toHaveCount(0);
    await part('pin').click();
    await card.evaluate(el => el.style.width = '310px');
    await expect.poll(() => card.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
    await step.press('End'); // unpinned state, not one of the three compared scenarios
    await expect(part('pin')).toBeDisabled();
    await expect(page.getByTestId('user-message')).toHaveCount(1);
    await part('ask-scenarios').click();
    const sent = page.getByTestId('user-message').last();
    await expect(sent).toContainText('方案 B');
    await expect(sent).toContainText('毛利 = -10元');
    await expect(sent).toContainText('Δ -20元');
    await expect(sent).not.toContainText('毛利 = 40元');
  });

  test('plans are per-card, graph restores all coefficients and right triangles compare exact squares', async ({ page }) => {
    await mockChatRun(page, { script: scriptFor([GRAPH, rightTriangle].map(fence).join('\n\n')) });
    await gotoHome(page);
    await sendMessage(page, '几何实验');
    const graph = page.getByTestId('sandbox-card').first();
    const triangle = page.getByTestId('sandbox-card').last();
    await graph.getByTestId('sandbox-expand').click();
    await graph.getByTestId('sandbox-handle').nth(1).press('ArrowRight');
    await graph.getByTestId('sandbox-pin').click();
    await graph.getByTestId('sandbox-expand').click();
    await graph.getByTestId('sandbox-reset').click();
    await graph.getByTestId('sandbox-apply-A').click();
    await expect(graph.getByTestId('sandbox-handle')).toHaveCount(3);
    await expect(graph.getByTestId('sandbox-handle').nth(1)).toHaveAttribute('aria-valuenow', '-5.9');
    await expect(triangle.getByTestId('sandbox-scenarios')).toHaveCount(0);
    await triangle.getByTestId('sandbox-pin').click();
    await triangle.getByTestId('sandbox-leg-a').press('ArrowUp');
    await expect(triangle.getByTestId('sandbox-scenarios')).toContainText('Δ +0.61');
    await triangle.getByTestId('sandbox-apply-A').click();
    await expect(triangle.getByTestId('sandbox-square-sum')).toHaveText('9 + 16 = 25');
  });

  test('attached squares follow the prediction and grid toggle without sending another message', async ({ page }) => {
    await mockChatRun(page, { script: scriptFor(fence(rightTriangle)) });
    await gotoHome(page);
    await sendMessage(page, '面积实验');
    const card = page.getByTestId('sandbox-card').first();
    const part = (id: string) => card.getByTestId('sandbox-' + id);
    for (const [name, value] of [['a', '9'], ['b', '16'], ['c', '25']]) {
      await expect(part('square-' + name)).toHaveText(value);
    }
    await part('predict-larger').click();
    await expect(part('feedback')).toContainText('3² − 4² = −7');
    await expect(part('square-c')).toHaveText('18');
    await expect(part('leg-b')).toHaveValue('3');
    await part('grid').click();
    await expect(part('square-c')).toHaveCount(0);
    await part('leg-a').press('ArrowUp');
    await expect(part('feedback')).toHaveCount(0);
    await part('areas').click();
    await expect(part('square-c')).toHaveText('18.61');
    await part('reset').click();
    await expect(part('square-c')).toHaveText('25');
    await expect(page.getByTestId('user-message')).toHaveCount(1);
  });

  test('failed experiment saves can be retried and success only applies to the saved values', async ({ page }) => {
    let attempts = 0;
    await page.route('**/api/knowledge/vaults/vault-1/files/**', async route => {
      if (route.request().method() !== 'POST') return route.continue();
      attempts++;
      await route.fulfill({ status: attempts === 1 ? 500 : 200, body: '{}' });
    });
    await mockChatRun(page, { script: scriptFor(fence(rightTriangle)) });
    await gotoHome(page);
    await sendMessage(page, '实验');
    const save = page.getByTestId('sandbox-save-trial').first();
    await save.click();
    await expect(save).toContainText('重试');
    await save.click();
    await expect(save).toHaveAttribute('title', /[.]md$/);
    await page.getByTestId('sandbox-leg-a').first().press('ArrowUp');
    await expect(save).not.toHaveAttribute('title', /[.]md$/);
    expect(attempts).toBe(2);
  });

  test('layout preserves a pending numeric edit when the plot takes focus', async ({ page }) => {
    await mockChatRun(page, { script: scriptFor(fence(EXPLORER)) });
    await gotoHome(page);
    await sendMessage(page, '从售价和折扣试算');
    const card = page.getByTestId('sandbox-card').first();
    const price = card.getByTestId('sandbox-input').first();
    await price.fill('120');
    const plot = card.getByTestId('sandbox-trend-axis');
    await plot.click({ position: { x: 1, y: 40 } });
    await expect(price).toHaveValue('120');
    await expect(card.getByTestId('sandbox-results')).toContainText('0元');
  });

  test('layout follows the question, recomputes each choice, and sends only on request', async ({ page }) => {
    await mockChatRun(page, { script: scriptFor(fence(EXPLORER)) });
    await gotoHome(page);
    await sendMessage(page, '先看毛利，再比较折扣');
    const card = page.getByTestId('sandbox-card').first();
    const part = (id: string) => card.getByTestId('sandbox-' + id);
    await expect(part('layout')).toBeVisible();
    await expect.poll(() => part('layout').locator(':scope > [data-section]')
      .evaluateAll(nodes => nodes.map(n => n.getAttribute('data-section')))).toEqual(EXPLORER.layout.order);
    const output = part('results').getByTestId('sandbox-output');
    const picks = part('choice');
    await expect(picks).toHaveCount(3);
    await expect(picks.nth(0)).toContainText('-10元');
    await expect(picks.nth(2)).toHaveAttribute('aria-pressed', 'true');
    await part('compare').click();
    await picks.nth(1).click();
    await expect(part('input').nth(1)).toHaveValue('0.6');
    await expect(output).toHaveText('0元');
    await expect(part('condition')).toHaveText('未亏损');
    await part('handle').last().press('ArrowRight');
    await expect(output).toHaveText('-1元');
    await expect(part('condition')).toHaveText('亏损');
    await expect(picks.nth(2)).toContainText('19元');
    await expect(part('trend')).toContainText('-1元');
    await part('reset').click();
    await expect(output).toHaveText('20元');
    await part('predict-larger').click();
    await expect(part('feedback')).toContainText('20.8');
    await part('reset').click();
    await card.evaluate(el => el.style.width = '310px');
    await expect.poll(() => card.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
    const plot = part('trend-axis');
    await plot.press('Home');
    await expect(part('input').nth(1)).toHaveValue('0.5');
    await plot.press('ArrowRight');
    await expect(output).toHaveText('0元');
    await plot.press('End');
    await expect(output).toHaveText('40元');
    await plot.scrollIntoViewIfNeeded();
    const box = (await plot.boundingBox())!;
    await page.mouse.move(box.x + box.width * .6, box.y + box.height / 2);
    await page.mouse.down();
    await page.mouse.move(box.x + 1, box.y + box.height / 2, { steps: 6 });
    await page.mouse.up();
    await expect(picks.first()).toHaveAttribute('aria-pressed', 'true');
    await expect(output).toHaveText('-10元');
    await expect(part('source')).toHaveAttribute('data-file-path', 'test.md');
    await expect(page.getByTestId('user-message')).toHaveCount(1);
    await part('ask').click();
    const sent = page.getByTestId('user-message').last();
    await expect(sent).toContainText('毛利 = 20元');
    await expect(sent).toContainText('毛利 = -10元');
  });

  test('layout uses parameter bindings, allows expanded coefficients and preserves neighboring fallback cards', async ({ page }) => {
    const graph = { ...GRAPH, params: [{ ...GRAPH.params[1], id: 'offset' }], vars: { a: 1, b: -6, c: 'offset' },
      layout: { order: ['controls', 'plot', 'compare', 'result'], axis: 'offset', values: [8, 9, 10] } };
    const invalid = { ...EXPLORER, layout: { ...EXPLORER.layout, action: 'send' } };
    const threshold = { ...SANDBOX_JSON, layout: { order: ['result', 'compare', 'controls'], axis: 'load', values: [80, 85] } };
    const circle = { version: 1, kind: 'rule-sandbox', template: 'plane-geometry', shape: 'circle', title: '圆',
      points: [[0, 0], [2, 0]], sources: GRAPH.sources, layout: { order: ['result', 'plot'] } };
    await mockChatRun(page, { script: scriptFor([graph, invalid, threshold, circle].map(fence).join('\n\n')) });
    await gotoHome(page);
    await sendMessage(page, '对照几种演示');
    const cards = page.getByTestId('sandbox-card');
    await expect(cards).toHaveCount(4);
    const first = cards.first();
    await first.getByTestId('sandbox-choice').nth(1).click();
    await expect(first.getByTestId('sandbox-root')).toHaveCount(1);
    await expect(first.getByTestId('sandbox-summary')).toContainText('相切');
    await first.getByTestId('sandbox-expand').click();
    await expect(first.getByTestId('sandbox-handle')).toHaveCount(3);
    await first.getByTestId('sandbox-handle').first().press('ArrowRight');
    await first.getByTestId('sandbox-choice').last().click();
    await expect(first.getByTestId('sandbox-equation')).toContainText('1.1x² − 6x + 10');
    await expect(cards.nth(1).getByTestId('sandbox-layout')).toHaveCount(0);
    await expect(cards.nth(1).getByTestId('sandbox-output').last()).toHaveText('20元');
    const load = cards.nth(2);
    await load.getByTestId('sandbox-choice').first().click();
    await expect(load.getByTestId('sandbox-verdict-title')).toHaveText('负载正常');
    await load.getByTestId('sandbox-choice').last().click();
    await expect(load.getByTestId('sandbox-verdict-title')).toHaveText('负载过高');
    await expect(cards.last().getByTestId('sandbox-plane').locator(':scope > *').first()).toHaveAttribute('data-testid', 'sandbox-readings');
    await cards.last().getByTestId('sandbox-point-P').press('ArrowRight');
    await expect(cards.last().getByTestId('sandbox-area')).toHaveText('13.85');
    await expect(page.getByTestId('user-message')).toHaveCount(1);
  });

  test('layout permits dragging a root and keeps linked coefficients together until expanded', async ({ page }) => {
    const layout = { order: ['plot', 'controls', 'compare', 'result'], axis: 'shift', values: [8, 9, 10] };
    const graph = { ...GRAPH, params: [{ ...GRAPH.params[1], id: 'shift' }], vars: { a: 1, b: -6, c: 'shift' }, layout };
    const linked = { ...graph, vars: { a: 1, b: 'shift', c: 'shift' } };
    await mockChatRun(page, { script: scriptFor([graph, linked].map(fence).join('\n\n')) });
    await gotoHome(page);
    await sendMessage(page, '先看图，再拖动试试');
    const cards = page.getByTestId('sandbox-card');
    await expect(cards).toHaveCount(2);
    const card = cards.first();
    const root = card.getByTestId('sandbox-root').first();
    await card.scrollIntoViewIfNeeded();
    const box = (await root.boundingBox())!;
    const oneUnit = await card.getByTestId('sandbox-curve')
      .evaluate(el => Math.abs((el as unknown as SVGPathElement).getScreenCTM()!.d));
    const x = box.x + box.width / 2;
    const y = box.y + box.height / 2;
    await page.mouse.move(x, y);
    await page.mouse.down();
    await page.mouse.move(x, y - oneUnit, { steps: 4 });
    await page.mouse.up();
    await page.mouse.move(x, y + 3 * oneUnit);
    await expect(card.getByTestId('sandbox-input')).toHaveValue('9');
    await expect(card.getByTestId('sandbox-summary')).toContainText('相切');
    await expect(card.getByTestId('sandbox-choice').nth(1)).toHaveAttribute('aria-pressed', 'true');
    const other = cards.last();
    await expect(other.getByTestId('sandbox-shift')).toHaveCount(0);
    await other.getByTestId('sandbox-choice').nth(1).click();
    await expect(other.getByTestId('sandbox-equation')).toContainText('x² + 9x + 9');
    await other.getByTestId('sandbox-expand').click();
    await other.getByTestId('sandbox-choice').last().click();
    await expect(other.getByTestId('sandbox-equation')).toContainText('x² + 10x + 9');
    await expect(card.getByTestId('sandbox-input')).toHaveValue('9');
  });

  test('layout leaves intermediate errors visible, including when the final step is independent', async ({ page }) => {
    const model = { ...CALC, params: [{ ...CALC.params[0], min: 0, max: 10, value: 1 }],
      steps: [{ ...CALC.steps[0], op: 'div', args: [10, 'price'] },
        { ...CALC.steps[1], args: ['price', 1] }],
      layout: { order: ['compare', 'result', 'controls'], axis: 'price', values: [0, 1] } };
    await mockChatRun(page, { script: scriptFor(fence(model)) });
    await gotoHome(page);
    await sendMessage(page, '先看结果');
    const card = page.getByTestId('sandbox-card').first();
    const step = card.getByTestId('sandbox-result').and(card.locator('[data-step="paid"]'));
    await expect(step).toBeHidden();
    await card.getByTestId('sandbox-choice').first().click();
    await expect(card.getByTestId('sandbox-results')).toContainText('-1元');
    await expect(step.getByRole('status')).toBeVisible();
    await expect(card.getByTestId('sandbox-save-trial')).toBeDisabled();
    await card.getByTestId('sandbox-choice').last().click();
    await expect(step.getByRole('status')).toHaveCount(0);
    await expect(card.getByTestId('sandbox-save-trial')).toBeEnabled();
  });

  test('one calculation drives prediction, a precise boundary, comparison and follow-up', async ({ page }) => {
    await mockChatRun(page, { script: scriptFor(fence(CALC)) });
    await gotoHome(page);
    await sendMessage(page, '试算');
    const card = page.getByTestId('sandbox-card').first();
    const part = (id: string) => card.getByTestId('sandbox-' + id);
    await expect(part('output')).toHaveText(['80元', '20元']);
    await part('predict-larger').click();
    await expect(part('feedback')).toContainText('20.8');
    await part('reset').click();
    await part('compare').click();
    await part('input').nth(1).fill('0.6');
    await part('input').nth(1).press('Enter');
    await expect(part('output').last()).toHaveText('0元');
    await expect(part('condition')).toHaveText('未亏损');
    await part('handle').nth(1).press('ArrowLeft');
    await expect(part('condition')).toHaveText('亏损');
    await expect(part('delta').last()).toContainText('Δ -30元');
    await card.evaluate(el => el.style.width = '310px');
    await expect.poll(() => card.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
    await expect(page.getByTestId('user-message')).toHaveCount(1);
    await part('ask').click();
    const sent = page.getByTestId('user-message').last();
    await expect(sent).toContainText('毛利 = 20元');
    await expect(sent).toContainText('毛利 = -10元');
    await expect(sent).toContainText('折扣系数 = 0.5');
  });

  test('options change local inputs and invalid results never turn into a verdict or saved note', async ({ page }) => {
    const model = { ...CALC, params: [CALC.params[0], {
      id: 'count', label: '组数', min: 0, max: 2, value: 2,
      options: [{ label: '两组', value: 2 }, { label: '无', value: 0 }],
    }], steps: [{ ...CALC.steps[1], op: 'div', args: ['price', 'count'] }] };
    await mockChatRun(page, { script: scriptFor(fence(model)) });
    await gotoHome(page);
    await sendMessage(page, '平均');
    await expect(page.getByTestId('sandbox-output')).toHaveText('50元');
    await page.getByTestId('sandbox-option').selectOption('0');
    await expect(page.getByTestId('sandbox-output')).toHaveText('—');
    await expect(page.getByTestId('sandbox-condition')).toHaveCount(0);
    await expect(page.getByTestId('sandbox-save-trial')).toBeDisabled();
    await expect(page.getByTestId('sandbox-pin')).toBeDisabled();
    await page.getByTestId('sandbox-reset').click();
    await expect(page.getByTestId('sandbox-output')).toHaveText('50元');
  });

  test('right triangle projects off-axis drags, updates squares and includes both checks in a follow-up', async ({ page }) => {
    await mockChatRun(page, { script: scriptFor(fence(rightTriangle)) });
    await gotoHome(page);
    await sendMessage(page, '拖动直角三角形');
    const card = page.getByTestId('sandbox-card').first();
    const sum = card.getByTestId('sandbox-square-sum');
    const point = card.getByTestId('sandbox-point-A');
    await expect(card.getByTestId('sandbox-right-angle')).toBeVisible();
    await expect(sum).toHaveText('9 + 16 = 25');
    await expect(card.getByTestId('sandbox-hypotenuse')).toHaveText('√25 = 5');
    await card.getByTestId('sandbox-compare').click();
    await expect(card.getByTestId('sandbox-baseline')).toBeVisible();
    await point.hover();
    const start = await boardPosition(point);
    await page.mouse.move(start.x, start.y);
    await page.mouse.down();
    await page.mouse.move(start.x - start.unit, start.y - 2 * start.unit, { steps: 10 });
    await page.mouse.up();
    await expect(point).toHaveAttribute('aria-label', 'A(1, -1.5)');
    await expect(card.getByTestId('sandbox-leg-b')).toHaveValue('3');
    await expect(sum).toHaveText('9 + 9 = 18');
    await expect(card.getByTestId('sandbox-hypotenuse')).toHaveText('√18 ≈ 4.24');
    await expect(card.getByTestId('sandbox-source')).toHaveAttribute('data-file-path', 'wiki/勾股定理.md');
    await expect(page.getByTestId('user-message')).toHaveCount(1);
    await card.getByTestId('sandbox-ask').click();
    const sent = page.getByTestId('user-message').last();
    await expect(sent).toContainText('9 + 16 = 25');
    await expect(sent).toContainText('9 + 9 = 18');
    await expect(sent).toContainText('∠C = 90°');
  });

  test('right triangle sliders and corner preserve the constraint on a narrow card', async ({ page }) => {
    await mockChatRun(page, { script: scriptFor(fence(rightTriangle)) });
    await gotoHome(page);
    await sendMessage(page, '勾股定理');
    const card = page.getByTestId('sandbox-card').first();
    await card.evaluate(el => el.style.width = '305px');
    const sum = card.getByTestId('sandbox-square-sum');
    await card.getByTestId('sandbox-leg-a').press('ArrowRight');
    await expect(card.getByTestId('sandbox-point-B')).toHaveAttribute('aria-label', 'B(-2, 1.6)');
    await expect(sum).toHaveText('9.61 + 16 = 25.61');
    const corner = card.getByTestId('sandbox-point-C');
    await corner.hover();
    const start = await boardPosition(corner);
    await page.mouse.move(start.x, start.y);
    await page.mouse.down();
    await page.mouse.move(start.x - start.unit, start.y + start.unit, { steps: 16 });
    await page.mouse.up();
    await expect(sum).toHaveText('9.61 + 16 = 25.61');
    await expect(corner).toHaveAttribute('aria-label', 'C(-3, -2.5)');
    await corner.press('Shift+ArrowUp');
    await corner.press('Shift+ArrowRight');
    await card.getByTestId('sandbox-point-B').press('Shift+ArrowRight');
    await card.getByTestId('sandbox-point-C').press('Shift+ArrowRight');
    await expect(card.getByTestId('sandbox-point-B')).toHaveAttribute('aria-label', 'B(-1, 1.6)');
    await expect(card.getByTestId('sandbox-point-A')).toHaveAttribute('aria-label', 'A(3, -1.5)');
    await expect(sum).toHaveText('9.61 + 16 = 25.61');
    await card.getByTestId('sandbox-leg-b').press('Home');
    await expect(sum).toHaveText('9.61 + 1 = 10.61');
    await expect.poll(() => card.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
    await card.getByTestId('sandbox-reset').click();
    await expect(sum).toHaveText('9 + 16 = 25');
    await expect(card.getByTestId('sandbox-ask')).toBeDisabled();
  });

  test.describe('touch', () => {
    test.use({ hasTouch: true });
    test('a long touch drag on a right triangle handle is not cancelled by page scrolling', async ({ page }) => {
      await mockChatRun(page, { script: scriptFor(fence(rightTriangle)) });
      await gotoHome(page);
      await sendMessage(page, '勾股定理');
      const card = page.getByTestId('sandbox-card').first();
      await card.evaluate(el => el.style.width = '320px');
      const point = card.getByTestId('sandbox-point-B');
      await point.hover();
      await point.evaluate(node => node.scrollIntoView({ block: 'center', behavior: 'instant' }));
      await point.scrollIntoViewIfNeeded();
      const start = await boardPosition(point);
      const cdp = await page.context().newCDPSession(page);
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: start.x, y: start.y }] });
      for (let i = 1; i <= 12; i++) {
        await cdp.send('Input.dispatchTouchEvent', {
          type: 'touchMove', touchPoints: [{ x: start.x, y: start.y - i * start.unit / 4 }],
        });
      }
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
      await expect(card.getByTestId('sandbox-square-sum')).toHaveText('36 + 16 = 52');
    });
  });

  test('a free triangle stays free even when its initial angle is 90 degrees', async ({ page }) => {
    const free = { ...rightTriangle, title: '普通三角形', shape: 'triangle' };
    await mockChatRun(page, { script: scriptFor(fence(free)) });
    await gotoHome(page);
    await sendMessage(page, '自由探索');
    const card = page.getByTestId('sandbox-card').first();
    await card.getByTestId('sandbox-point-A').press('Shift+ArrowUp');
    await expect(card.getByTestId('sandbox-point-A')).toHaveAttribute('aria-label', 'A(2, -0.5)');
    await expect(card.getByTestId('sandbox-pythagoras')).toHaveCount(0);
  });

  test('plane triangle updates from a pointer drag, compares and asks with both positions', async ({ page }) => {
    await mockChatRun(page, { script: scriptFor(fence(plane)) });
    await gotoHome(page);
    await sendMessage(page, '拖动三角形');
    const card = page.getByTestId('sandbox-card').first();
    const point = card.getByTestId('sandbox-point-C');
    const area = card.getByTestId('sandbox-area');
    await expect(area).toHaveText('20');
    await card.getByTestId('sandbox-compare').click();
    await expect(card.getByTestId('sandbox-baseline')).toBeVisible();
    await point.hover();
    const start = await boardPosition(point);
    await page.mouse.move(start.x, start.y);
    await page.mouse.down();
    await page.mouse.move(start.x + start.unit, start.y + 2 * start.unit, { steps: 8 });
    await page.mouse.up();
    await expect(area).toHaveText('12');
    await expect(card.getByTestId('sandbox-readings')).toContainText('= 180°');
    await expect(point).toHaveAttribute('aria-label', 'C(1, 1)');
    await expect(card.getByTestId('sandbox-altitude')).toBeVisible();
    await expect(card.getByTestId('sandbox-source')).toHaveAttribute('data-file-path', 'notes/三角形.md');
    await expect(page.getByTestId('user-message')).toHaveCount(1);
    await card.getByTestId('sandbox-ask').click();
    const sent = page.getByTestId('user-message').last();
    await expect(sent).toContainText('C(0, 3)');
    await expect(sent).toContainText('C(1, 1)');
  });

  test('plane triangle on a narrow card recovers from collinearity and resets', async ({ page }) => {
    await mockChatRun(page, { script: scriptFor(fence(plane)) });
    await gotoHome(page);
    await sendMessage(page, '三角形的高');
    const card = page.getByTestId('sandbox-card').first();
    await card.evaluate(el => el.style.width = '310px');
    const point = card.getByTestId('sandbox-point-C');
    for (let i = 0; i < 5; i++) await point.press('Shift+ArrowDown');
    await expect(card.getByTestId('sandbox-collinear')).toBeVisible();
    await expect(card.getByTestId('sandbox-area')).toHaveText('0');
    await point.press('Shift+ArrowDown');
    await expect(card.getByTestId('sandbox-collinear')).toHaveCount(0);
    await expect(card.getByTestId('sandbox-area')).toHaveText('4');
    await expect.poll(() => card.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
    await card.getByTestId('sandbox-reset').click();
    await expect(card.getByTestId('sandbox-area')).toHaveText('20');
    await expect(card.getByTestId('sandbox-ask')).toBeDisabled();
  });

  test('a circle translation changes coordinates without reporting a spurious radius or area delta', async ({ page }) => {
    const circle = { ...plane, shape: 'circle', points: [[0, 0], [1.1, 0]] };
    await mockChatRun(page, { script: scriptFor(fence(circle)) });
    await gotoHome(page);
    await sendMessage(page, '图形平移');
    await page.getByTestId('sandbox-pin').click();
    for (let i = 0; i < 3; i++) await page.getByTestId('sandbox-point-O').press('ArrowRight');
    await page.getByTestId('sandbox-diff-only').check();
    const rows = page.getByTestId('sandbox-scenarios').locator('tbody tr');
    await expect(rows).toHaveCount(2, { timeout: 1200 });
    await expect(rows.last()).toContainText('(1.4, 0)');
  });

  test('plane circle translates both points, resizes independently and restores the original', async ({ page }) => {
    const circle = { ...plane, title: '圆', shape: 'circle', points: [[0, 0], [3, 0]] };
    await mockChatRun(page, { script: scriptFor(fence(circle)) });
    await gotoHome(page);
    await sendMessage(page, '圆的半径');
    const card = page.getByTestId('sandbox-card').first();
    const point = card.getByTestId('sandbox-point-P');
    await card.getByTestId('sandbox-point-O').press('Shift+ArrowLeft');
    await expect(point).toHaveAttribute('aria-label', 'P(2, 0)');
    await expect(card.getByTestId('sandbox-area')).toHaveText('28.27');
    await point.press('Shift+ArrowRight');
    await expect(card.getByTestId('sandbox-area')).toHaveText('50.27');
    await expect(card.getByTestId('sandbox-readings')).toContainText('25.13');
    await card.getByTestId('sandbox-compare').click();
    await card.getByTestId('sandbox-reset').click();
    await expect(card.getByTestId('sandbox-baseline')).toHaveCount(0);
    await expect(card.getByTestId('sandbox-area')).toHaveText('28.27');
    await expect(page.getByTestId('user-message')).toHaveCount(1);
  });

  test('expands a c-only answer locally and follows up with all edited coefficients', async ({ page }) => {
    const graph = { ...GRAPH, params: [{ ...GRAPH.params[1], id: 'offset' }], vars: { a: 1, b: -6, c: 'offset' } };
    await mockChatRun(page, { script: scriptFor(fence(graph)) });
    await gotoHome(page);
    await sendMessage(page, '演示交点');
    const card = page.getByTestId('sandbox-card').first();
    const handles = card.getByTestId('sandbox-handle');
    const toggle = card.getByTestId('sandbox-expand');
    const equation = card.getByTestId('sandbox-equation');
    await expect(handles).toHaveCount(1);
    const original = await card.getByTestId('sandbox-curve').getAttribute('d');
    await handles.first().press('ArrowRight');
    await card.getByTestId('sandbox-compare').click();
    await expect(toggle).toHaveAttribute('aria-expanded', 'false');
    await toggle.click();
    await expect(toggle).toHaveAttribute('aria-expanded', 'true');
    await expect(handles).toHaveCount(3);
    expect(await handles.evaluateAll(nodes => nodes.map(n => [n.dataset.paramId, n.getAttribute('aria-valuenow')])))
      .toEqual([['a', '1'], ['b', '-6'], ['c', '9']]);
    await expect(card.getByTestId('sandbox-baseline')).toHaveAttribute('d', original!);
    const inputs = card.getByTestId('sandbox-input');
    await inputs.nth(1).fill('-8');
    await inputs.nth(1).press('Enter');
    await expect(card.getByTestId('sandbox-summary')).toContainText('对称轴从 x = 3 移到 x = 4');
    await inputs.nth(0).fill('2');
    await inputs.nth(0).press('Enter');
    await expect(equation).toHaveText('y = 2x² − 8x + 9');
    await expect(card.getByTestId('sandbox-root')).toHaveCount(0);
    await card.getByTestId('sandbox-jump').last().click();
    await expect(equation).toHaveText('y = 2x² − 8x + 8');
    await expect(card.getByTestId('sandbox-root')).toHaveCount(1);
    await toggle.click();
    await expect(handles).toHaveCount(1);
    await expect(equation).toHaveText('y = 2x² − 8x + 8');
    await expect(card.getByTestId('sandbox-ask')).toBeEnabled();
    await toggle.click();
    await expect(handles.first()).toHaveAttribute('aria-valuenow', '2');
    await expect(handles.nth(1)).toHaveAttribute('aria-valuenow', '-8');
    await card.evaluate(el => el.style.width = '316px');
    await expect.poll(() => card.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
    await expect(page.getByTestId('user-message')).toHaveCount(1);
    await card.getByTestId('sandbox-ask').click();
    await expect(page.getByTestId('user-message').last()).toContainText('y = x² − 6x + 8');
    await expect(page.getByTestId('user-message').last()).toContainText('y = 2x² − 8x + 8');
  });

  test('expansion keeps the selected a and reset restores hidden constants', async ({ page }) => {
    const graph = { ...GRAPH, params: [GRAPH.params[0]], vars: { a: 'a', b: 0, c: 0 } };
    await mockChatRun(page, { script: scriptFor(fence(graph)) });
    await gotoHome(page);
    await sendMessage(page, '看开口');
    const card = page.getByTestId('sandbox-card');
    const handles = card.getByTestId('sandbox-handle');
    const toggle = card.getByTestId('sandbox-expand');
    await handles.first().press('Home');
    await expect(toggle).toBeVisible();
    await toggle.click();
    await expect(handles.first()).toHaveAttribute('aria-valuenow', '-2');
    await handles.nth(1).press('ArrowRight');
    await handles.last().press('ArrowLeft');
    await expect(card.getByTestId('sandbox-equation')).toHaveText('y = −2x² + 0.1x − 0.1');
    await toggle.click();
    await card.getByTestId('sandbox-reset').click();
    await expect(card.getByTestId('sandbox-equation')).toHaveText('y = x²');
    await expect(card.getByTestId('sandbox-ask')).toBeDisabled();
    await toggle.click();
    await expect(handles.nth(1)).toHaveAttribute('aria-valuenow', '0');
    await expect(handles.last()).toHaveAttribute('aria-valuenow', '0');
  });

  test('a shared coefficient remains linked until the user expands it', async ({ page }) => {
    const graph = { ...GRAPH, params: [{ ...GRAPH.params[0], id: 'p', label: 'p' }],
      vars: { a: 'p', b: 0, c: 'p' } };
    await mockChatRun(page, { script: scriptFor(fence(graph)) });
    await gotoHome(page);
    await sendMessage(page, '联动调参');
    const card = page.getByTestId('sandbox-card');
    const handles = card.getByTestId('sandbox-handle');
    await handles.first().press('End');
    await expect(card.getByTestId('sandbox-equation')).toHaveText('y = 2x² + 2');
    await expect(card.getByTestId('sandbox-title')).toHaveText(graph.title);
    await card.getByTestId('sandbox-expand').click();
    await handles.last().press('Home');
    await expect(card.getByTestId('sandbox-equation')).toHaveText('y = 2x² − 2');
    await card.getByTestId('sandbox-expand').click();
    await expect(card.getByTestId('sandbox-equation')).toHaveText('y = 2x² − 2');
    await handles.first().press('ArrowLeft');
    await expect(card.getByTestId('sandbox-equation')).toHaveText('y = 1.9x² + 1.9');
  });

  test('a complete graph and a threshold do not get an expand button', async ({ page }) => {
    const graph = { ...GRAPH, vars: { ...GRAPH.vars, b: 'b' },
      params: [...GRAPH.params, { id: 'b', label: 'b', value: -6, min: -8, max: 8, step: 1 }] };
    await mockChatRun(page, { script: scriptFor(fence(graph) + '\n\n' + SANDBOX_MARKDOWN) });
    await gotoHome(page);
    await sendMessage(page, '演示');
    await expect(page.getByTestId('sandbox-card')).toHaveCount(2);
    await expect(page.getByTestId('sandbox-handle')).toHaveCount(4);
    await expect(page.getByTestId('sandbox-expand')).toHaveCount(0);
  });

  test('retains slider and comparison across panel and full screen, per block', async ({ page }) => {
    await mockChatRun(page, { script: scriptFor(fence(GRAPH) + '\n\n' + fence(GRAPH)) });
    await page.goto('/knowledge?vault=' + VAULT_ID);
    await page.getByTestId('kb-btn-ask-tab').click();
    await sendMessage(page, '演示交点');
    const cards = page.getByTestId('sandbox-card');
    const slider = cards.first().getByTestId('sandbox-handle').last();
    await cards.first().getByTestId('sandbox-jump').last().click();
    await cards.first().getByTestId('sandbox-compare').click();
    await cards.first().getByTestId('sandbox-expand').click();
    await cards.first().getByTestId('sandbox-pin').click();
    await page.getByTestId('kb-chat-fullscreen').click();
    await expect(cards.first().getByTestId('sandbox-apply-A')).toBeDisabled();
    await expect(cards.last().getByTestId('sandbox-scenarios')).toHaveCount(0);
    await expect(page.getByTestId('home-minimize-btn')).toBeVisible();
    await expect(slider).toHaveAttribute('aria-valuenow', '9');
    await expect(cards.first().getByTestId('sandbox-baseline')).toHaveCount(1);
    await expect(cards.first().getByTestId('sandbox-handle')).toHaveCount(3);
    await expect(cards.last().getByTestId('sandbox-handle')).toHaveCount(2);
    await expect(cards.last().getByTestId('sandbox-handle').last()).toHaveAttribute('aria-valuenow', '8');
    await slider.press('ArrowRight');
    await page.getByTestId('home-minimize-btn').click();
    await expect(page.getByTestId('kb-chat-fullscreen')).toBeVisible();
    await expect(slider).toHaveAttribute('aria-valuenow', '10');
    await expect(cards.first().getByTestId('sandbox-scenario-current')).toBeVisible();
    await expect(cards.first().getByTestId('sandbox-ask')).toHaveAttribute('title', /6x \+ 10/);
  });

  test('shows readable algebra and document citations for Codex shell reads', async ({ page }) => {
    const command = `/bin/zsh -lc 'cat notes/函数.md notes/扩展.md wiki/INDEX.md; cat .agents/skills/rule-sandbox/SKILL.md'`;
    const graph = { ...GRAPH, sources: [
      { path: 'notes/函数.md', quote: '$a>0$ 时向上' },
      { path: 'notes/函数.md', quote: '$a<0$ 时向下' },
    ] };
    await mockChatRun(page, { script: [
      { type: 'tool_use', id: 'r1', name: 'Bash', input: { command } },
      { type: 'tool_result', toolUseId: 'r1', content: 'ok' },
      ...scriptFor(String.raw`拖动 \(c\) 看 \(y=x^2-6x+c\) 的变化。交点为 \((2,0)、(4,0)\)。` + '\n\n' + fence(graph)),
    ] });
    await gotoHome(page);
    await sendMessage(page, '演示函数');
    await expect(page.getByTestId('source-chip')).toHaveAttribute('title', 'notes/扩展.md');
    await expect(page.getByTestId('sandbox-sources')).toContainText('a>0 时向上');
    await expect(page.getByTestId('sandbox-sources')).toContainText('a<0 时向下');
    await expect(page.getByTestId('sandbox-source')).toHaveText('函数');
    await expect(page.getByTestId('assistant-prose')).toContainText('拖动 c 看 y=x²-6x+c 的变化。交点为 (2,0)、(4,0)。');
  });

  test('explains width, sign and the zero case while moving a', async ({ page }) => {
    const graph = { ...GRAPH, params: [GRAPH.params[0]], vars: { a: 'a', b: 0, c: 0 } };
    await mockChatRun(page, { script: scriptFor(fence(graph)) });
    await gotoHome(page);
    await sendMessage(page, '演示开口');
    const slider = page.getByTestId('sandbox-handle');
    const summary = page.getByTestId('sandbox-summary');
    await slider.press('ArrowLeft');
    await expect(summary).toContainText('开口变宽');
    await slider.press('Home');
    await expect(summary).toContainText('开口变窄');
    await expect(summary).toContainText('开口向下');
    await page.getByTestId('sandbox-jump').click();
    await expect(summary).toContainText('与 x 轴重合');
    await expect(summary).not.toContainText('开口');
  });

  test('graph tracks two roots, tangent, no roots, comparison and reset', async ({ page }) => {
    await mockChatRun(page, { script: scriptFor(fence(GRAPH)) });
    await gotoHome(page);
    await sendMessage(page, '演示交点');
    const card = page.getByTestId('sandbox-card');
    await expect(card.getByTestId('sandbox-root')).toHaveCount(2);
    const curve = card.getByTestId('sandbox-curve');
    const initial = await curve.getAttribute('d');
    const slider = card.getByTestId('sandbox-handle').last();
    await card.getByTestId('sandbox-jump').last().click();
    await expect(slider).toHaveAttribute('aria-valuenow', '9');
    await expect(curve).not.toHaveAttribute('d', initial!);
    await expect(card.getByTestId('sandbox-root')).toHaveCount(1);
    await expect(card.getByTestId('sandbox-summary')).toContainText('x = 3');
    await expect(card.getByTestId('sandbox-summary')).toContainText('上移 1 个单位');
    await card.getByTestId('sandbox-compare').click();
    await expect(card.getByTestId('sandbox-baseline')).toHaveAttribute('d', initial!);
    await expect(card.getByTestId('sandbox-ask')).toBeEnabled();
    // ResizeObserver and chat scroll anchoring can move the card between two
    // Playwright calls. Compare both rectangles in the same layout frame.
    const layout = () => card.evaluate(el => {
      const chart = el.querySelector('[role="img"]')!.getBoundingClientRect();
      const handles = el.querySelectorAll('[data-testid="sandbox-handle"]');
      const handle = handles[handles.length - 1].getBoundingClientRect();
      return { beside: handle.left > chart.right, below: handle.top > chart.bottom, fits: el.scrollWidth <= el.clientWidth };
    });
    await expect.poll(layout).toMatchObject({ beside: true, fits: true });
    await card.evaluate(el => el.style.width = '326px');
    await expect.poll(layout).toMatchObject({ below: true, fits: true });
    await slider.press('ArrowRight');
    await expect(card.getByTestId('sandbox-root')).toHaveCount(0);
    await card.getByTestId('sandbox-jump').first().click();
    await expect(card.getByTestId('sandbox-root')).toHaveCount(1);
    await expect(card.getByTestId('sandbox-jump')).toHaveCount(1);
    await card.getByTestId('sandbox-reset').click();
    await expect(curve).toHaveAttribute('d', initial!);
    await expect(card.getByTestId('sandbox-source')).toHaveAttribute('data-file-path', 'notes/函数.md');
    await expect(page.getByTestId('user-message')).toHaveCount(1);
  });

  test('drag through zero, edit precisely, then explicitly ask about the new values', async ({ page }) => {
    await mockChatRun(page, { script: scriptFor(fence(GRAPH)) });
    await gotoHome(page);
    await sendMessage(page, '演示开口');
    const card = page.getByTestId('sandbox-card').first();
    const axis = card.getByTestId('sandbox-axis').first();
    await axis.scrollIntoViewIfNeeded();
    const box = (await axis.boundingBox())!;
    await page.mouse.move(box.x + box.width * .75, box.y + box.height / 2);
    await page.mouse.down();
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2, { steps: 6 });
    await page.mouse.up();
    await expect(card.getByTestId('sandbox-equation')).toContainText('−6x + 8');
    await expect(card.getByTestId('sandbox-root')).toHaveCount(1);
    const input = card.getByTestId('sandbox-input').first();
    await input.fill('-1.5');
    await input.press('Enter');
    await expect(card.getByTestId('sandbox-equation')).toContainText('−1.5x²');
    await expect(page.getByTestId('user-message')).toHaveCount(1);
    await card.getByTestId('sandbox-ask').click();
    await expect(page.getByTestId('user-message').last()).toContainText('−1.5x²');
  });

  test('untrusted graph data falls back without affecting adjacent cards', async ({ page }) => {
    await mockChatRun(page, { script: scriptFor(fence({ ...GRAPH, vars: { a: 'unknown', b: 0, c: 'c' } }) + '\n\n' + SANDBOX_MARKDOWN) });
    await gotoHome(page);
    await sendMessage(page, '演示');
    await expect(page.getByTestId('codeblock')).toContainText('unknown');
    await expect(page.getByTestId('sandbox-card')).toHaveCount(1);
  });

  test('invalid JSON degrades to a code block', async ({ page }) => {
    await mockChatRun(page, {
      script: scriptFor('看这个：\n\n```rule-sandbox\n{ not json\n```'),
    });
    await gotoHome(page);
    await sendMessage(page, '给我演示一下');

    await expect(page.locator('[data-testid="codeblock"]')).toBeVisible({ timeout: 10_000 });
    await expect(page.locator('[data-testid="codeblock"]')).toContainText('not json');
    await expect(page.locator('[data-testid="sandbox-card"]')).toHaveCount(0);
  });

  test('two sandbox blocks render and drag independently', async ({ page }) => {
    await mockChatRun(page, {
      script: scriptFor(
        `${SANDBOX_MARKDOWN}\n\n再来一个：\n\n\`\`\`rule-sandbox\n${JSON.stringify(SECOND_SANDBOX_JSON, null, 2)}\n\`\`\``,
      ),
    });
    await gotoHome(page);
    await sendMessage(page, '给我演示两个');

    const cards = page.locator('[data-testid="sandbox-card"]');
    await expect(cards).toHaveCount(2, { timeout: 10_000 });
    await expect(cards.nth(0).locator('[data-testid="sandbox-title"]')).toHaveText('负载预警');
    await expect(cards.nth(1).locator('[data-testid="sandbox-title"]')).toHaveText('温度预警');

    const first = cards.nth(0).locator('[data-testid="sandbox-handle"]');
    await first.focus();
    for (let i = 0; i < 5; i++) await first.press('ArrowRight');

    await expect(first).toHaveAttribute('aria-valuenow', '85');
    await expect(cards.nth(1).locator('[data-testid="sandbox-handle"]')).toHaveAttribute('aria-valuenow', '20');
  });

  test('shows a generating placeholder while the fence is still streaming', async ({ page }) => {
    // 流式期间围栏未闭合 → 显示「正在生成演示…」占位，而不是把 JSON 一行行糊出来。
    // 每帧 800ms：未闭合围栏从第一帧持续到最后一帧，窗口约 2.4s。
    const json = JSON.stringify(SANDBOX_JSON);
    const cut = Math.floor(json.length / 2);
    await mockChatRun(page, {
      frameDelay: 800,
      script: [
        { type: 'status', label: 'running' },
        { type: 'text_delta', delta: '我给你演示一下。\n```rule-sandbox\n' + json.slice(0, cut) },
        { type: 'text_delta', delta: json.slice(cut) + '\n```' },
        { type: 'turn_end', stopReason: 'end_turn' },
      ],
    });
    await gotoHome(page);
    await sendMessage(page, '给我演示一下负载预警');

    await expect(page.locator('[data-testid="sandbox-generating"]')).toBeVisible({ timeout: 10_000 });
    await expect(page.locator('[data-testid="sandbox-card"]')).toHaveCount(0);

    // 流结束、围栏闭合后，占位消失，卡片出现。
    await expect(page.locator('[data-testid="sandbox-generating"]')).toHaveCount(0, { timeout: 15_000 });
    await expect(page.locator('[data-testid="sandbox-card"]')).toHaveCount(1);
  });

  test('renders the sandbox card even when the fence precedes the last tool call', async ({ page }) => {
    // 回归（quiz 同款）：splitMessageParts 把最后一个工具之前的文本归入过程叙事，
    // WorkBlock 会剥掉闭合围栏 —— 若围栏后还有工具调用，卡片在活动会话里消失，
    // 直到整页刷新才回来。
    await mockChatRun(page, {
      runId: 'run-1',
      conversationId: 'conv-1',
      script: [
        { type: 'status', label: 'running' },
        { type: 'text_delta', delta: SANDBOX_MARKDOWN },
        { type: 'tool_use', id: 't1', name: 'Read', input: { file_path: 'notes/运维手册.md' } },
        { type: 'tool_result', toolUseId: 't1', content: 'ok', isError: false },
        { type: 'text_delta', delta: '以上就是演示。' },
        { type: 'turn_end', stopReason: 'end_turn' },
        { type: 'usage', usage: { input_tokens: 100, output_tokens: 80 }, costUsd: 0.01 },
      ],
    });
    await gotoHome(page);
    await sendMessage(page, '给我演示一下负载预警');

    const cards = page.locator('[data-testid="sandbox-card"]');
    await expect(cards).toHaveCount(1, { timeout: 10_000 });
    await expect(cards.locator('[data-testid="sandbox-title"]')).toHaveText('负载预警');
    await expect(page.locator('[data-testid="sandbox-generating"]')).toHaveCount(0);
  });

  test('shows a notice when some verdicts were discarded as malformed', async ({ page }) => {
    // 回归：解析层会丢弃不合协议的判定（单条坏 → 只废该条），但丢弃信息若不
    // 呈现，用户在那些区间只会看到 defaultVerdict（通常是「正常」），与事实
    // 相反且毫无迹象。
    const malformed = {
      ...SANDBOX_JSON,
      alternatives: [{ values: { load: 90 } }],
      verdicts: [
        SANDBOX_JSON.verdicts[0],
        // 阈值写成字符串数字 —— 协议按严格类型校验，这条会被丢弃。
        {
          when: { all: [{ param: 'load', op: '>', value: '80' }] },
          tone: 'error',
          title: '不该出现的判定',
          detail: 'x',
          sources: [{ path: 'notes/运维手册.md' }],
        },
      ],
    };
    await mockChatRun(page, {
      script: scriptFor(`看这个：\n\n\`\`\`rule-sandbox\n${JSON.stringify(malformed, null, 2)}\n\`\`\``),
    });
    await gotoHome(page);
    await sendMessage(page, '给我演示一下');

    await expect(page.locator('[data-testid="sandbox-card"]')).toBeVisible({ timeout: 10_000 });
    await expect(page.locator('[data-testid="sandbox-invalid-verdict"]')).toHaveCount(1);
    await expect(page.getByTestId('sandbox-pin')).toBeDisabled();
    await expect(page.getByTestId('sandbox-scenarios')).toHaveCount(0);
    // 丢弃原因直接展示原始诊断（quiz 同款），里面带被判错的值 "80"。
    await expect(page.locator('[data-testid="sandbox-invalid-verdict"]')).toContainText('80');
  });

  test('turns a sandbox-suggest marker into a one-click chip', async ({ page }) => {
    // 常驻规则让模型在「结论依赖边界但用户没要求演示」时于回答末尾追加标记。
    // 标记是协议内容：不给用户看，转成一键生成入口；点击后发预填 prompt。
    await mockChatRun(page, {
      script: [
        { type: 'status', label: 'running' },
        { type: 'text_delta', delta: '免费额度每月 10GB，超出后按 0.5 元/GB 计费。\n\n<!-- sandbox-suggest: 免费额度与计费边界 -->' },
        { type: 'turn_end', stopReason: 'end_turn' },
        { type: 'usage', usage: { input_tokens: 100, output_tokens: 80 }, costUsd: 0.01 },
      ],
    });
    await gotoHome(page);
    await sendMessage(page, '这个套餐怎么收费');

    const chip = page.locator('[data-testid="sandbox-suggest-chip"]');
    await expect(chip).toBeVisible({ timeout: 10_000 });
    // 原始标记绝不给用户看。
    await expect(page.locator('[data-testid="assistant-prose"]')).not.toContainText('sandbox-suggest');

    await chip.click();
    await expect(chip).toHaveCount(0);
    // 点击 = 发预填 prompt（新一条 user 消息）。
    await expect(page.locator('[data-testid="user-message"]').last()).toContainText('给我演示一下：免费额度与计费边界');
  });

  test('shows no suggestion chip when the answer has no marker', async ({ page }) => {
    await mockChatRun(page, {
      script: [
        { type: 'status', label: 'running' },
        { type: 'text_delta', delta: '这是一段没有边界的普通回答。' },
        { type: 'turn_end', stopReason: 'end_turn' },
      ],
    });
    await gotoHome(page);
    await sendMessage(page, '随便问点啥');

    await expect(page.locator('[data-testid="assistant-prose"]')).toBeVisible({ timeout: 10_000 });
    await expect(page.locator('[data-testid="sandbox-suggest-chip"]')).toHaveCount(0);
  });

  test('shows a friendly message when the fence was never closed', async ({ page }) => {
    // 围栏没闭合且流已结束：不能把半截 JSON 整段糊在聊天里（quiz 有
    // 「题目没有生成完整」提示，sandbox 也应有对应文案）。
    await mockChatRun(page, {
      script: [
        { type: 'status', label: 'running' },
        { type: 'text_delta', delta: '演示如下：\n```rule-sandbox\n{"version":1,"kind":"rule-sandbox"' },
        { type: 'turn_end', stopReason: 'end_turn' },
      ],
    });
    await gotoHome(page);
    await sendMessage(page, '给我演示一下');

    await expect(page.locator('[data-testid="sandbox-incomplete"]')).toBeVisible({ timeout: 10_000 });
    await expect(page.locator('[data-testid="sandbox-card"]')).toHaveCount(0);
  });
});

test('option arrows remain single and clear of text in chat and saved experiments', async ({ page }) => {
  const vault = await createTempVault('sandbox-options');
  try {
    await page.addInitScript(id => {
      localStorage.setItem('molio.activeVaultId', id);
      localStorage.setItem('molio.theme', 'dark');
    }, vault.id);
    const data = {
      ...CALC, title: '不同学号',
      params: [
        { id: 'repeat', label: '同一学号多交的记录', min: 0, max: 1, value: 0,
          options: [{ label: '0 条 · 每个学号只出现一次', value: 0 }, { label: '1 条', value: 1 }] },
        { id: 'other', label: '不同学号中有几人属于外班', min: 0, max: 1, value: 1,
          options: [{ label: '0 人', value: 0 }, { label: '1 人 · 有一人来自外班', value: 1 }] },
      ],
      steps: [
        { id: 'unique', label: '乙 · 不同学号', op: 'sub', args: [4, 'repeat'], unit: '个' },
        { id: 'total', label: '本班人数', op: 'sub', args: ['unique', 'other'], unit: '人' },
      ],
    };
    await mockChatRun(page, { script: scriptFor(fence(data)) });
    await gotoHome(page);
    await sendMessage(page, '不同学号');
    const expectArrow = async (select: Locator) => {
      await select.focus();
      await expect(select).toHaveCSS('background-repeat', 'no-repeat');
      await expect(select).toHaveCSS('background-image', /url\(/);
      await expect(select).toHaveCSS('background-size', '12px 12px');
      await expect(select).toHaveCSS('background-position', /^(?:calc\(100% - 10px\)|right 10px) (?:50%|center)$/);
      expect(await select.evaluate(el => parseFloat(getComputedStyle(el).paddingRight))).toBeGreaterThanOrEqual(24);
    };
    const card = page.getByTestId('sandbox-card');
    await expectArrow(card.getByTestId('sandbox-option').first());
    await card.getByTestId('sandbox-save-trial').click();
    await expect(card.getByTestId('sandbox-save-trial')).toHaveAttribute('title', /[.]md$/);
    await card.getByTestId('sandbox-save-trial').click();
    const replay = page.getByTestId('sandbox-replay');
    await expect(replay).toBeVisible();
    const select = replay.getByTestId('sandbox-option').last();
    await expectArrow(select);
    await page.emulateMedia({ colorScheme: 'dark' });
    await page.evaluate(() => document.documentElement.removeAttribute('data-theme'));
    await expectArrow(select);
    await page.evaluate(() => document.documentElement.setAttribute('data-theme', 'light'));
    await expectArrow(select);
    await select.selectOption('0');
    await expect(replay.getByTestId('sandbox-output').last()).toHaveText('4人');
  } finally {
    await unmockAll(page);
    await cleanupTempVault(vault);
  }
});

test('an experiment saved to an actual vault reopens independently and replay leaves the note unchanged', async ({ page }) => {
  const vault = await createTempVault('triangle-experiment');
  try {
    await page.addInitScript(id => localStorage.setItem('molio.activeVaultId', id), vault.id);
    await mockChatRun(page, { script: scriptFor(fence({
      version: 1, kind: 'rule-sandbox', template: 'plane-geometry', title: '面积实验',
      shape: 'right-triangle', points: [[2, -1.5], [-2, 1.5], [-2, -1.5]],
      sources: [{ path: 'test.md' }, { path: '../hidden.md' }, { path: 'a]]![img](example)' }],
    })) });
    await gotoHome(page);
    await sendMessage(page, '验证勾股定理');
    const part = (id: string) => page.getByTestId('sandbox-' + id).first();
    await part('predict-smaller').click();
    await expect(part('feedback')).toContainText('3² − 4² = −7');
    expect(readdirSync(vault.path).filter(f => f.endsWith('.md') && f.includes('面积实验'))).toHaveLength(0);
    await part('save-trial').click();
    await expect(part('save-trial')).toHaveAttribute('title', /[.]md$/);
    const filename = (await part('save-trial').getAttribute('title'))!;
    const file = join(vault.path, filename);
    const text = readFileSync(file, 'utf8');
    expect(text).toContain('[[test.md]]');
    expect(text).not.toContain('hidden');
    expect(text).not.toContain('![img]');
    expect(text).toContain('9 + 16 = 25');
    expect(text).toContain('9 + 9 = 18');
    await part('save-trial').click();
    const replay = page.getByTestId('sandbox-replay');
    await expect(replay).toBeVisible();
    await page.goto('/knowledge?vault=' + vault.id + '&file=' + encodeURIComponent(filename));
    await expect(replay.getByTestId('sandbox-square-sum')).toHaveText('9 + 9 = 18');
    await expect(replay.getByTestId('sandbox-source')).toHaveCount(1);
    await replay.getByTestId('sandbox-leg-a').press('ArrowUp');
    await expect(replay.getByTestId('sandbox-square-sum')).toHaveText('9.61 + 9 = 18.61');
    await replay.getByTestId('sandbox-restore').click();
    await expect(replay.getByTestId('sandbox-square-sum')).toHaveText('9 + 9 = 18');
    await replay.getByTestId('sandbox-compare').click();
    await expect(replay.getByTestId('sandbox-baseline')).toBeVisible();
    expect(readFileSync(file, 'utf8')).toBe(text);
  } finally {
    await unmockAll(page);
    await cleanupTempVault(vault);
  }
});

for (const [name, data, changed, original] of [
  ['layout', EXPLORER, '20.8元', '20元'],
  ['calculation', CALC, '20.8元', '20元'],
  ['threshold', SANDBOX_JSON, '负载过高', '负载正常'],
  ['graph', GRAPH, 'y = 1.1x² − 6x + 8', 'y = x² − 6x + 8'],
] as const) {
  test(name + ' replay restores the saved values and keeps the original baseline', async ({ page }) => {
    const vault = await createTempVault('sandbox-replay');
    try {
      await page.addInitScript(id => localStorage.setItem('molio.activeVaultId', id), vault.id);
      await mockChatRun(page, { script: scriptFor(fence(data)) });
      await gotoHome(page);
      await sendMessage(page, '交互实验');
      const part = (id: string) => page.getByTestId('sandbox-' + id).first();
      await part('compare').click();
      if (name === 'graph') await part('expand').click();
      await part('handle').press(name === 'threshold' ? 'End' : 'ArrowRight');
      await part('save-trial').click();
      await expect(part('save-trial')).toHaveAttribute('title', /[.]md$/);
      const filename = (await part('save-trial').getAttribute('title'))!;
      await page.goto('/knowledge?vault=' + vault.id + '&file=' + encodeURIComponent(filename));
      const replay = page.getByTestId('sandbox-replay');
      if (name === 'layout') await expect(replay.getByTestId('sandbox-choice')).toHaveCount(3);
      const scope = name === 'layout' ? replay.getByTestId('sandbox-results') : replay;
      const result = scope.getByTestId('sandbox-' + (name === 'calculation' || name === 'layout' ? 'output'
        : name === 'threshold' ? 'verdict-title' : 'equation')).last();
      await expect(result).toHaveText(changed);
      await expect(replay.getByTestId('sandbox-compare')).toHaveAttribute('aria-pressed', 'true');
      await expect(replay.getByTestId('sandbox-save-trial')).toHaveCount(0);
      await replay.getByTestId('sandbox-reset').click();
      await expect(result).toHaveText(original);
      await replay.getByTestId('sandbox-restore').click();
      await expect(result).toHaveText(changed);
    } finally {
      await unmockAll(page);
      await cleanupTempVault(vault);
    }
  });
}

test('saved comparisons re-open with the chosen baseline and never overwrite the note', async ({ page }) => {
  const vault = await createTempVault('comparison');
  try {
    await page.addInitScript(id => localStorage.setItem('molio.activeVaultId', id), vault.id);
    const rule = { ...SANDBOX_JSON, verdicts: [{ ...SANDBOX_JSON.verdicts[0], sources: [{ path: 'peak.md' }] }] };
    await mockChatRun(page, { script: scriptFor(fence(rule)) });
    await gotoHome(page);
    await sendMessage(page, '判定边界');
    const part = (id: string) => page.getByTestId('sandbox-' + id).first();
    await part('save-trial').click();
    await expect(part('save-trial')).toHaveAttribute('title', /[.]md$/);
    await part('pin').click();
    await expect(part('save-trial')).not.toHaveAttribute('title', /[.]md$/);
    await part('handle').press('End');
    await part('pin').click();
    await part('baseline-select').selectOption('B');
    await part('reset').click();
    await part('save-trial').click();
    await expect(part('save-trial')).toHaveAttribute('title', /[.]md$/);
    const filename = (await part('save-trial').getAttribute('title'))!;
    const file = join(vault.path, filename);
    const text = readFileSync(file, 'utf8');
    expect(text).toContain('[[peak.md]]');
    expect(text).toContain('方案 B');
    expect(text).toContain('Δ -40');
    await page.goto('/knowledge?vault=' + vault.id + '&file=' + encodeURIComponent(filename));
    const replay = page.getByTestId('sandbox-replay');
    await expect(replay.getByTestId('sandbox-baseline-select')).toHaveValue('B');
    await replay.getByTestId('sandbox-apply-B').click();
    await expect(replay.getByTestId('sandbox-verdict-title')).toHaveText('负载过高');
    await replay.getByTestId('sandbox-remove-B').click();
    await replay.getByTestId('sandbox-restore').click();
    await expect(replay.getByTestId('sandbox-baseline-select')).toHaveValue('B');
    await expect(replay.getByTestId('sandbox-verdict-title')).toHaveText('负载正常');
    await expect(replay.getByTestId('sandbox-ask-scenarios')).toHaveCount(0);
    expect(readFileSync(file, 'utf8')).toEqual(text);
  } finally {
    await unmockAll(page);
    await cleanupTempVault(vault);
  }
});
