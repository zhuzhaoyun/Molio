// Run with node --test apps/landing-page/test/download.e2e.mjs after building contracts and cloud, with web dependencies and Chromium installed.
// Playwright serves the checkout in memory. No daemon, public downloads or analytics requests.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { readdirSync } from 'node:fs';
import { resolve } from 'node:path';

const require = createRequire(new URL('../../web/package.json', import.meta.url));
const { chromium } = require('@playwright/test');
const site = fileURLToPath(new URL('../', import.meta.url));
const origin = 'http://127.0.0.1:49731';
const latest = 'https://github.com/zhuzhaoyun/Molio/releases/latest';
let browser;
before(async () => {
  browser = await chromium.launch({ executablePath: process.env.PLAYWRIGHT_EXECUTABLE_PATH });
});
after(async () => browser?.close());

async function open(t, { width = 1440, height = 900, touch = false, search = '', ua = 'Macintosh', hints, fail, html, motion = 'reduce', file = 'index.html' }) {
  const page = await browser.newPage({ viewport: { width, height }, hasTouch: touch, userAgent: ua, reducedMotion: motion });
  t.after(() => { if (!page.isClosed()) return page.close(); });
  page.setDefaultTimeout(3000);
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  let requests = 0;
  await page.route('**/*', route => {
    const url = new URL(route.request().url());
    if (url.pathname === '/releases/latest.json') {
      requests++;
      if (fail === 'network') return route.abort();
      if (fail === 'http') return route.fulfill({ status: 503 });
      return route.fulfill({ json: { version: fail === 'invalid' ? ['1.2.3'] : '1.2.3' } });
    }
    if (html && url.href === origin + '/' + file) return route.fulfill({ contentType: 'text/html', body: html });
    const path = resolve(site, url.pathname.slice(1));
    if (url.origin !== origin || !path.startsWith(site)) return route.abort();
    return route.fulfill({ path });
  });
  await page.addInitScript(data => {
    Object.defineProperty(navigator, 'platform', { value: '' });
    Object.defineProperty(navigator, 'userAgentData', { value: data && { getHighEntropyValues: async () => data } });
    HTMLCanvasElement.prototype.getContext = () => null;
  }, hints);
  await page.goto(origin + '/' + file + search, { waitUntil: 'networkidle' });
  assert.deepEqual(errors, []);
  assert.equal(requests, file === 'index.html' ? 1 : 0);
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), file + ' overflows');
  return page;
}

async function lineCount(locator) {
  return locator.evaluate(el => Math.round(el.offsetHeight / parseFloat(getComputedStyle(el).lineHeight)));
}

async function checkTypography(page, title, control) {
  const family = selector => page.locator(selector).first().evaluate(el => getComputedStyle(el).fontFamily);
  assert.match(await family(title), /Songti SC/);
  assert.doesNotMatch(await family(control), /Songti SC/);
}

async function screenshot(page, name) {
  if (process.env.SITE_SCREENSHOTS) await page.screenshot({ path: resolve(process.env.SITE_SCREENSHOTS, name + '.png') });
}

for (const [device, options, target, active] of [
  ['Windows', { ua: 'Windows NT 10.0; Win64; x64' }, 'Molio-Setup-1.2.3-windows.exe', 'win'],
  ['Apple', { hints: { platform: 'macOS', architecture: 'arm' } }, 'Molio-1.2.3-mac-arm64.dmg', 'mac-arm64'],
  ['Intel', { hints: { platform: 'macOS', architecture: 'x86' } }, '#download', 'mac-intel'],
  ['Mac-unknown', {}, '#download', null],
  ['Linux', { ua: 'X11; Linux x86_64' }, '#download-docker', 'linux'],
  ['mobile', { ua: 'iPhone', width: 375 }, '#download', null],
  ['unknown', { ua: 'other', width: 320 }, '#download', null],
  ['override', { search: '?os=win', hints: { platform: 'macOS', architecture: 'arm' } }, 'Molio-Setup-1.2.3-windows.exe', 'win'],
]) {
  test('download on ' + device, async t => {
    const page = await open(t, options);
    await checkTypography(page, '#hero h1', '#hero [data-dl-primary]');
    const title = page.locator('#hero h1');
    assert.equal(await lineCount(title), 2);
    const seal = await title.locator('[aria-hidden="true"]').boundingBox();
    assert.ok(seal && seal.x + seal.width <= page.viewportSize().width);
    const buttons = await page.locator('[data-dl-primary]').evaluateAll(links => links.map(a => a.getAttribute('href')));
    assert.equal(buttons.length, 2);
    assert.ok(buttons.every(href => href.endsWith(target)), buttons.join(', '));
    assert.deepEqual(await page.locator('.is-current[data-dl-row]').evaluateAll(rows => rows.map(row => row.dataset.dlRow)), active ? [active] : []);
    assert.equal(await page.locator('[data-dl-notice]').isVisible(), device === 'mobile');
    const hint = await page.locator('[data-dl-hint]').textContent();
    assert.equal(hint.includes('v1.2.3'), !target.startsWith('#'));
    if (device === 'Windows' || device === 'mobile') {
      await screenshot(page, device);
      await page.locator('.site-footer').scrollIntoViewIfNeeded();
      await page.waitForFunction(() => document.querySelector('.footer-qr img').naturalWidth > 0);
      await screenshot(page, device + '-footer');
      await page.evaluate(() => scrollTo({ top: 0, behavior: 'instant' }));
    }
    if (device === 'mobile') {
      await page.locator('.nav-toggle').click();
      await page.locator('.top-nav [data-split-toggle]').click();
      const menuItem = page.locator('.top-nav [data-split-items] a[href="#download-docker"]');
      await menuItem.click();
      assert.equal(new URL(page.url()).hash, '#download-docker');
      await page.evaluate(() => scrollTo(0, 0));
    }
    const hero = page.locator('#hero');
    await hero.locator('[data-split-toggle]').click();
    const menu = hero.locator('[data-split-items]');
    const box = await menu.boundingBox();
    assert.ok(box && box.x >= 0 && box.x + box.width <= page.viewportSize().width);
    for (const [platform, suffix] of [['mac', '-mac-arm64.dmg'], ['win', '-windows.exe']]) {
      assert.ok((await menu.locator('[data-dl="' + platform + '"]').getAttribute('href')).endsWith(suffix));
    }
    await menu.locator('a[href="#download-intel"]').click();
    assert.equal(new URL(page.url()).hash, '#download-intel');
    assert.match(await page.locator('#download-intel').innerText(), /暂未提供安装包/);
    assert.equal(await menu.isVisible(), false);
    await page.locator('#download').evaluate(el => el.scrollIntoView({ block: 'start' }));
    if (['Windows', 'mobile', 'Intel'].includes(device)) await screenshot(page, device + '-panel');
  });
}

// Check before Playwright can auto-scroll a clipped link into view.
async function assertDownloadTargets(page) {
  const links = page.locator('.top-nav [data-split-items] a');
  const targets = await links.evaluateAll(items => items.map(item => {
    const { x, y, width, height } = item.getBoundingClientRect();
    const hit = dy => item.contains(document.elementFromPoint(x + width / 2, y + dy));
    return { visible: x >= 0 && x + width <= innerWidth && hit(2) && hit(height / 2) && hit(height - 2),
      href: item.getAttribute('href'), x: x + width / 2, y: y + height / 2 };
  }));
  assert.deepEqual(targets.map(t => t.visible), [true, true, true, true]);
  return targets;
}

for (const [width, height] of [
  [390, 844], [320, 568], [375, 667], [320, 320], [390, 360], [568, 320],
  [720, 430], [721, 540], [740, 320], [844, 390], [1280, 800],
]) {
  test('nav download targets ' + width + 'x' + height, async t => {
    const touch = width <= 720 || height <= 390;
    const page = await open(t, { width, height, touch, ua: touch ? 'iPhone' : 'Macintosh' });
    const nav = page.locator('.top-nav');
    const toggle = nav.locator('[data-split-toggle]');
    // Record installer activation without leaving the offline test page.
    await page.evaluate(() => {
      document.querySelector('.top-nav').addEventListener('click', event => {
        const link = event.target.closest('a[data-dl]');
        if (!link) return;
        event.preventDefault();
        document.body.dataset.installer = link.href;
      });
    });
    for (let i = 0; i < 4; i++) {
      if (width <= 720) await nav.locator('.nav-toggle').tap();
      if (touch) await toggle.tap();
      else await toggle.click();
      const targets = await assertDownloadTargets(page);
      if (i === 0) await screenshot(page, 'nav-' + width + 'x' + height);
      const { href } = targets[i];
      // 元素级 tap/click（自动滚动 + 可操作性等待），不要用记录的坐标裸点：
      // 极端长宽比视口（320 宽 / 320 高）下，坐标 tap 会在布局尚未稳定时打空，
      // hash 留存上一轮的值，在 ubuntu runner 的字体度量下稳定复现（PR #483）。
      const item = page.locator('.top-nav [data-split-items] a').nth(i);
      if (touch) await item.tap();
      else await item.click();
      const expectedHash = i === 2 ? '#download-intel' : i === 3 ? '#download-docker' : null;
      if (expectedHash) await page.waitForURL(url => new URL(url).hash === expectedHash);
      if (i < 2) {
        assert.ok(href.endsWith(i === 0 ? '-windows.exe' : '-mac-arm64.dmg'));
        assert.equal(await page.locator('body').getAttribute('data-installer'), href);
      } else {
        assert.equal(new URL(page.url()).hash, expectedHash);
      }
      assert.equal(await toggle.getAttribute('aria-expanded'), 'false');
      if (width <= 720) assert.equal(await nav.locator('.nav-toggle').getAttribute('aria-expanded'), 'false');
    }
  });
}

async function assertFocused(locator) {
  assert.ok(await locator.evaluate(el => el === document.activeElement), 'Expected focus on ' + locator);
}

async function assertVisibleFocus(locator) {
  await assertFocused(locator);
  assert.ok(await locator.evaluate(el => {
    const { x, y, width, height } = el.getBoundingClientRect();
    return [2, height / 2, height - 2].every(dy =>
      el.contains(document.elementFromPoint(x + width / 2, y + dy)));
  }), 'Focused element is clipped: ' + locator);
}

for (const [width, height] of [[320, 320], [390, 360], [568, 320], [740, 320]]) {
  test('short screen keyboard focus ' + width + 'x' + height, async t => {
    const page = await open(t, { width, height });
    const nav = page.locator('.top-nav');
    const button = nav.locator('.nav-toggle');
    const toggle = nav.locator('[data-split-toggle]');
    if (width <= 720) await button.press('Enter');
    await toggle.press('Space');
    await assertVisibleFocus(toggle);
    await assertDownloadTargets(page);
    assert.equal(await page.evaluate(() => scrollY), 0);
    for (const link of await nav.locator('[data-split-items] a').all()) {
      await page.keyboard.press('Tab');
      await assertVisibleFocus(link);
    }
    await page.keyboard.press('Escape');
    await assertVisibleFocus(toggle);
    if (width <= 720) {
      await page.keyboard.press('Escape');
      await assertVisibleFocus(button);
    }
  });
}

for (const [area, width, primary] of [
  ['.top-nav', 390, true], ['.top-nav', 390, false], ['.top-nav', 1280, false], ['#hero', 390, false],
]) {
  test('installer keyboard focus ' + area + ' at ' + width + (primary ? ' primary' : ' submenu'), async t => {
    const page = await open(t, { width, search: '?os=win' });
    // Exercise native link activation with an offline attachment, without cancelling the click.
    await page.route('**/releases/v1.2.3/*.exe', route => route.fulfill({
      headers: { 'Content-Disposition': 'attachment; filename="test.exe"' },
      contentType: 'application/octet-stream', body: 'fixture',
    }));
    const mobileNav = area === '.top-nav' && width <= 720;
    const button = page.locator('.nav-toggle');
    const toggle = page.locator(area + ' [data-split-toggle]');
    if (mobileNav) await button.press('Enter');
    if (primary) {
      await page.locator(area + ' [data-dl-primary]').focus();
    } else {
      await toggle.press('Enter');
      await page.keyboard.press('Tab');
      await assertFocused(page.locator(area + ' [data-split-items] [data-dl="win"]'));
    }
    const [download] = await Promise.all([page.waitForEvent('download'), page.keyboard.press('Enter')]);
    assert.ok(download.url().endsWith('-windows.exe'));
    assert.equal(await toggle.getAttribute('aria-expanded'), 'false');
    if (mobileNav) assert.equal(await button.getAttribute('aria-expanded'), 'false');
    await assertVisibleFocus(mobileNav ? button : toggle);
  });
}

test('mobile nav keyboard order and nested Escape', async t => {
  const page = await open(t, { width: 390, height: 844 });
  const nav = page.locator('.top-nav');
  const button = nav.locator('.nav-toggle');
  const toggle = nav.locator('[data-split-toggle]');
  await button.focus();
  await page.keyboard.press('Enter');
  await page.keyboard.press('Tab');
  await assertFocused(nav.locator('.nav-link').first());
  await page.keyboard.press('Shift+Tab');
  await assertFocused(button);
  for (const item of await nav.locator('.nav-links a:visible, .nav-links button:visible').all()) {
    await page.keyboard.press('Tab');
    await assertFocused(item);
  }
  await assertFocused(toggle);
  assert.equal(await toggle.getAttribute('aria-controls'), await nav.locator('[data-split-items]').getAttribute('id'));
  await page.keyboard.press('Space');
  await assertDownloadTargets(page);
  for (const link of await nav.locator('[data-split-items] a').all()) {
    await page.keyboard.press('Tab');
    await assertFocused(link);
  }
  await page.keyboard.press('Escape');
  await assertFocused(toggle);
  assert.equal(await toggle.getAttribute('aria-expanded'), 'false');
  assert.equal(await button.getAttribute('aria-expanded'), 'true');
  await page.keyboard.press('Escape');
  await assertFocused(button);
  assert.equal(await button.getAttribute('aria-expanded'), 'false');
  await page.keyboard.press('Space');
  await toggle.focus();
  await page.keyboard.press('Enter');
  await page.keyboard.press('Escape');
  await assertFocused(toggle);
  assert.equal(await button.getAttribute('aria-expanded'), 'true');
  await page.keyboard.press('Tab');
  await assertFocused(page.locator('#hero [data-dl-primary]'));
  assert.equal(await button.getAttribute('aria-expanded'), 'false');
});

test('导航和首屏的下载菜单使用与下载区相同的矢量图标，文字左对齐', async t => {
  const page = await open(t, { width: 1280, hints: { platform: 'macOS', architecture: 'arm' } });
  const platforms = ['win', 'mac-arm64', 'mac-intel', 'linux'];
  for (const area of ['.top-nav', '#hero']) {
    const root = page.locator(area);
    await root.locator('[data-split-toggle]').click();
    const menu = root.locator('[data-split-items]');
    const rows = await menu.locator('a').evaluateAll(items => items.map(item => ({
      icon: item.querySelector('svg[aria-hidden="true"] use')?.getAttribute('href'),
      width: item.querySelector('use')?.getBoundingClientRect().width,
      label: item.querySelector('b').getBoundingClientRect().left,
      alignment: getComputedStyle(item).textAlign,
    })));
    assert.deepEqual(rows.map(row => row.icon), platforms.map(id => '#platform-' + id));
    assert.ok(rows.every(row => row.width > 12 && row.label === rows[0].label && row.alignment === 'left'));
    if (process.env.SITE_SCREENSHOTS) {
      await menu.screenshot({ path: resolve(process.env.SITE_SCREENSHOTS, area.slice(1) + '-menu.png') });
    }
    await page.keyboard.press('Escape');
  }
  for (const id of platforms) {
    const icon = page.locator('[data-dl-row="' + id + '"] svg[aria-hidden="true"] use');
    assert.equal(await icon.getAttribute('href'), '#platform-' + id);
  }
});

for (const fail of ['network', 'http', 'invalid']) {
  test('GitHub fallback on ' + fail, async t => {
    const page = await open(t, { fail, ua: 'Windows NT 10.0' });
    for (const link of await page.locator('[data-dl-primary], [data-dl]').all()) {
      assert.equal(await link.getAttribute('href'), latest);
    }
    assert.match(await page.locator('[data-dl-hint]').textContent(), /GitHub/);
    assert.match(await page.locator('[data-dl-ver-copy]').textContent(), /GitHub/);
  });
}

for (const width of [390, 1280]) {
  test('privacy and terms layout at ' + width, async t => {
    for (const file of ['privacy.html', 'terms.html']) {
      const page = await open(t, { width, file });
      assert.match(await page.locator('main').innerText(), /云端模型/);
      await screenshot(page, file + '-' + width);
    }
  });
}

const listings = ['红楼梦人物关系图谱', '资治通鉴', '史记知识库', '知识工程全景图谱'].map((name, n) => ({
  id: 'sample' + n, name, icon: '书', tint: '#f3f0ea', version: 'v1.0',
  summary: '以 Markdown 文件组织，沿双链阅读人物、概念与事件之间的关联。',
  overview: [], highlights: [], tags: ['知识库'], previews: [], priceCents: n === 0 ? 0 : 590,
  category: { id: 'book', name: '书籍' }, fileSize: 10240, source: 'official',
}));

for (const width of [375, 768, 1280]) {
  test('shared navigation and footer at ' + width, async t => {
    const { renderProductPage, renderListingPage } = await import('../../cloud/dist/src/ssr/render.js');
    for (const [file, html] of [
      ['blog/index.html'], ['blog/local-knowledge-base.html'], ['enterprise.html'], ['help.html'],
      ['resources.html', renderListingPage(listings)],
      ['resource/sample0.html', renderProductPage(listings[0], listings.slice(1))],
    ]) {
      const page = await open(t, { width, file, html });
      await checkTypography(page, 'main h1, .hero h1', '.nav-download');
      if (file === 'blog/index.html' || file === 'resources.html') {
        const card = file === 'blog/index.html' ? '.series-item' : '.rl-card';
        await checkTypography(page, card + ' h3', '.nav-link');
        assert.ok(await page.locator(card).first().evaluate(el => parseFloat(getComputedStyle(el).borderRadius) <= 8));
      }
      if (file === 'blog/local-knowledge-base.html' && width === 375) {
        const crumb = page.locator('.breadcrumb');
        assert.equal(await crumb.evaluate(el => getComputedStyle(el).textOverflow), 'ellipsis');
      }
      const name = file.replace('/', '-') + '-' + width;
      await screenshot(page, name);
      const nav = page.locator('.nav-inner');
      assert.equal(await nav.getByRole('link', { name: 'Molio', exact: true }).count(), 1);
      if (width < 720) await nav.locator('.nav-toggle').click();
      const link = nav.locator('.nav-download');
      assert.ok(await link.isVisible(), file);
      assert.equal(await link.evaluate(a => a.pathname + a.hash), '/index.html#download');
      if (width < 720) {
        await page.keyboard.press('Tab');
        await assertFocused(nav.locator('.nav-link').first());
        await page.keyboard.press('Escape');
        await assertFocused(nav.locator('.nav-toggle'));
      }
      if (file === 'resources.html') {
        const widths = width === 768 ? [320, 620, 621, 768] : [width];
        for (const w of widths) {
          await page.setViewportSize({ width: w, height: 900 });
          assert.equal(await lineCount(page.locator('.rl-hero h1')), 1, 'resource title at ' + w);
        }
        await page.locator('#rl-search').fill('红楼梦');
        await page.locator('.rl-card:visible').nth(1).waitFor({ state: 'hidden' });
        assert.equal(await page.locator('.rl-card:visible').count(), 1);
      }
      assert.equal(await page.locator('.footer-links').count(), 3);
      assert.ok(await page.locator('.footer-links a').first().evaluate(a => a.offsetHeight >= 30));
      if (file === 'blog/index.html') {
        await page.locator('.site-footer').scrollIntoViewIfNeeded();
        await page.waitForFunction(() => document.querySelector('.footer-qr img').naturalWidth > 0);
        await screenshot(page, 'footer-' + width);
      }
      await page.close();
    }
  });
}

test('all blog articles fit a phone viewport', async t => {
  for (const name of readdirSync(resolve(site, 'blog'))) {
    if (!name.endsWith('.html') || ['index.html', 'local-knowledge-base.html'].includes(name)) continue;
    const page = await open(t, { width: 375, file: 'blog/' + name });
    await page.close();
  }
});

test('助手区展示六个运行时，并可按工具展开和复制接入命令', async t => {
  const page = await open(t, { width: 1114 });
  const section = page.locator('#assistants');
  const details = section.locator('details');
  const wordmark = section.locator('.home-agent-hub span');
  const vault = section.locator('figcaption');
  assert.equal(await wordmark.innerText(), 'Molio');
  assert.equal((await vault.innerText()).trim(), '你的知识库');
  const capture = async name => {
    if (process.env.SITE_SCREENSHOTS) {
      await section.screenshot({ path: resolve(process.env.SITE_SCREENSHOTS, name + '.png') });
    }
  };
  await section.scrollIntoViewIfNeeded();
  assert.equal(await details.count(), 1);
  assert.equal(await details.locator('code').first().isVisible(), false);
  await page.evaluate(() => {
    window.copied = [];
    Object.defineProperty(navigator, 'clipboard', { value: {
      writeText: async text => { window.copied.push(text); },
    } });
  });
  for (const width of [1440, 1114, 901, 768, 375, 320]) {
    await page.setViewportSize({ width, height: 900 });
    const logos = section.locator('li img');
    assert.equal(await logos.count(), 6);
    await logos.evaluateAll(items => Promise.all(items.map(img => img.decode())));
    const mark = await section.locator('.home-agent-hub img').boundingBox();
    const name = await wordmark.boundingBox();
    const label = await vault.boundingBox();
    assert.ok(label.y + label.height < mark.y && name.y > mark.y + mark.height);
    for (const box of [label, name]) {
      assert.ok(Math.abs(box.x + box.width / 2 - mark.x - mark.width / 2) < 1);
    }
    const boxes = await section.locator('li, .home-agent-hub, figure span, figcaption').evaluateAll(items =>
      items.map(item => item.getBoundingClientRect().toJSON()));
    assert.equal(boxes.length, 15);
    for (const [i, rect] of boxes.entries()) {
      assert.ok(rect.left >= 0 && rect.right <= width, '超出屏宽 ' + width);
      for (const other of boxes.slice(i + 1)) {
        assert.ok(rect.right <= other.left || rect.left >= other.right ||
          rect.bottom <= other.top || rect.top >= other.bottom, '图标或名称重叠 ' + width);
      }
    }
    const intro = await section.locator('header').boundingBox();
    const diagram = await section.locator('figure').boundingBox();
    const tips = await section.locator('.home-agent-tips').boundingBox();
    if (width > 900) assert.ok(diagram.x >= intro.x + intro.width);
    else assert.ok(diagram.y >= intro.y + intro.height && tips.y > diagram.y + diagram.height);
    assert.equal(await section.locator('figure :is(a, button)').count(), 0);
    await capture('assistants-' + width);
    await details.locator('summary').click();
    assert.ok(await details.locator('code').first().isVisible());
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    if (width === 1114 || width === 375) await capture('expanded-' + width);
    if (width === 375) {
      const commands = await details.locator('code').allTextContents();
      for (const btn of await details.locator('[data-copy-cmd]').all()) await btn.click();
      assert.deepEqual(await page.evaluate(() => window.copied), commands);
    }
    await details.locator('summary').click();
  }
});

for (const motion of ['no-preference', 'reduce']) {
  test('section entrance respects ' + motion, async t => {
    const page = await open(t, { motion });
    const block = page.locator('#resources');
    await block.scrollIntoViewIfNeeded();
    if (motion === 'no-preference') await page.locator('#resources.in-view').waitFor();
    assert.equal(await block.evaluate(section => getComputedStyle(section).animationName),
      motion === 'reduce' ? 'none' : 'section-enter');
  });
}

for (const width of [320, 390, 768, 1024, 1440]) {
  test('pricing and service links at ' + width, async t => {
    const page = await open(t, { width, touch: width < 721, ua: 'Windows NT 10.0; Win64; x64' });
    await page.locator('.plan-jump').click();
    assert.equal(new URL(page.url()).hash, '#pricing');
    assert.equal(await page.locator('#pricing article').count(), 3);
    const actions = page.locator('#pricing .plan-action');
    assert.ok(await page.locator('#member-feedback').isHidden());
    await actions.nth(0).click();
    assert.equal(new URL(page.url()).hash, '#download');
    await actions.nth(1).click();
    const feedback = page.locator('#member-feedback');
    await feedback.waitFor({ state: 'visible' });
    const mail = new URL(await feedback.locator('a[href^="mailto:"]').getAttribute('href'));
    assert.equal(mail.searchParams.get('subject'), 'Molio 个人会员需求反馈');
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    await feedback.locator('a[href="#pricing"]').click();
    await feedback.waitFor({ state: 'hidden' });
    await actions.nth(2).click();
    await page.locator('#services .fees-wrap').waitFor();
    assert.equal(new URL(page.url()).hash, '#services');
    assert.equal(await page.locator('#services dt').count(), 6);
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    await page.locator('.fee-links .plan-action').click();
    assert.equal(new URL(page.url()).hash, '#contact');
    await page.locator('.fee-links a[href="index.html#pricing"]').click();
    await page.locator('#pricing').waitFor();
    assert.equal(new URL(page.url()).hash, '#pricing');
  });
}
