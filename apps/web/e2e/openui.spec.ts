/**
 * @area chat
 * @priority P1
 */
import { test, expect, type Page } from '@playwright/test';
import { readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { cleanupTempVault, createTempVault, type TempVault } from './helpers/cleanup';
import { gotoHome, sendMessage } from './helpers/navigation';
import { mockChatRun, mockRewindResend, unmockAll } from './helpers/mock-sse';

const tour = [
  'root = Col([Title("开放日"), switcher, route, check, Text($done ? "已核查" : "待核查"), src])',
  '$day = "晴天"',
  '$done = false',
  'switcher = SegmentedControl($day, ["晴天","雨天"], true)',
  'route = Text($day == "晴天" ? "从南门出发" : "东门集合")',
  'check = Checkbox($done, "清点人数", true)',
  'src = Source("test.md")',
].join('\n');
const cards = 'root = Col([Title("观鸟"),Grid([Flashcard("浅水慢步","白鹭","点击翻面"),Flashcard("低枝俯冲","翠鸟","点击翻面")],2,180),Source("test.md")])';
const stages = 'root = Col([Title("套印"), Slider($p, 1, 3, 1, "步骤"), Text($p == 1 ? "灰色" : $p == 2 ? "靛蓝" : "橙红"), Source("test.md")])\n$p = 1';
const fence = (code: string) => ['```openui', code, '```'].join('\n');

let vault: TempVault;
test.beforeEach(async ({ page }) => {
  vault = await createTempVault('openui');
  await page.route('**/api/conversations/test-conv-1', route =>
    route.fulfill({ json: { id: 'test-conv-1', vaultId: vault.id, createdAt: 0, updatedAt: 0 } }));
  await page.addInitScript(id => {
    localStorage.setItem('molio.activeVaultId', id);
  }, vault.id);
});
test.afterEach(async ({ page }) => {
  await unmockAll(page);
  await cleanupTempVault(vault);
});

async function ask(page: Page, answer: string, panel = false) {
  await mockChatRun(page, { script: [
    { type: 'status', label: 'running' },
    { type: 'text_delta', delta: answer },
    { type: 'turn_end', stopReason: 'end_turn' },
    // 这段模拟只返回一轮。标记进程结束，避免浏览器重连后重复投递整段回答。
    { type: 'status', label: 'completed' },
  ] });
  if (panel) {
    await page.goto('/knowledge?vault=' + vault.id);
    await page.getByTestId('kb-btn-ask-tab').click();
  } else await gotoHome(page);
  await sendMessage(page, '把资料做成互动导览');
}

test('OpenUI composes native switches and checkboxes locally, saves and replays the chosen values', async ({ page }) => {
  const first = page.waitForRequest(r => r.method() === 'POST' && r.url().endsWith('/api/runs'));
  await ask(page, '试试两种天气。\n\n' + fence(tour), true);
  expect((await first).postDataJSON().openUIVersion).toBe(2);
  const card = page.getByTestId('openui-card');
  await expect(card).toBeVisible({ timeout: 15000 });
  await expect(page.getByTestId('user-message')).not.toContainText('OpenUI');
  // The host's generic button padding must not stretch OpenUI's checkbox.
  const check = await card.getByRole('checkbox').boundingBox();
  expect(check?.width).toEqual(check?.height);
  const oldFiles = readdirSync(vault.path);
  await card.getByRole('checkbox').click();
  await card.getByText('雨天', { exact: true }).click();
  await expect(card).toContainText('东门集合');
  await expect(card).toContainText('已核查');
  await expect(page.getByTestId('user-message')).toHaveCount(1);
  expect(readdirSync(vault.path)).toEqual(oldFiles);
  await page.getByTestId('kb-chat-fullscreen').click();
  await expect(page.getByTestId('home-minimize-btn')).toBeVisible();
  await expect(card.getByRole('checkbox')).toBeChecked();
  await expect(card).toContainText('东门集合');
  const save = card.getByTestId('sandbox-save-trial');
  await save.click();
  await expect(save).toHaveAttribute('title', /[.]md$/);
  const path = join(vault.path, (await save.getAttribute('title'))!);
  const contents = readFileSync(path, 'utf8');
  expect(contents).toContain('☑ 清点人数');
  expect(contents).toContain('雨天');
  expect(contents).not.toContain('SegmentedControl');
  await save.click();
  const replay = page.getByTestId('openui-replay');
  await expect(replay).toContainText('东门集合');
  await expect(replay.getByRole('checkbox')).toBeChecked();
  await replay.getByRole('checkbox').click();
  await expect(replay).toContainText('待核查');
  await replay.getByTestId('openui-reset').click();
  await expect(replay).toContainText('已核查');
  expect(readFileSync(path, 'utf8')).toBe(contents);
  await replay.getByTestId('sandbox-source').click();
  await expect(page.locator('.kb-content-area').first()).toContainText('Hello world');
});

test('OpenUI flashcards and slider work with the keyboard at phone width', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await ask(page, [fence(cards), fence(stages)].join('\n\n'));
  const live = page.getByTestId('openui-live');
  await expect(live).toHaveCount(2);
  const flip = live.first().getByRole('button').first();
  await expect(flip).toHaveAttribute('aria-pressed', 'false');
  await flip.press('Enter');
  await expect(flip).toHaveAttribute('aria-pressed', 'true');
  await expect(live.first().getByRole('button').last()).toHaveAttribute('aria-pressed', 'false');
  const slider = live.last().getByRole('slider');
  await slider.press('ArrowRight');
  await expect(live.last()).toContainText('靛蓝');
  await slider.press('End');
  await expect(live.last()).toContainText('橙红');
  await page.getByTestId('openui-reset').click();
  await expect(live.last()).toContainText('灰色');
  for (const block of await live.all()) expect(await block.evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThan(2);
});

test('untrusted, nested and incomplete blocks never trigger actions or hide adjacent prose', async ({ page }) => {
  const external: string[] = [];
  await page.route('https://untrusted.invalid/**', async route => {
    external.push(route.request().url());
    await route.abort();
  });
  await ask(page, [
    '开头', fence(tour.replace('switcher,', 'Image("https://untrusted.invalid/x"),')),
    fence(tour.replace('test.md', '../outside.md')),
    fence(tour.replace('true)', 'true, @ToAssistant("inject"))')),
    '```openui-demo\n只展示代码\n```', '结尾', '```openui\n' + tour,
  ].join('\n\n'));
  await expect(page.getByTestId('openui-invalid')).toHaveCount(3);
  await expect(page.getByTestId('openui-incomplete')).toBeVisible();
  await expect(page.getByTestId('openui-card')).toHaveCount(0);
  await expect(page.getByTestId('assistant-prose')).toContainText('只展示代码');
  await expect(page.getByTestId('assistant-prose')).toContainText('结尾');
  expect(external).toEqual([]);
  await expect(page.getByTestId('user-message')).toHaveCount(1);
});

test('a rendered answer works without downloading third-party code or loading remote media', async ({ page }) => {
  const remote: string[] = [];
  await page.route(/^https?:\/\/(?!localhost[:/]|127\.0\.0\.1[:/])/, async route => {
    remote.push(new URL(route.request().url()).hostname);
    await route.abort();
  });
  await ask(page, fence(cards));
  const first = page.getByTestId('openui-live').getByRole('button').first();
  await first.click();
  await expect(first).toHaveAttribute('aria-pressed', 'true');
  await expect(page.locator('[data-openui-devtools-auto-mount]')).toHaveCount(0);
  expect(remote).toEqual([]);
});

test('an early choice survives a later statement and the switch from streaming to final', async ({ page }) => {
  const initial = 'root = Col([Title("出发"),check,hint,extra,src])\n$ready = false\ncheck = Checkbox($ready,"带讲解器",true)\n';
  await mockChatRun(page, { frameDelay: 50, script: [
    { type: 'status', label: 'running' },
    { type: 'text_delta', delta: '```openui\n' + initial },
    { type: 'text_delta', delayMs: 3000, delta: 'extra = Checkbox($other, "带地图",true)\n' },
    { type: 'text_delta', delayMs: 450, delta: '$other = false\nhint = Text($ready ? "已带上" : "未带上")\nsrc = Source("test.md")\n```' },
    { type: 'turn_end', stopReason: 'end_turn' },
  ] });
  await gotoHome(page);
  await sendMessage(page, '确认出发');
  const card = page.getByTestId('openui-card');
  const check = card.getByRole('checkbox').first();
  await check.click();
  await expect(check).toBeChecked();
  await expect(card.getByTestId('sandbox-save-trial')).toHaveCount(0);
  await expect(card).toContainText('已带上', { timeout: 6000 });
  await expect(card.getByTestId('sandbox-save-trial')).toBeEnabled();
  await expect(check).toBeChecked();
  await expect(page.getByTestId('user-message')).toHaveCount(1);
  await expect(page.getByText(/root = Col/)).toHaveCount(0);
});

test('message copy preserves the original block without silently exporting current choices', async ({ page }) => {
  await page.addInitScript(() => Object.defineProperty(navigator, 'clipboard', {
    configurable: true, value: { writeText: async (s: string) => { (window as any).__copied = s; } },
  }));
  const original = '导览\n\n' + fence(tour);
  await ask(page, original);
  await page.getByTestId('openui-live').getByRole('checkbox').click();
  const message = page.getByTestId('assistant-message');
  await message.hover();
  await message.getByTestId('msg-copy-btn').click();
  expect(await page.evaluate(() => (window as any).__copied)).toBe(original);
});

test('a plain answer shows fractions and boxed results but copies the original TeX', async ({ page }) => {
  await page.addInitScript(() => Object.defineProperty(navigator, 'clipboard', {
    configurable: true, value: { writeText: async (s: string) => { (window as any).__copied = s; } },
  }));
  const formula = '\\(y=\\frac{6}{2}=\\boxed{3}\\)';
  const original = '代入得 ' + formula + '。\n\n`' + formula + '`';
  await ask(page, original);
  const answer = page.getByTestId('assistant-prose');
  await expect(answer).toContainText('代入得 y=6/2=3。');
  await expect(answer.getByTestId('chat-math')).toHaveCount(0);
  await expect(answer.locator('code')).toHaveText(formula);
  const message = page.getByTestId('assistant-message');
  await message.hover();
  await message.getByTestId('msg-copy-btn').click();
  expect(await page.evaluate(() => (window as any).__copied)).toBe(original);
});

test('complex algebra in chat uses local MathJax only for supported prose', async ({ page }) => {
  const formula = '\\[\ny=\\underbrace{\\left(x+\\frac b2\\right)^2}_{最小值为\\,0}\n'
    + '+\\underbrace{4-\\frac{b^2}{4}}_{最低点的高度}\n\\]';
  const unsupported = '\\(\\href{javascript:alert(1)}{x}\\)';
  const adjacent = '\\(\\frac{1}{2}\\frac{2}{3}\\)';
  await ask(page, [formula, adjacent, unsupported, '\\(\\require{color}\\)', '`\\(\\sqrt{2}\\)`'].join('\n\n'));
  const answer = page.getByTestId('assistant-prose');
  const math = answer.getByTestId('chat-math');
  await expect(math).toHaveCount(2);
  const svg = math.locator(':scope > svg');
  await expect(svg).toHaveCount(2);
  await expect(svg.last().locator('[data-mml-node="mfrac"]')).toHaveCount(2);
  await expect(math.locator('math, mjx-assistive-mml')).toHaveCount(0);
  await expect(svg.locator('use').first()).toBeVisible();
  await expect(svg.locator('[data-mjx-error], a, script, foreignObject')).toHaveCount(0);
  await expect(answer).not.toContainText('\\underbrace');
  await expect(answer).toContainText(unsupported);
  await expect(answer).toContainText('\\require{color}');
  await expect(answer.locator('code')).toHaveText('\\(\\sqrt{2}\\)');
});

test('a failed formula leaves readable source and does not interrupt the interactive card', async ({ page }) => {
  await page.addInitScript(() => {
    (window as any).MathJax = {
      texReset() {},
      tex2svg() { document.body.dataset.mathAttempt = '1'; throw new Error('unavailable'); },
    };
  });
  const raw = '\\(\\sqrt{2}\\)';
  await ask(page, raw + '\n\n' + fence(tour));
  await expect(page.locator('body')).toHaveAttribute('data-math-attempt', '1');
  await expect(page.getByTestId('assistant-prose')).toContainText(raw);
  const checkbox = page.getByTestId('openui-live').getByRole('checkbox');
  await checkbox.click();
  await expect(checkbox).toBeChecked();
});

test('a static comparison after opting out renders the approximation sign in prose only', async ({ page }) => {
  await page.goto('/settings');
  await page.getByTestId('dynamic-interaction-off').click();
  const expression = '\\(x\\approx2.414\\)';
  await ask(page, '两点在 ' + expression + ' 处重合。\n\n`' + expression + '`', true);
  const answer = page.getByTestId('assistant-prose');
  await expect(answer).toContainText('两点在 x≈2.414 处重合。');
  await expect(answer.locator('code')).toHaveText(expression);
});

test('disabling dynamic interaction keeps the original under a disclosure and does not load the SDK', async ({ page }) => {
  // The former development-only opt-in cannot override an explicit choice.
  await page.addInitScript(() => sessionStorage.setItem('molio.openui', '1'));
  const renderer: string[] = [];
  page.on('request', request => {
    if (/OpenUICard[.-]|openuidev/.test(request.url())) renderer.push(request.url());
  });
  await page.goto('/settings');
  await page.getByTestId('dynamic-interaction-off').click();
  const first = page.waitForRequest(r => r.method() === 'POST' && r.url().endsWith('/api/runs'));
  await ask(page, '导览原文\n\n' + fence(cards));
  expect((await first).postDataJSON().openUIVersion).toBe(0);
  await expect(page.getByTestId('assistant-prose')).toContainText('导览原文');
  const disabled = page.getByTestId('openui-disabled');
  await expect(disabled).toBeVisible();
  await expect(disabled.locator('pre')).toBeHidden();
  await disabled.locator('summary').click();
  await expect(disabled.locator('pre')).toContainText(cards);
  await expect(page.getByTestId('openui-card')).toHaveCount(0);
  expect(renderer).toEqual([]);
});

// A real Codex KB answer from two fictional documents. Exercise composition,
// including controls that keep their own local view state (Flashcard).
test('one answer can combine two sources, route, checklist, and independent review cards', async ({ page }) => {
  const program = `root = Col([Title("周六开放日 · 观鸟带队"), route, checklist, review, Source("wiki/开放日.md"), Source("wiki/观鸟手记.md")])
route = Card([Title("天气与路线"), weather, itinerary, reminder], "soft")
$weather = "晴天"
weather = SegmentedControl($weather, ["晴天","雨天"], true)
itinerary = Text($weather == "晴天" ? "南门出发 → 天台菜园 → 操场观测站" : "东门入校 → 标本室 → 一楼报告厅")
reminder = Caption($weather == "晴天" ? "天台限流，讲解员要提醒大家分批上楼。" : "由门岗分发雨伞袋。")
checklist = Card([Title("出发前核对"), Caption("晴雨天均需完成"), count, device, contact, Divider(), progress], "soft")
$count = false
$device = false
$contact = false
count = Checkbox($count,"清点人数",true)
device = Checkbox($device,"领取讲解器",true)
contact = Checkbox($contact,"核对紧急联系人",true)
progress = Text("已完成 " + (($count ? 1 : 0) + ($device ? 1 : 0) + ($contact ? 1 : 0)) + "/3")
review = Col([Title("观鸟复习 · 猜猜我是谁"), Caption("根据栖息处和动作辨认鸟类，先猜再翻面。"), birds])
birds = Grid([birdA, birdB, birdC], 3, 180)
birdA = Flashcard("常在浅水慢步，忽然伸颈啄鱼。","白鹭","点击查看鸟名")
birdB = Flashcard("停在低枝，发现猎物就直冲水面。","翠鸟","点击查看鸟名")
birdC = Flashcard("在浮叶间穿行，尾巴向上翘起。","黑水鸡","点击查看鸟名")`;
  await ask(page, fence(program));
  const panel = page.getByTestId('openui-live');
  const check = panel.getByRole('checkbox').nth(1);
  const fronts = panel.getByRole('button');
  await expect(fronts).toHaveCount(3);
  await expect(page.getByTestId('sandbox-source')).toHaveCount(2);
  await fronts.first().click();
  await check.click();
  await panel.getByRole('radio').last().click();
  await expect(panel).toContainText('东门');
  await expect(panel).toContainText('1/3');
  await expect(check).toBeChecked();
  await expect(fronts.first()).toHaveAttribute('aria-pressed', 'true');
  await expect(fronts.last()).toHaveAttribute('aria-pressed', 'false');
  await expect(page.getByTestId('user-message')).toHaveCount(1);
  await page.getByTestId('openui-reset').click();
  await expect(panel).toContainText('南门');
  await expect(panel).toContainText('0/3');
  await expect(check).not.toBeChecked();
  await expect(fronts.first()).toHaveAttribute('aria-pressed', 'false');
});

test('an available renderer does not hold back the first controls behind the loading indicator', async ({ page }) => {
  await mockChatRun(page, { script: [
    { type: 'status', label: 'running' },
    { type: 'text_delta', delta: fence(tour) },
    { type: 'turn_end', stopReason: 'end_turn' },
  ] });
  await gotoHome(page);
  // Isolate rendering latency from Vite's variable development transform time.
  // Preload just this test's module with the inspector disabled.
  await page.evaluate(async () => {
    Reflect.set(globalThis, Symbol.for('openui.devtools.autoMount'), true);
    const module = '/src/components/openui/OpenUICard.tsx';
    await import(module);
    const sample = new Promise<boolean>(resolve => {
      const loaded = () => !!document.querySelector('[data-testid="openui-live"] [role="checkbox"]');
      const observer = new MutationObserver(async () => {
        if (!loaded() && !document.querySelector('[data-testid="openui-loading"]')) return;
        observer.disconnect();
        for (let i = 0; i < 6 && !loaded(); i++) await new Promise(requestAnimationFrame);
        resolve(loaded());
      });
      observer.observe(document, { childList: true, subtree: true });
    });
    Reflect.set(window, 'firstCardReady', sample);
  });
  await sendMessage(page, '按天气切换出发路线');
  expect(await page.evaluate(() => Reflect.get(window, 'firstCardReady'))).toBe(true);
  await page.getByTestId('openui-live').getByRole('checkbox').check();
  await expect(page.getByTestId('openui-live')).toContainText('已核查');
});

// One numeric rule plus one set of independent OpenUI controls.
const deliveryCalculation = (withPlot: boolean) => [
  '```rule-sandbox',
  JSON.stringify({
    version: 1, kind: 'rule-sandbox', template: 'calculation', title: '交期试算',
    layout: withPlot ? { order: ['controls', 'compare', 'result', 'plot', 'formula'], axis: 'days', values: [4, 5, 6] } : undefined,
    params: [{ id: 'days', label: '交期', min: 1, max: 12, step: 1, value: 4, unit: '天' }],
    steps: [
      { id: 'demand', label: '需求量', op: 'mul', args: [30, 'days'], unit: '件' },
      { id: 'point', label: '补货点', op: 'add', args: ['demand', 30], unit: '件',
        condition: { op: '>=', value: 180, yes: '需要复核', no: '无需复核' } },
    ],
    sources: [{ path: 'test.md' }],
  }),
  '```',
].join('\n');
const calculation = deliveryCalculation(false);
const calculationWithPlot = deliveryCalculation(true);
const tasks = [
  'root = Col([Calculation(), Title("跟进清单"), Text($result + ($contact ? " · 已联系" : " · 待联系")), stock, contact, Source("test.md")])',
  '$result = ""', '$stock = true', '$contact = false',
  'stock = Checkbox($stock,"核对库存",true)', 'contact = Checkbox($contact,"联系采购",true)',
].join('\n');

test('one calculated result, a preserved checklist, one question and one restorable note', async ({ page }) => {
  await ask(page, calculation + '\n\n' + fence(tasks), true);
  const live = page.getByTestId('openui-live');
  await expect(live).toHaveCount(1);
  const rule = page.getByTestId('sandbox-card');
  const row = live.getByTestId('sandbox-result').filter({ has: page.getByTestId('sandbox-condition') });
  const boxes = live.getByRole('checkbox');
  async function current(days: number, expected: string, verdict: string) {
    await expect(live.getByTestId('sandbox-input')).toHaveValue(String(days));
    await expect(live.getByTestId('sandbox-handle')).toHaveAttribute('aria-valuenow', String(days));
    await expect(row.getByTestId('sandbox-output')).toHaveText(expected);
    await expect(row.getByTestId('sandbox-condition')).toHaveText(verdict);
    // The SDK's own text expression combines the engine output with a local field.
    await expect(live).toContainText(expected + ' · ' + verdict + ' · 待联系');
    await expect(boxes).toHaveCount(2);
    await expect(boxes.first()).toBeChecked();
    await expect(boxes.last()).not.toBeChecked();
  }
  await current(4, '150件', '无需复核');
  await expect(rule.getByTestId('sandbox-predict')).toHaveCount(0);
  await page.getByTestId('kb-chat-fullscreen').click();
  await expect(page.getByTestId('home-minimize-btn')).toBeVisible();
  await expect(rule).toHaveCount(1);
  await expect(rule.getByTestId('sandbox-save-trial')).toHaveCount(1);
  await expect(page.getByTestId('openui-ask')).toHaveCount(0);
  await expect(rule.getByTestId('sandbox-source')).toHaveCount(1);
  const handle = live.getByTestId('sandbox-handle');
  for (const [day, amount, condition] of [[5, '180件', '需要复核'], [6, '210件', '需要复核'], [4, '150件', '无需复核']] as const) {
    await handle.evaluate(e => e.scrollIntoView({ block: 'center', behavior: 'instant' }));
    await handle.hover({ trial: true });
    const h = (await handle.boundingBox())!, axis = (await live.getByTestId('sandbox-axis').boundingBox())!;
    await page.mouse.move(h.x + h.width / 2, h.y + h.height / 2);
    await page.mouse.down();
    await page.mouse.move(axis.x + (day - 1) / 11 * axis.width, axis.y + axis.height / 2, { steps: 10 });
    await page.mouse.up();
    await current(day, amount, condition);
  }
  const input = live.getByTestId('sandbox-input');
  await input.fill('5');
  await input.press('Enter');
  await current(5, '180件', '需要复核');
  const askButton = rule.getByTestId('sandbox-ask');
  const prompt = await askButton.getAttribute('title');
  for (const text of ['5天', '180件', '需要复核', '☑ 核对库存', '☐ 联系采购']) expect(prompt).toContain(text);
  await expect(page.getByTestId('user-message')).toHaveCount(1);
  const save = rule.getByTestId('sandbox-save-trial');
  await save.click();
  await expect(save).toHaveAttribute('title', /[.]md$/);
  const path = join(vault.path, (await save.getAttribute('title'))!);
  const note = readFileSync(path, 'utf8');
  for (const text of ['5天', '180件', '需要复核', '☑ 核对库存', '☐ 联系采购']) expect(note).toContain(text);
  await boxes.last().click();
  await expect(askButton).toHaveAttribute('title', /☑ 联系采购/);
  await handle.press('ArrowRight');
  await expect(live).toContainText('210件 · 需要复核 · 已联系');
  await handle.press('ArrowLeft');
  await expect(live).toContainText('180件 · 需要复核 · 已联系');
  await expect(save).not.toHaveAttribute('title', /[.]md$/);
  await boxes.last().click();
  await expect(save).toHaveAttribute('title', /[.]md$/);
  await save.click();
  const replay = page.getByTestId('sandbox-replay');
  await expect(replay.getByTestId('sandbox-input')).toHaveValue('5');
  await expect(replay.getByTestId('sandbox-condition')).toHaveText('需要复核');
  await expect(replay.getByRole('checkbox').first()).toBeChecked();
  await expect(replay.getByRole('checkbox').last()).not.toBeChecked();
  await replay.getByRole('checkbox').last().click();
  await replay.getByTestId('sandbox-handle').press('ArrowLeft');
  await expect(replay.getByTestId('sandbox-condition')).toHaveText('无需复核');
  await expect(replay).toContainText('150件 · 无需复核 · 已联系');
  await replay.getByTestId('sandbox-restore').click();
  await expect(replay.getByTestId('sandbox-input')).toHaveValue('5');
  await expect(replay.getByRole('checkbox').last()).not.toBeChecked();
  await expect(replay).toContainText('180件 · 需要复核 · 待联系');
  await expect(replay.getByTestId('source-status')).toHaveAttribute('data-status', 'unconfirmed');
  expect(readFileSync(path, 'utf8')).toBe(note);
  await page.goto('/settings');
  await page.getByTestId('dynamic-interaction-off').click();
  await page.goto('/knowledge?vault=' + vault.id + '&file=' + encodeURIComponent(path.slice(vault.path.length + 1)));
  const reader = page.locator('.kb-content-area').first();
  await expect(reader).toContainText('180件');
  await expect(reader).toContainText('☑ 核对库存 · ☐ 联系采购');
  await expect(reader).not.toContainText('molio-openui-calculation-v1');
  await expect(page.getByTestId('sandbox-replay')).toHaveCount(0);
  expect(readFileSync(path, 'utf8')).toBe(note);
});

test('independent panels never join by coincidence and an unmatched slot preserves the calculation', async ({ page }) => {
  await ask(page, calculation + '\n\n' + fence(tasks.replace('Calculation(), ', '').replace('跟进清单', 'Calculation()')));
  await expect(page.getByTestId('sandbox-save-trial')).toHaveCount(2);
  await expect(page.getByTestId('openui-live').getByTestId('sandbox-input')).toHaveCount(0);
});
test('mismatched source cannot claim a calculation, but the working rule remains available', async ({ page }) => {
  await ask(page, calculation + '\n\n' + fence(tasks.replace('test.md', 'missing.md')));
  await expect(page.getByTestId('openui-invalid')).toHaveCount(1);
  await expect(page.getByTestId('sandbox-card')).toHaveCount(1);
  await expect(page.getByTestId('openui-live')).toHaveCount(0);
  await page.getByTestId('sandbox-handle').press('ArrowRight');
  await expect(page.getByTestId('sandbox-condition')).toHaveText('需要复核');
});

test('check citations against this answer’s successful reads and keep original material on failures', async ({ page }) => {
  const invented = tour.replace('test.md', 'wiki/unread.md');
  const rejected = tour.replace('test.md', 'wiki/failed.md');
  const invalid = tour.replace('switcher,', 'Unknown("unavailable"),');
  const partial = tour.replace('test.md', 'second.md');
  writeFileSync(join(vault.path, 'second.md'), '# Document\nOnly in the second file.');
  const lookups: string[] = [];
  page.on('request', r => { if (r.url().includes('/files/')) lookups.push(r.url()); });
  await mockChatRun(page, { script: [
    { type: 'status', label: 'running' },
    { type: 'tool_use', id: 'ok', name: 'Read', input: { file_path: vault.path + '/test.md' } },
    { type: 'tool_result', toolUseId: 'ok', content: 'Hello world', isError: false },
    { type: 'tool_use', id: 'failed', name: 'Read', input: { file_path: 'wiki/failed.md' } },
    { type: 'tool_result', toolUseId: 'failed', content: 'Not found', isError: true },
    { type: 'tool_use', id: 'partial', name: 'Bash', input: { command: 'cat test.md second.md' } },
    { type: 'tool_result', toolUseId: 'partial', content: '# Test\nHello world\n' },
    { type: 'text_delta', delta: [tour, invented, rejected, partial, invalid].map(fence).join('\n\n') },
    { type: 'turn_end', stopReason: 'end_turn' },
  ] });
  await gotoHome(page);
  await sendMessage(page, '按资料列出事项');
  const card = page.getByTestId('openui-card');
  await expect(card).toHaveCount(4);
  await expect(card.nth(0).getByTestId('source-status')).toHaveAttribute('data-status', 'read');
  for (const n of [1, 2, 3]) {
    await expect(card.nth(n).getByTestId('source-status')).toHaveAttribute('data-status', 'unconfirmed');
    await expect(card.nth(n).getByTestId('source-status')).toHaveText('待核实');
  }
  const fallback = page.getByTestId('openui-invalid');
  await expect(fallback.locator('pre')).not.toBeVisible();
  const file = fallback.getByTestId('sandbox-source').first();
  await expect(file).toHaveAttribute('data-file-path', 'test.md');
  await expect(fallback.getByTestId('source-status').last()).toHaveAttribute('data-status', 'unconfirmed');
  expect(lookups.some(url => /unread|failed/.test(url))).toBe(false);
  await file.click();
  await expect(page.locator('.kb-content-area').first()).toContainText('Hello world');
});

test('a standalone card verifies partial plain-text excerpts without treating the entire file as read', async ({ page }) => {
  writeFileSync(join(vault.path, 'guide.txt'), '第一段\n从南门出发\n另一段未读到的文字');
  const source = (quote?: string) => fence(tour.replace('Source("test.md")',
    `Source("guide.txt"${quote ? ', ' + JSON.stringify(quote) : ''})`));
  await mockChatRun(page, { script: [
    { type: 'status', label: 'running' },
    { type: 'tool_use', id: 'part', name: 'Bash', input: { command: "sed -n '2p' guide.txt" } },
    { type: 'tool_result', toolUseId: 'part', content: '从南门出发' },
    { type: 'text_delta', delta: [source('从南门出发'), source('另一段未读到的文字'), source()].join('\n\n') },
    { type: 'turn_end', stopReason: 'end_turn' },
  ] });
  await gotoHome(page);
  await sendMessage(page, '逐条核对');
  const cards = page.getByTestId('openui-card');
  await expect(cards).toHaveCount(3, { timeout: 12000 });
  await expect(cards.first().getByTestId('source-status')).toHaveAttribute('data-status', 'quoted');
  await cards.first().getByTestId('sandbox-quote-toggle').click();
  await expect(cards.first().getByTestId('sandbox-quote')).toHaveText('从南门出发');
  for (const i of [1, 2]) await expect(cards.nth(i).getByTestId('source-status')).toHaveAttribute('data-status', 'unconfirmed');
});

test('an invented quotation is never confirmed by a matching path', async ({ page }) => {
  const cb = calculation.replace('"path":"test.md"', '"path":"test.md","quote":"invented quotation"');
  await mockChatRun(page, { script: [
    { type: 'status', label: 'running' },
    { type: 'tool_use', id: 'single', name: 'Bash', input: { command: 'cat ./test.md' } },
    { type: 'tool_result', toolUseId: 'single', content: 'Hello world' },
    { type: 'text_delta', delta: cb + '\n' + fence(tasks) },
    { type: 'turn_end', stopReason: 'end_turn' },
  ] });
  await gotoHome(page);
  await sendMessage(page, '试算并记下进度');
  const rule = page.getByTestId('sandbox-card');
  await expect(rule.getByTestId('source-status')).toHaveAttribute('data-status', 'unconfirmed');
  await expect(rule.getByTestId('sandbox-source')).toHaveCount(1);
  await expect(rule.getByTestId('sandbox-input')).toHaveValue('4');
});

test('alternate parameter controls update the same SDK state and a non-default snapshot at phone width', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await ask(page, calculationWithPlot + '\n' + fence(tasks));
  const preference = await page.evaluate(() => localStorage.getItem('molio.kb.filePanelCollapsed'));
  const live = page.getByTestId('openui-shared');
  await live.getByRole('checkbox').last().click();
  await live.getByTestId('sandbox-input').fill('6');
  await live.getByTestId('sandbox-input').press('Enter');
  await expect(live.getByTestId('sandbox-choice').last()).toHaveAttribute('aria-pressed', 'true');
  await live.getByTestId('sandbox-handle').press('ArrowLeft');
  await expect(live.getByTestId('sandbox-trend-axis')).toHaveAttribute('aria-valuenow', '5');
  await live.getByTestId('sandbox-choice').last().click();
  await expect(live).toContainText('210件 · 需要复核 · 已联系');
  await live.getByTestId('sandbox-trend-axis').press('ArrowLeft');
  await expect(live.getByTestId('sandbox-input')).toHaveValue('5');
  await expect(live).toContainText('180件 · 需要复核 · 已联系');
  expect(await live.evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThan(2);
  const save = page.getByTestId('sandbox-save-trial');
  await save.click();
  await expect(save).toHaveAttribute('title', /[.]md$/);
  const path = join(vault.path, (await save.getAttribute('title'))!);
  const note = readFileSync(path, 'utf8');
  expect(note).toContain('☑ 核对库存 · ☑ 联系采购');
  await save.click();
  const replay = page.getByTestId('sandbox-replay');
  // An explicit save/reopen on a narrow screen must not hide the experiment behind the dock.
  await expect(page.getByTestId('kb-chat-panel')).toBeHidden();
  await expect(page.getByTestId('kb-btn-panel-expand')).toBeVisible();
  expect(await page.evaluate(() => localStorage.getItem('molio.kb.filePanelCollapsed'))).toBe(preference);
  await expect(replay.getByRole('checkbox', { checked: true })).toHaveCount(2);
  await expect(replay).toContainText('180件 · 需要复核 · 已联系');
  await replay.getByTestId('sandbox-reset').click();
  await expect(replay).toContainText('150件 · 无需复核 · 待联系');
  await replay.getByTestId('sandbox-restore').click();
  await expect(replay).toContainText('180件 · 需要复核 · 已联系');
  expect(readFileSync(path, 'utf8')).toBe(note);
  await page.setViewportSize({ width: 1360, height: 920 });
  if (preference !== '1') await expect(page.getByTestId('kb-btn-panel-expand')).toBeHidden();
});

test('a real follow-up click keeps the active day, edited checklist and saved note across chat views', async ({ page }) => {
  await mockChatRun(page, { frameDelay: 50, script: [
    { type: 'status', label: 'running' },
    { type: 'text_delta', delta: calculationWithPlot + '\n' + fence(tasks) },
    { type: 'turn_end', stopReason: 'end_turn' },
  ], secondTurnScripts: [[
    { type: 'status', label: 'running' },
    { type: 'text_delta', delta: '按当前条件，需要复核。' },
    { type: 'turn_end', stopReason: 'end_turn' },
  ]] });
  await page.goto('/knowledge?vault=' + vault.id);
  await page.getByTestId('kb-btn-ask-tab').click();
  await sendMessage(page, '帮我试算，同时记住勾选。');
  const rule = page.getByTestId('sandbox-card');
  await expect(rule).toBeVisible();
  await page.getByTestId('kb-chat-fullscreen').click();
  await expect(page.getByTestId('home-minimize-btn')).toBeVisible();
  await rule.getByTestId('sandbox-handle').press('ArrowRight');
  await rule.getByRole('checkbox').last().click();
  const save = rule.getByTestId('sandbox-save-trial');
  await save.click();
  await expect(save).toHaveAttribute('title', /[.]md$/);
  const file = (await save.getAttribute('title'))!;
  const assertSaved = async () => {
    await expect(rule.getByTestId('sandbox-input')).toHaveValue('5');
    await expect(rule.getByTestId('sandbox-handle')).toHaveAttribute('aria-valuenow', '5');
    await expect(rule.getByRole('checkbox', { checked: true })).toHaveCount(2);
    await expect(rule.getByTestId('openui-live')).toContainText('180件 · 需要复核 · 已联系');
    await expect(save).toHaveAttribute('title', file);
  };
  await rule.getByTestId('sandbox-ask').click();
  await expect(page.getByTestId('user-message').last()).toContainText('180件');
  await expect(page.getByTestId('user-message').last()).toContainText('☑ 联系采购');
  await expect(page.getByTestId('assistant-message').nth(1)).toContainText('按当前条件');
  await assertSaved();
  await page.getByTestId('home-minimize-btn').click();
  await expect(page.getByTestId('kb-chat-fullscreen')).toBeVisible();
  await assertSaved();
  const previous = rule.getByTestId('sandbox-open-saved');
  await expect(previous).toHaveCount(0);
  await rule.getByTestId('sandbox-handle').press('ArrowLeft');
  await rule.getByTestId('sandbox-handle').press('ArrowLeft');
  await expect(rule.getByTestId('sandbox-input')).toHaveValue('3');
  await expect(save).not.toHaveAttribute('title', file);
  await expect(previous).toHaveAttribute('title', file);
  await previous.click();
  const replay = page.getByTestId('sandbox-replay');
  await expect(replay.getByTestId('sandbox-input')).toHaveValue('5');
  await expect(replay.getByRole('checkbox', { checked: true })).toHaveCount(2);
  await expect(replay.getByTestId('openui-live')).toContainText('180件 · 需要复核 · 已联系');
});

test('switching views during a write keeps a single pending save tied to its original inputs', async ({ page }) => {
  let resume!: () => void;
  const blocked = new Promise<void>(resolve => { resume = resolve; });
  let writes = 0;
  await page.route('**/api/knowledge/vaults/*/files/*', async route => {
    if (route.request().method() === 'POST') {
      writes++;
      await blocked;
    }
    await route.continue();
  });
  await ask(page, calculation + '\n' + fence(tasks), true);
  const rule = page.getByTestId('sandbox-card');
  const save = rule.getByTestId('sandbox-save-trial');
  await expect(save).toBeEnabled();
  await save.click();
  try {
    await expect.poll(() => writes).toBe(1);
    await page.getByTestId('kb-chat-fullscreen').click();
    await expect(page.getByTestId('home-minimize-btn')).toBeVisible();
    await expect(save).toBeDisabled();
    await rule.getByTestId('sandbox-handle').press('ArrowRight');
  } finally {
    resume();
  }
  await expect(save).toBeEnabled();
  await expect(rule.getByTestId('sandbox-input')).toHaveValue('5');
  const previous = rule.getByTestId('sandbox-open-saved');
  await expect(previous).toHaveAttribute('title', /[.]md$/);
  const file = (await previous.getAttribute('title'))!;
  await rule.getByTestId('sandbox-handle').press('ArrowLeft');
  await expect(previous).toHaveCount(0);
  await expect(save).toHaveAttribute('title', file);
  expect(writes).toBe(1);
});

test('a saved state-first Tabs answer switches all sections, keeps its index and uses the selected label in follow-ups', async ({ page }) => {
  // A previous runtime guessed a zero-based control name after a handoff.
  const code = [
    '$tab = 0',
    'root = Col([Title("三种函数"), Tabs($tab, ["一次函数","反比例函数","二次函数"]), Text("表达式：" + ($tab == 0 ? "y = kx + b" : ($tab == 1 ? "y = k/x" : "y = ax² + bx + c"))), Text($tab == 0 ? "直线" : ($tab == 1 ? "双曲线" : "抛物线，a>0 开口向上，a<0 开口向下")), Text("序号 " + ($tab + 1)), Source("test.md")])',
  ].join('\n');
  await ask(page, fence(code), true);
  const live = page.getByTestId('openui-live');
  await expect(live).toContainText('直线', { timeout: 15000 });
  const choices = live.getByRole('radio');
  await expect(choices).toHaveCount(3);
  await choices.nth(1).click();
  await expect(live).toContainText('y = k/x');
  await expect(live).toContainText('双曲线');
  await expect(live).toContainText('序号 2');
  await expect(live).not.toContainText('直线');
  await choices.nth(1).press('ArrowRight');
  await expect(live).toContainText('抛物线，a>0 开口向上，a<0 开口向下');
  await expect(live).toContainText('序号 3');
  await expect(choices.last()).toHaveAttribute('aria-checked', 'true');
  await expect(page.getByTestId('openui-ask')).toHaveAttribute('title', /二次函数/);
  await expect(page.getByTestId('user-message')).toHaveCount(1);
  const save = page.getByTestId('sandbox-save-trial');
  await save.click();
  await expect(save).toHaveAttribute('title', /[.]md$/);
  expect(readFileSync(join(vault.path, (await save.getAttribute('title'))!), 'utf8')).toContain('二次函数');
  await save.click();
  const replay = page.getByTestId('openui-replay');
  await expect(replay).toContainText('抛物线');
  await replay.getByRole('radio').first().click();
  await expect(replay).toContainText('直线');
  await replay.getByTestId('openui-reset').click();
  await expect(replay).toContainText('抛物线');
});

const graphSet = {
  version: 1, kind: 'rule-sandbox', template: 'calculation', title: '不同关系',
  sources: [{ path: 'test.md' }],
  params: [{ id: 'x', label: '位置', min: -4, max: 4, step: .5, value: 1 }],
  views: [
    { label: '正比', axis: 'x', params: [{ id: 'k', label: '倍数', min: -4, max: 4, value: 2, step: 1 }],
      steps: [{ id: 'y', label: '输出', op: 'mul', args: ['k', 'x'] }] },
    { label: '反比', axis: 'x', yRange: [-6, 6], params: [{ id: 'k', label: '系数', min: -4, max: 4, value: -3, step: 1 }],
      steps: [{ id: 'y', label: '输出', op: 'div', args: ['k', 'x'] }] },
  ],
};
const graphProgram = [
  'root = Col([Title("不同关系"), SegmentedControl($view, ["正比","反比"], true), Calculation(), Text($result), Text($view == "正比" ? ($k > 0 ? "直线上升" : "直线不升") : ($k > 0 ? "分支下降" : "分支不降")), Checkbox($done, "记录现象",true), Source("test.md")])',
  '$view = "正比"', '$result = ""', '$k = 0', '$done = false',
].join('\n');
const viewAnswer = (program = graphProgram, spec = graphSet) =>
  ['```rule-sandbox', JSON.stringify(spec), '```', fence(program)].join('\n');
test('OpenUI graph selection, shared cursor, private sliders, annotations and one joint save survive view changes', async ({ page }) => {
  await ask(page, viewAnswer(), true);
  const card = page.getByTestId('sandbox-views');
  await expect(card).toBeVisible({ timeout: 12000 });
  const radio = card.getByRole('radio');
  const curve = card.getByTestId('sandbox-curve');
  const input = card.getByTestId('sandbox-input');
  const axis = card.getByTestId('sandbox-trend-axis');
  const slider = card.getByTestId('sandbox-handle');
  await expect(radio).toHaveCount(2);
  await expect(input).toHaveCount(1);
  await expect(card).toContainText('直线上升');
  await expect(card).toContainText('输出 = 2');
  await expect(slider).toHaveAttribute('aria-valuenow', '2');
  const before = await curve.getAttribute('d');
  await input.fill('-2');
  await input.press('Enter');
  await expect(card).toContainText('直线不升');
  await expect(card).toContainText('输出 = -2');
  await expect(curve).not.toHaveAttribute('d', before!);
  await card.getByRole('checkbox').check();
  await radio.last().click();
  await expect(input).toHaveValue('-3');
  await expect(card).toContainText('分支不降');
  await expect(curve).toHaveAttribute('d', /M.+M/);
  await axis.press('ArrowRight');
  await axis.press('ArrowRight');
  await expect(axis).toHaveAttribute('aria-valuenow', '2');
  await expect(card).toContainText('输出 = -1.5');
  await radio.first().click();
  await expect(input).toHaveValue('-2');
  await expect(card).toContainText('输出 = -4');
  await expect(card.getByRole('checkbox')).toBeChecked();
  await page.getByTestId('kb-chat-fullscreen').click();
  await expect(card).toContainText('输出 = -4');
  await radio.last().click();
  await expect(input).toHaveValue('-3');
  await expect(card.getByTestId('sandbox-ask')).toHaveAttribute('title', /反比.*位置 = 2.*系数 = -3.*输出 = -1.5.*☑ 记录现象/);
  await expect(page.getByTestId('user-message')).toHaveCount(1);
  await page.getByTestId('home-minimize-btn').click();
  const save = card.getByTestId('sandbox-save-trial');
  await expect(save).toHaveCount(1);
  await save.click();
  await expect(save).toHaveAttribute('title', /[.]md$/);
  const file = join(vault.path, (await save.getAttribute('title'))!);
  const note = readFileSync(file, 'utf8');
  expect(note).toContain('输出 = -4');
  expect(note).toContain('输出 = -1.5');
  await save.click();
  const replay = page.getByTestId('sandbox-replay');
  await expect(replay.getByRole('radio').last()).toHaveAttribute('aria-checked', 'true');
  await expect(replay).toContainText('输出 = -1.5');
  await replay.getByRole('radio').first().click();
  await expect(replay).toContainText('输出 = -4');
  await replay.getByTestId('sandbox-reset').click();
  await expect(replay).toContainText('输出 = 2');
  await expect(replay.getByRole('checkbox')).not.toBeChecked();
  await replay.getByTestId('sandbox-restore').click();
  await expect(replay).toContainText('输出 = -1.5');
  await expect(replay.getByRole('checkbox')).toBeChecked();
  expect(readFileSync(file, 'utf8')).toBe(note);
});

test('a pointer drag updates all linked values on a phone and a pole never leaves the previous reading on screen', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 860 });
  await ask(page, viewAnswer());
  const card = page.getByTestId('sandbox-views');
  await expect(card).toBeVisible({ timeout: 15000 });
  const options = card.getByRole('radio');
  const save = card.getByTestId('sandbox-save-trial');
  const axis = card.getByTestId('sandbox-trend-axis');
  const rail = card.getByTestId('sandbox-axis');
  await options.last().click();
  const drag = async (control: typeof axis, from: number, to: number) => {
    await control.scrollIntoViewIfNeeded();
    const box = (await control.boundingBox())!;
    await page.mouse.move(box.x + from * box.width, box.y + box.height / 2);
    await page.mouse.down();
    await page.mouse.move(box.x + to * box.width, box.y + box.height / 2, { steps: 10 });
    await page.mouse.up();
  };
  await drag(axis, .625, .5);
  await expect(axis).toHaveAttribute('aria-valuenow', '0');
  await expect(card.getByTestId('sandbox-view-invalid')).toContainText('反比');
  await expect(axis).toHaveAttribute('aria-valuetext', '0 · —');
  await expect(card).toContainText('位置 = 0 · 输出 = 无法计算');
  await expect(save).toBeDisabled();
  await drag(axis, .5, .75);
  await drag(rail, .125, .75);
  await expect(card.getByTestId('sandbox-input')).toHaveValue('2');
  await expect(card).toContainText('分支下降');
  await expect(card).toContainText('输出 = 1');
  await expect(save).toBeEnabled();
  await expect(card.getByTestId('sandbox-view-invalid')).toHaveCount(0);
  await options.first().click();
  await expect(card).toContainText('输出 = 4');
  await expect(page.getByTestId('user-message')).toHaveCount(1);
  expect(await card.evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
});

test('a mismatched view binding cannot label a different graph or attach to a different source', async ({ page }) => {
  await ask(page, viewAnswer(graphProgram.replace('test.md', 'other.md')));
  await expect(page.getByTestId('openui-invalid')).toBeVisible({ timeout: 10000 });
  await expect(page.getByTestId('sandbox-views')).toHaveCount(0);
  await expect(page.getByTestId('sandbox-save-trial')).toHaveCount(0);
});

const inlineGraph = {
  ...graphSet,
  views: [
    { ...graphSet.views[0], note: { param: 'k', at: 0, below: '向右下降', equal: '水平线', above: '向右上升' } },
    { ...graphSet.views[1], note: '分母不能为零' },
  ],
};
const graphFence = (spec: unknown) => ['```rule-sandbox', JSON.stringify(spec), '```'].join('\n');

test('linked graphs accept unnamed intermediate products and keep source checks and readings interactive', async ({ page }) => {
  const spec = {
    ...graphSet, views: [graphSet.views[0], {
      label: '差距', axis: 'x', steps: [
        { id: 'a', op: 'mul', args: ['x', 60] },
        { id: 'b', op: 'mul', args: ['x', 180] },
        { id: 'd', op: 'sub', args: ['b', 'a'] },
      ],
    }],
  };
  await ask(page, '时间越久，两者相差越多。\n\n' + graphFence(spec), true);
  const card = page.getByTestId('sandbox-views');
  await expect(card).toBeVisible();
  await expect(page.getByTestId('assistant-prose')).not.toContainText('rule-sandbox');
  const reading = card.getByTestId('sandbox-view-readings').locator('dd').last();
  await expect(reading).toHaveText('差距 = 120');
  await card.getByTestId('sandbox-trend-axis').press('ArrowRight');
  await card.getByRole('radio').last().click();
  await expect(reading).toHaveText('差距 = 180');
  await expect(card.getByTestId('source-status')).toHaveAttribute('data-status', 'unconfirmed');
});

test('a numerical conflict is caught even when the quote matches and the crossing is not the starting point', async ({ page }) => {
  // Captured failure: text says the two outputs agree at 4, but the first
  // expression doubles the starting amount as well as the input.
  const quote = '甲箱起初有16升水，每分钟注入2升。乙箱起初没有水，每分钟注入6升。';
  writeFileSync(join(vault.path, 'test.md'), quote);
  const lead = '两箱在第4分钟时一样多（甲：16+2×4=24升，乙：6×4=24升）；第4分钟之前甲箱较多。';
  const spec = {
    ...graphSet, title: '两箱水量对照', sources: [{ path: 'test.md', quote }],
    params: [{ id: 't', label: '时间(分钟)', min: 0, max: 10, step: 1, value: 0 }],
    views: [
      { label: '甲箱', axis: 't', steps: [
        { id: 'jia', op: 'add', args: ['t', 16] }, { id: 'y', op: 'mul', args: ['jia', 2] },
      ] },
      { label: '乙箱', axis: 't', steps: [{ id: 'y', op: 'mul', args: ['t', 6] }] },
    ],
  };
  const finish = holdFrame(page);
  await mockChatRun(page, { frameDelay: 25, beforeFrame: seq => seq === 6 ? finish.promise : undefined, script: [
    { type: 'status', label: 'running' },
    { type: 'tool_use', id: 'r', name: 'Read', input: { file_path: 'test.md' } },
    { type: 'tool_result', toolUseId: 'r', content: quote },
    { type: 'text_delta', delta: lead, standalone: true },
    { type: 'text_delta', delta: '\n\n' + graphFence(spec), standalone: true },
    { type: 'turn_end', stopReason: 'end_turn' },
    { type: 'status', label: 'completed' },
  ] });
  await gotoHome(page);
  await sendMessage(page, '什么时候一样多？');
  const conflict = page.getByTestId('sandbox-conflict');
  await expect(conflict).toBeVisible({ timeout: 7000 });
  await expect(conflict).toContainText('甲箱 = 40');
  await expect(conflict).toContainText('乙箱 = 24');
  await expect(conflict.locator('dd').last()).toHaveText('16');
  await expect(conflict).toContainText('第4分钟');
  await expect(page.getByTestId('sandbox-views')).toHaveCount(0);
  await expect(conflict.getByTestId('sandbox-recheck')).toHaveCount(0);
  await expect(conflict.getByTestId('source-status')).toHaveCount(0);
  finish.resolve();
  await expect(conflict.getByTestId('source-status')).toHaveAttribute('data-status', 'quoted');
  await expect(page.getByTestId('sandbox-views')).toHaveCount(0);
  await expect(page.getByTestId('sandbox-save-trial')).toHaveCount(0);
  await expect(page.getByTestId('user-message')).toHaveCount(1);
  await conflict.locator('summary').first().click();
  await expect(conflict).toContainText('× 2');
  await expect(page.getByTestId('user-message')).toHaveCount(1);
  await conflict.getByTestId('sandbox-recheck').click();
  await expect(page.getByTestId('user-message').last()).toContainText('复核');
  await expect(page.getByTestId('user-message').last()).toContainText('t=4');
  await expect(page.getByTestId('user-message').last()).not.toContainText('甲箱');
  await expect(page.getByTestId('user-message')).toHaveCount(2);
});

test('a numerical conflict belongs to one adjacent calculation and uses the stated input after a drag', async ({ page }) => {
  await ask(page, [
    '交期=5天时，补货点=180件。', calculation,
    '交期=5天时，补货点=150件。', calculation,
    '交期=5天时，补货点约为150件。', calculation,
  ].join('\n\n'));
  await expect(page.getByTestId('sandbox-conflict')).toHaveCount(1);
  await expect(page.getByTestId('sandbox-conflict')).toContainText('补货点 = 180件');
  const match = page.getByTestId('sandbox-agreement');
  await expect(match).toHaveCount(1);
  const cards = page.getByTestId('sandbox-card');
  await expect(cards).toHaveCount(2);
  await cards.first().getByTestId('sandbox-handle').press('Home');
  await match.locator('summary').click();
  await expect(match).toContainText('补货点 = 180件');
  await expect(match).toContainText('交期 = 5天');
  await expect(page.getByTestId('sandbox-conflict')).toHaveCount(1);
  await expect(cards.first().getByTestId('sandbox-save-trial')).toBeEnabled();
  await expect(page.getByTestId('user-message')).toHaveCount(1);
});

test('a numerical conflict cannot cross a detached panel or a tool boundary', async ({ page }) => {
  const lead = '交期=5天时，补货点=150件。';
  await mockChatRun(page, { script: [
    { type: 'status', label: 'running' },
    { type: 'text_delta', delta: lead },
    { type: 'tool_use', id: 'read', name: 'Read', input: { file_path: 'test.md' } },
    { type: 'tool_result', toolUseId: 'read', content: '# Test\nHello world\n' },
    { type: 'text_delta', delta: [calculation, lead, fence(tour), calculation, lead, calculation].join('\n\n') },
    { type: 'turn_end', stopReason: 'end_turn' },
    { type: 'status', label: 'completed' },
  ] });
  await gotoHome(page);
  await sendMessage(page, '核对不同方案');
  await expect(page.getByTestId('openui-card')).toBeVisible();
  await expect(page.getByTestId('sandbox-conflict')).toHaveCount(1);
  await expect(page.getByTestId('sandbox-card')).toHaveCount(2);
  await expect(page.getByTestId('sandbox-agreement')).toHaveCount(0);
});

test('a unit on each view stays with its output through a shared crossing and a view switch', async ({ page }) => {
  const spec = {
    ...graphSet, params: [{ id: 'x', label: '时间', min: 0, max: 10, step: 1, value: 4, unit: '分钟' }],
    views: [
      { label: '甲', axis: 'x', unit: '升', steps: [
        { id: 'm', op: 'mul', args: ['x', 2] }, { id: 'y', op: 'add', args: ['m', 16] },
      ], note: { param: 'x', at: 4, below: '甲多', equal: '水量相同', above: '乙多' } },
      { label: '乙', axis: 'x', unit: '升', steps: [{ id: 'y', op: 'mul', args: ['x', 6] }] },
    ],
  };
  await ask(page, '时间=4分钟时，甲=24升，乙=24升。\n\n' + graphFence(spec), true);
  const card = page.getByTestId('sandbox-views');
  const values = card.getByTestId('sandbox-view-readings').locator('dd');
  await expect(values).toHaveText(['甲 = 24升', '乙 = 24升']);
  await expect(card).toContainText('水量相同');
  await card.getByTestId('sandbox-trend-axis').press('ArrowRight');
  await expect(card).toContainText('乙多');
  await card.getByRole('radio').last().click();
  await expect(values).toHaveText(['甲 = 26升', '乙 = 30升']);
  const checked = card.getByTestId('sandbox-agreement');
  await checked.locator('summary').click();
  await expect(checked).toContainText('甲 = 24升');
  await expect(checked).toContainText('乙 = 24升');
  await expect(card.getByTestId('sandbox-save-trial')).toBeEnabled();
  await expect(page.getByTestId('user-message')).toHaveCount(1);
});

test('a live preference change preserves shared inputs without sending a turn, and applies to regenerate', async ({ page, context }) => {
  const requests: string[] = [];
  page.on('request', req => {
    if (req.method() === 'POST' && /\/api\/runs$|\/messages$|\/rewind-resend$/.test(req.url())) requests.push(req.url());
  });
  await ask(page, graphFence(inlineGraph));
  const card = page.getByTestId('sandbox-views');
  await expect(card).toBeVisible({ timeout: 12000 });
  await card.getByRole('radio').last().click();
  await card.getByTestId('sandbox-trend-axis').press('ArrowRight');
  const pref = await context.newPage();
  try {
    await pref.goto('/settings');
    const off = pref.getByTestId('dynamic-interaction-off');
    await off.click();
    await expect(page.getByTestId('openui-disabled')).toContainText(JSON.stringify(inlineGraph));
    await expect(card).toHaveCount(0);
    await pref.getByTestId('dynamic-interaction-on').click();
    await expect(card.getByRole('radio').last()).toHaveAttribute('aria-checked', 'true');
    await expect(card.getByTestId('sandbox-trend-axis')).toHaveAttribute('aria-valuenow', '1.5');
    await off.click();
    await expect(page.getByTestId('openui-disabled')).toBeVisible();
    expect(requests).toHaveLength(1);
    await mockRewindResend(page, 'pref-retry', 'test-conv-1');
    const retry = page.waitForRequest(req => req.url().endsWith('/rewind-resend'));
    await page.getByTestId('assistant-message').last().hover();
    await page.getByTestId('msg-regenerate-btn').click();
    expect((await retry).postDataJSON().openUIVersion).toBe(0);
  } finally {
    await pref.close();
  }
});

test('dynamic interaction follows the live preference on a reused run and preserves the paired calculator', async ({ page, context }) => {
  const turn = (delta: string) => [
    { type: 'status', label: 'running' }, { type: 'text_delta', delta },
    { type: 'turn_end', stopReason: 'end_turn' },
  ];
  await mockChatRun(page, {
    frameDelay: 10, script: turn(calculation + '\n\n' + fence(tasks)),
    secondTurnScripts: [turn('先用文字说明'), [...turn('继续对照'), { type: 'status', label: 'completed' }]],
  });
  await page.goto('/knowledge?vault=' + vault.id);
  await page.getByTestId('kb-btn-ask-tab').click();
  await sendMessage(page, '试算并记录进度');
  const live = page.getByTestId('openui-live');
  await expect(live.getByTestId('sandbox-input')).toHaveValue('4', { timeout: 12000 });
  await live.getByRole('checkbox').last().check();
  const follow = async (text: string) => {
    const request = page.waitForRequest(req => req.method() === 'POST' && req.url().endsWith('/messages'));
    await sendMessage(page, text);
    return (await request).postDataJSON();
  };
  const settings = await context.newPage();
  try {
    await settings.goto('/settings');
    await settings.getByTestId('dynamic-interaction-off').click();
    await expect(live).toHaveCount(0);
    await page.getByTestId('sandbox-handle').press('ArrowRight');
    await expect(page.getByTestId('sandbox-input')).toHaveValue('5');
    expect(await follow('解释一下')).toMatchObject({ openUIVersion: 0 });
    await expect(page.getByTestId('assistant-prose').last()).toContainText('先用文字说明');
    await settings.getByTestId('dynamic-interaction-on').click();
    await expect(live.getByTestId('sandbox-input')).toHaveValue('5');
    await expect(live.getByRole('checkbox').last()).toBeChecked();
    expect(await follow('继续对照')).toMatchObject({ openUIVersion: 2 });
    await expect(page.getByTestId('assistant-prose').last()).toContainText('继续对照');
  } finally {
    await settings.close();
  }
});

test('with dynamic interaction off a standalone calculator and a quiz still work', async ({ page }) => {
  await page.goto('/settings');
  await page.getByTestId('dynamic-interaction-off').click();
  const quiz = ['```quiz', JSON.stringify({
    version: 1, title: '估算', questions: [{
      id: 'q1', type: 'single', stem: '1 + 1 等于几？',
      options: [{ key: 'A', text: '2' }, { key: 'B', text: '3' }],
      answer: ['A'], explanation: '1 + 1 = 2', sources: [{ path: 'test.md', quote: '1 + 1' }],
    }],
  }), '```'].join('\n');
  await ask(page, [calculation, quiz].join('\n\n'), true);
  await page.getByTestId('sandbox-handle').press('ArrowRight');
  await expect(page.getByTestId('sandbox-input')).toHaveValue('5');
  await page.getByTestId('quiz-option').first().click();
  await page.getByTestId('quiz-submit').click();
  await expect(page.getByTestId('quiz-explanation')).toContainText('1 + 1 = 2');
  await expect(page.getByTestId('openui-live')).toHaveCount(0);
});

function holdFrame(page: Page) {
  const gate = Promise.withResolvers<void>();
  page.once('close', () => gate.resolve());
  return gate;
}

test('a standalone answer appears before the card, stays above the graph and is not repeated on completion', async ({ page }) => {
  const reveal = holdFrame(page), finish = holdFrame(page);
  const lead = '**方向相反。** 同一位置可以经过两次。';
  const raw = graphFence(inlineGraph);
  const runs: string[] = [];
  page.on('request', r => {
    if (r.method() === 'POST' && new URL(r.url()).pathname === '/api/runs') runs.push(r.url());
  });
  await mockChatRun(page, { frameDelay: 30,
    beforeFrame: seq => seq === 6 ? reveal.promise : seq === 7 ? finish.promise : undefined, script: [
    { type: 'status', label: 'running' },
    { type: 'text_delta', delta: '查阅记录', standalone: true },
    { type: 'tool_use', id: 'r', name: 'Read', input: { file_path: 'test.md' } },
    { type: 'tool_result', toolUseId: 'r', content: '# Test\nHello world\n' },
    { type: 'text_delta', delta: lead, standalone: true },
    { type: 'text_delta', delta: '\n\n' + raw, standalone: true },
    { type: 'turn_end', stopReason: 'end_turn' },
  ] });
  await gotoHome(page);
  await sendMessage(page, '为什么同一位置会经过两次？');
  const prose = page.getByTestId('assistant-prose');
  const graph = page.getByTestId('sandbox-views');
  const answer = prose.locator('strong').filter({ hasText: '方向相反' });
  await expect(answer).toBeInViewport();
  await expect(prose).not.toContainText('查阅记录');
  const current = page.getByTestId('work-timeline-current');
  const log = page.getByTestId('work-timeline');
  await expect(current).toHaveAttribute('aria-expanded', 'false');
  await expect(log).not.toContainText('查阅记录');
  await current.click();
  await expect(current).toHaveAttribute('aria-expanded', 'true');
  await expect(log).toContainText('查阅记录');
  await expect(log).not.toContainText('方向相反');
  await expect(page.getByTestId('work-timeline-summary')).toHaveCount(0);
  await expect(graph).toHaveCount(0);
  reveal.resolve();
  await expect(graph).toBeVisible();
  await expect(answer).toHaveCount(1);
  expect((await answer.boundingBox())!.y).toBeLessThan((await graph.boundingBox())!.y);
  await graph.getByRole('radio').last().click();
  await expect(graph.getByTestId('sandbox-save-trial')).toHaveCount(0);
  finish.resolve();
  await expect(graph.getByTestId('sandbox-save-trial')).toBeEnabled();
  await expect(page.getByTestId('work-timeline-summary')).toHaveAttribute('aria-expanded', 'false');
  await expect(graph.getByRole('radio').last()).toHaveAttribute('aria-checked', 'true');
  await expect(graph).toHaveCount(1);
  await expect(prose).not.toContainText('rule-sandbox');
  await expect(answer).toHaveCount(1);
  expect((await page.getByTestId('assistant-message').innerText()).split('方向相反')).toHaveLength(2);
  expect(runs).toHaveLength(1);
});

test('a retried Claude Code preview is replaced by the confirmed message and never appears in the log', async ({ page }) => {
  const retry = holdFrame(page), again = holdFrame(page), confirm = holdFrame(page);
  const lead = '两条路线用时不同。';
  await mockChatRun(page, { frameDelay: 25,
    beforeFrame: seq => seq === 5 ? retry.promise : seq === 6 ? again.promise : seq === 7 ? confirm.promise : undefined,
    script: [
      { type: 'status', label: 'running' },
      { type: 'tool_use', id: 'r', name: 'Read', input: { file_path: 'test.md' } },
      { type: 'tool_result', toolUseId: 'r', content: '资料' },
      { type: 'answer_preview', text: '中断的初稿。' },
      { type: 'status', label: 'retrying' },
      { type: 'answer_preview', text: lead },
      { type: 'text_delta', delta: lead, standalone: true },
      { type: 'text_delta', delta: '\n\n' + fence(tour), standalone: true },
      { type: 'turn_end', stopReason: 'end_turn' },
    ],
  });
  await gotoHome(page);
  await sendMessage(page, '两条路线有什么区别？');
  const message = page.getByTestId('assistant-message');
  const answer = message.getByTestId('assistant-prose');
  await expect(answer).toContainText('中断的初稿');
  retry.resolve();
  await expect(message).not.toContainText('中断的初稿');
  again.resolve();
  await expect(answer).toContainText(lead);
  await expect(page.getByTestId('openui-live')).toHaveCount(0);
  confirm.resolve();
  await expect(page.getByTestId('openui-live')).toBeVisible();
  await expect(page.getByTestId('work-timeline-summary')).toBeVisible();
  await expect(message).not.toContainText('中断的初稿');
  expect((await message.innerText()).split(lead)).toHaveLength(2);
});

test('a terminated provider cannot leave a draft as a confirmed reply', async ({ page }) => {
  const exit = holdFrame(page);
  await mockChatRun(page, { frameDelay: 25, beforeFrame: seq => seq === 5 ? exit.promise : undefined, script: [
    { type: 'status', label: 'running' },
    { type: 'tool_use', id: 'r', name: 'Read', input: { file_path: 'test.md' } },
    { type: 'tool_result', toolUseId: 'r', content: '资料' },
    { type: 'answer_preview', text: '未确认的结论。' },
    { type: 'status', label: 'failed' },
  ] });
  await gotoHome(page);
  await sendMessage(page, '为什么不同？');
  await expect(page.getByTestId('assistant-prose')).toContainText('未确认的结论');
  exit.resolve();
  await expect(page.getByTestId('work-timeline-current')).toHaveCount(0);
  await expect(page.getByTestId('assistant-message')).not.toContainText('未确认的结论');
});

for (const kind of ['confirmed', 'preview'] as const) {
  test(`stopping after a short answer keeps it readable and ignores the pending card (${kind})`, async ({ page }) => {
    const card = holdFrame(page), sent = holdFrame(page);
    await mockChatRun(page, { frameDelay: 25, beforeFrame: seq => {
      if (seq === 5) return card.promise;
      if (seq === 6) sent.resolve();
    }, script: [
      { type: 'status', label: 'running' },
      { type: 'tool_use', id: 'r', name: 'Read', input: { file_path: 'test.md' } },
      { type: 'tool_result', toolUseId: 'r', content: '由南门进入。' },
      kind === 'preview' ? { type: 'answer_preview', text: '晴天从南门进入。' }
        : { type: 'text_delta', delta: '晴天从南门进入。', standalone: true },
      { type: 'text_delta', delta: '\n\n' + fence(tour), standalone: true },
      { type: 'turn_end', stopReason: 'end_turn' },
    ] });
    await page.route('**/api/runs/test-run-1', route => route.request().method() === 'DELETE'
      ? route.fulfill({ status: 204 }) : route.fallback());
    await gotoHome(page);
    await sendMessage(page, '不同天气怎么入场？');
    const body = page.getByTestId('assistant-prose');
    await expect(body).toContainText('晴天从南门进入');
    await page.getByTestId('composer-stop').click();
    await expect(page.getByTestId('work-timeline-current')).toHaveCount(0);
    card.resolve();
    await sent.promise;
    await expect(body).toHaveCount(1);
    await expect(body).toContainText('晴天从南门进入');
    await expect(page.getByTestId('openui-card')).toHaveCount(0);
    await expect(page.getByTestId('openui-live')).toHaveCount(0);
  });
}

test('one complete graph responds before turn end and keeps the selection and values through save and replay', async ({ page }) => {
  const raw = graphFence(inlineGraph);
  const close = holdFrame(page), finish = holdFrame(page);
  await mockChatRun(page, { frameDelay: 25,
    beforeFrame: seq => seq === 3 ? close.promise : seq === 4 ? finish.promise : undefined, script: [
    { type: 'status', label: 'running' },
    { type: 'text_delta', delta: '试试两个视图。\n' + raw.slice(0, -3) },
    { type: 'text_delta', delta: '```\n' },
    { type: 'text_delta', delta: '还可以切换回来。' },
    { type: 'turn_end', stopReason: 'end_turn' },
  ] });
  await gotoHome(page);
  await sendMessage(page, '先试一下');
  const card = page.getByTestId('sandbox-views');
  const save = card.getByTestId('sandbox-save-trial');
  await expect(page.getByTestId('sandbox-generating')).toBeVisible();
  await expect(card).toHaveCount(0);
  close.resolve();
  await expect(card).toContainText('向右上升', { timeout: 15000 });
  const axis = card.getByTestId('sandbox-trend-axis');
  const slider = card.getByTestId('sandbox-handle');
  await axis.press('ArrowRight');
  await expect(card).toContainText('输出 = 3');
  await slider.press('ArrowLeft');
  await slider.press('ArrowLeft');
  await expect(card).toContainText('水平线');
  await slider.press('ArrowLeft');
  await expect(card).toContainText('向右下降');
  await card.getByRole('radio').last().click();
  await expect(card).toContainText('分母不能为零');
  await expect(card).not.toContainText('向右下降');
  await expect(save).toHaveCount(0);
  await expect(card.getByTestId('sandbox-ask')).toHaveCount(0);
  finish.resolve();
  await expect(save).toBeEnabled({ timeout: 10000 });
  await expect(page.getByTestId('assistant-prose')).toContainText('还可以切换回来');
  await expect(card).toHaveCount(1);
  await expect(card.getByRole('radio').last()).toHaveAttribute('aria-checked', 'true');
  await expect(axis).toHaveAttribute('aria-valuenow', '1.5');
  await expect(card.getByTestId('sandbox-ask')).toHaveAttribute('title', /反比.*输出 = -2/);
  await save.click();
  await expect(save).toHaveAttribute('title', /[.]md$/);
  await save.click();
  const replay = page.getByTestId('sandbox-replay');
  await expect(replay).toContainText('分母不能为零');
  await replay.getByRole('radio').first().click();
  await expect(replay).toContainText('向右下降');
  await expect(replay).toContainText('输出 = -1.5');
  await replay.getByTestId('sandbox-restore').click();
  await expect(replay).toContainText('输出 = -2');
});

test('a late OpenUI panel and a later read keep the graph already in use', async ({ page }) => {
  const panel = holdFrame(page);
  const [head, tail] = graphProgram.replace('\n$view = "正比"', '').split('Calculation()');
  await mockChatRun(page, { frameDelay: 30, beforeFrame: seq => seq === 3 ? panel.promise : undefined, script: [
    { type: 'status', label: 'running' },
    { type: 'text_delta', delta: graphFence(graphSet) + '\n' },
    { type: 'text_delta', delta: '```openui\n$view = "正比"\n' + head },
    { type: 'text_delta', delta: 'Calculation()' + tail + '\n', delayMs: 400 },
    { type: 'text_delta', delta: '```\n' },
    { type: 'tool_use', id: 'trailing', name: 'Read', input: { file_path: vault.path + '/test.md' } },
    { type: 'tool_result', toolUseId: 'trailing', content: '# Test\nHello world\n' },
    { type: 'text_delta', delta: '已核对资料。' },
    { type: 'turn_end', stopReason: 'end_turn' },
  ] });
  await gotoHome(page);
  await sendMessage(page, '试算并核对');
  const card = page.getByTestId('sandbox-views');
  await card.getByRole('radio').last().click();
  await card.getByTestId('sandbox-trend-axis').press('ArrowRight');
  await expect(card).toContainText('输出 = -2');
  await expect(card.getByRole('checkbox')).toHaveCount(0);
  await expect(card.getByTestId('sandbox-save-trial')).toHaveCount(0);
  const observed = await page.evaluateHandle(() => {
    const state = { duplicate: false };
    const observer = new MutationObserver(() => {
      if (document.querySelectorAll('[data-testid="openui-live"]').length > 1) state.duplicate = true;
    });
    observer.observe(document.body, { childList: true, subtree: true });
    return () => { observer.disconnect(); return state.duplicate; };
  });
  panel.resolve();
  await expect(card.getByRole('checkbox')).toBeVisible({ timeout: 10000 });
  await expect(card.getByTestId('source-status')).toHaveAttribute('data-status', 'read');
  expect(await observed.evaluate(done => done())).toBe(false);
  await expect(card).toContainText('分支不降');
  await expect(card).toContainText('输出 = -2');
  await expect(card.getByRole('radio')).toHaveCount(2);
  await expect(page.getByTestId('openui-invalid')).toHaveCount(0);
  await expect(page.getByTestId('sandbox-save-trial')).toHaveCount(1);
});

test('shared-axis readings move together with units, handle a pole, and never mix independent cursors', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const shared = {
    ...inlineGraph, views: inlineGraph.views.map((v, i) => ({
      ...v, steps: [{ ...v.steps[0], unit: i ? 'kg' : 'm' }],
    })),
  };
  const separate = { ...graphSet, params: [], views: graphSet.views.map(v => ({
    ...v, params: [...graphSet.params, ...v.params],
  })) };
  await ask(page, graphFence(shared) + '\n\n' + graphFence(separate));
  const cards = page.getByTestId('sandbox-views');
  await expect(cards).toHaveCount(2, { timeout: 15000 });
  const card = cards.first();
  const row = card.getByTestId('sandbox-view-readings');
  const values = row.locator('dd');
  await expect(values).toHaveText(['输出 = 2m', '输出 = -3kg']);
  await expect(cards.last().getByTestId('sandbox-view-readings')).toHaveCount(0);
  await card.getByTestId('sandbox-handle').press('ArrowRight');
  await expect(values).toHaveText(['输出 = 3m', '输出 = -3kg']);
  const cursor = card.getByTestId('sandbox-trend-axis');
  await cursor.press('ArrowRight');
  await expect(values).toHaveText(['输出 = 4.5m', '输出 = -2kg']);
  await card.getByRole('radio').last().click();
  await expect(row.locator('[aria-current="true"]')).toContainText('反比');
  for (let i = 0; i < 3; i++) await cursor.press('ArrowLeft');
  await expect(values).toHaveText(['输出 = 0m', '输出 = 无法计算，请检查除数或数值范围']);
  await expect(card.getByTestId('sandbox-save-trial')).toBeDisabled();
  await card.getByTestId('sandbox-reset').click();
  await expect(values).toHaveText(['输出 = 2m', '输出 = -3kg']);
  expect(await row.evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
});

test('compact readings keep descriptive axis hints outside formulas and mark rounded numbers once', async ({ page }) => {
  const spec = { ...inlineGraph, params: [{ ...graphSet.params[0], label: '共用横坐标 x（避开 0）', value: 3.5 }] };
  await ask(page, graphFence(spec));
  const card = page.getByTestId('sandbox-views');
  await expect(card.getByTestId('sandbox-equation')).toHaveText('输出 = 2x', { timeout: 12000 });
  await expect(card.getByTestId('sandbox-shared-inputs')).toHaveText('各图共用 x');
  await expect(card.getByTestId('sandbox-trend')).toContainText('避开 0');
  await card.getByRole('radio').last().click();
  await expect(card.getByTestId('sandbox-view-readings').locator('dd').last()).toHaveText('输出 ≈ -0.857143');
  await expect(card.getByTestId('sandbox-ask')).toHaveAttribute('title', /输出 ≈ -0.857142857143/);
  await expect(card.getByTestId('sandbox-trend-axis')).toHaveAttribute('aria-valuetext', '3.5 · ≈ -0.857142857143');
  await expect(card).not.toContainText('= ≈');
});

test('an explicit group alone uses the OpenUI selector with the original calculation model', async ({ page }) => {
  await ask(page, ['```rule-sandbox', JSON.stringify(graphSet), '```'].join('\n'));
  const card = page.getByTestId('sandbox-views');
  await expect(card.getByRole('radio')).toHaveCount(2, { timeout: 10000 });
  await card.getByRole('radio').last().click();
  await expect(card.getByTestId('sandbox-curve')).toHaveAttribute('d', /M.+M/);
  await expect(card).toContainText('输出 = -3');
});

test('a shared chart uses engine conditions at equality and keeps quoted evidence available on demand', async ({ page }) => {
  const spec = {
    ...graphSet,
    sources: [{ path: 'test.md', quote: '输出达到 3 个单位就复核。' }],
    views: [
      { ...graphSet.views[0], steps: [{ ...graphSet.views[0].steps[0], unit: '个',
        condition: { op: '>=', value: 3, yes: '需要复核', no: '低于复核线' } }] },
      graphSet.views[1],
    ],
  };
  await ask(page, viewAnswer(graphProgram, spec));
  const card = page.getByTestId('sandbox-views');
  await expect(card).toContainText('输出 = 2个 · 低于复核线', { timeout: 12000 });
  const boundary = card.getByTestId('sandbox-trend-boundary');
  await expect(boundary).toContainText('≥ 3个');
  const quote = card.getByTestId('sandbox-quote');
  await expect(quote).toBeHidden();
  await card.getByTestId('sandbox-quote-toggle').click();
  await expect(quote).toBeVisible();
  await expect(quote).toContainText('输出达到 3 个单位就复核。');
  await card.getByTestId('sandbox-trend-axis').press('ArrowRight');
  await expect(card).toContainText('输出 = 3个 · 需要复核');
  await expect(card).not.toContainText('低于复核线');
  await expect(card.getByTestId('sandbox-ask')).toHaveAttribute('title', /输出 = 3个 · 需要复核/);
  await card.getByRole('radio').last().click();
  await expect(boundary).toHaveCount(0);
  await expect(card).not.toContainText('需要复核');
  await expect(quote).toBeVisible();
});

test('a source read after a linked graph keeps one bound selector and the original explanation', async ({ page }) => {
  // A final Read moves both fences to the work log. They still form one
  // experiment in the active message, exactly like a reopened conversation.
  await mockChatRun(page, { script: [
    { type: 'status', label: 'running' },
    { type: 'text_delta', delta: viewAnswer() + '\n' },
    { type: 'tool_use', id: 'last', name: 'Read', input: { file_path: vault.path + '/test.md' } },
    { type: 'tool_result', toolUseId: 'last', content: '# Test\nHello world\n' },
    { type: 'text_delta', delta: '已经核对资料。' },
    { type: 'turn_end', stopReason: 'end_turn' },
  ] });
  await gotoHome(page);
  await sendMessage(page, '试算后核对资料');
  const card = page.getByTestId('sandbox-views');
  await expect(card).toBeVisible({ timeout: 12000 });
  await expect(card).toContainText('直线上升');
  await expect(page.getByTestId('openui-invalid')).toHaveCount(0);
  await expect(page.getByTestId('sandbox-save-trial')).toHaveCount(1);
  await expect(card.getByTestId('source-status')).toHaveAttribute('data-status', 'read');
  await card.getByRole('checkbox').check();
  await card.getByRole('radio').last().click();
  await expect(card).toContainText('分支不降');
  await expect(card.getByTestId('sandbox-ask')).toHaveAttribute('title', /反比.*输出 = -3.*☑ 记录现象/);
});

test('OpenUI waits for the owning vault, saves there and opens the correct same-name source', async ({ page }) => {
  const owner = await createTempVault('openui-owner');
  const oldFiles = readdirSync(vault.path);
  let release!: () => void;
  const ready = new Promise<void>(done => { release = done; });
  try {
    await page.route('**/api/conversations/test-conv-1', async route => {
      await ready;
      await route.fulfill({ json: { id: 'test-conv-1', vaultId: owner.id, createdAt: 0, updatedAt: 0 } });
    });
    await ask(page, viewAnswer());
    const card = page.getByTestId('sandbox-views');
    const save = card.getByTestId('sandbox-save-trial');
    const source = card.getByTestId('sandbox-source');
    await expect(card).toBeVisible({ timeout: 15000 });
    await expect(save).toBeDisabled();
    await expect(source).toBeDisabled();
    release();
    await expect(save).toHaveAttribute('title', /openui-owner/);
    await save.click();
    await expect(save).toHaveAttribute('title', /[.]md$/);
    expect(readFileSync(join(owner.path, (await save.getAttribute('title'))!), 'utf8')).toContain('不同关系');
    expect(readdirSync(vault.path)).toEqual(oldFiles);
    const lookup = page.waitForRequest(req => req.url().includes('/resolve/test.md'));
    await source.click();
    expect((await lookup).url()).toContain('/vaults/' + owner.id + '/');
  } finally {
    release();
    await cleanupTempVault(owner);
  }
});

test('a missing conversation vault never redirects an OpenUI note or its sources into the active vault', async ({ page }) => {
  await page.route('**/api/conversations/test-conv-1', route =>
    route.fulfill({ json: { id: 'test-conv-1', vaultId: 'missing-vault', createdAt: 0, updatedAt: 0 } }));
  const response = page.waitForResponse(r => r.url().endsWith('/api/conversations/test-conv-1'));
  await ask(page, fence(tour));
  await response;
  const card = page.getByTestId('openui-card');
  await expect(card).toBeVisible({ timeout: 15000 });
  await expect(card.getByTestId('sandbox-save-trial')).toBeDisabled();
  await expect(card.getByTestId('sandbox-source')).toBeDisabled();
  await expect(card.getByTestId('source-status')).toHaveAttribute('data-status', 'unconfirmed');
  await card.getByRole('checkbox').click();
  await expect(card.getByRole('checkbox')).toBeChecked();
});

test('a failed vault lookup leaves the calculation and checklist usable without allowing a write', async ({ page }) => {
  await page.route('**/api/conversations/test-conv-1', route => route.fulfill({ status: 503, body: '{}' }));
  const response = page.waitForResponse(r => r.url().endsWith('/api/conversations/test-conv-1') && r.status() === 503);
  await ask(page, calculation + '\n' + fence(tasks));
  await response;
  const card = page.getByTestId('sandbox-card');
  await expect(card.getByTestId('sandbox-save-trial')).toBeDisabled();
  await expect(card.getByTestId('sandbox-source')).toBeDisabled();
  await card.getByTestId('sandbox-handle').press('ArrowRight');
  await card.getByRole('checkbox').last().check();
  await expect(card.getByTestId('openui-live')).toContainText('180件 · 需要复核 · 已联系');
});

test('pinned calculations apply to the same OpenUI result and survive a joint note', async ({ page }) => {
  await ask(page, calculationWithPlot + '\n' + fence(tasks), true);
  const card = page.getByTestId('sandbox-card');
  const pin = card.getByTestId('sandbox-pin');
  const live = card.getByTestId('openui-live');
  await pin.click();
  await live.getByTestId('sandbox-handle').press('ArrowRight');
  await pin.click();
  await live.getByRole('checkbox').last().check();
  await card.getByTestId('sandbox-apply-A').click();
  await expect(live.getByTestId('sandbox-trend-axis')).toHaveAttribute('aria-valuenow', '4');
  await expect(live.getByTestId('sandbox-choice').first()).toHaveAttribute('aria-pressed', 'true');
  await expect(live).toContainText('150件 · 无需复核 · 已联系');
  await card.getByTestId('sandbox-apply-B').click();
  await expect(live.getByTestId('sandbox-trend-axis')).toHaveAttribute('aria-valuenow', '5');
  await expect(live).toContainText('180件 · 需要复核 · 已联系');
  const save = card.getByTestId('sandbox-save-trial');
  await save.click();
  await expect(save).toHaveAttribute('title', /[.]md$/);
  const note = readFileSync(join(vault.path, (await save.getAttribute('title'))!), 'utf8');
  for (const value of ['150件', '180件', '☑ 联系采购']) expect(note).toContain(value);
  await save.click();
  const replay = page.getByTestId('sandbox-replay');
  await replay.getByTestId('sandbox-apply-A').click();
  await expect(replay.getByTestId('sandbox-trend-axis')).toHaveAttribute('aria-valuenow', '4');
  await expect(replay.getByTestId('openui-live')).toContainText('150件 · 无需复核 · 已联系');
  await replay.getByTestId('sandbox-restore').click();
  await expect(replay.getByTestId('sandbox-choice').nth(1)).toHaveAttribute('aria-pressed', 'true');
  await expect(replay.getByTestId('sandbox-trend-axis')).toHaveAttribute('aria-valuenow', '5');
  await expect(replay.getByTestId('openui-live')).toContainText('180件 · 需要复核 · 已联系');
  await expect(replay.getByTestId('sandbox-apply-B')).toBeDisabled();
});
