// home-download.js 设备识别与下载装配测试（node:test）。
// 覆盖设计稿 §6.1 识别、§6.2 状态视图、§7 链接兜底，以及评审重点：
// latest.json 异常值、iPadOS 桌面 UA、WebGL 不可用、非法 ?os=、无 clipboard。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

// 根 package.json 是 "type": "module"，require('.js') 会按 ESM 装载、CJS 导出守卫失效。
// 与 float-qr.test.mjs 同法：读源码 + Function 包装成 CJS 环境再取 module.exports。
const here = path.dirname(fileURLToPath(import.meta.url));
const src = readFileSync(path.join(here, '..', 'home-download.js'), 'utf8');
const mod = (() => {
  const m = { exports: {} };
  new Function('module', 'exports', src)(m, m.exports);
  return m.exports;
})();

test('detectOsSync: covers Windows, Mac (ARM/Intel/unknown), Linux, mobile, iPadOS desktop mode, unknown, and ?os= override', () => {
  assert.equal(mod.detectOsSync({ search: '?os=win', userAgent: 'Macintosh' }), 'win');
  assert.equal(mod.detectOsSync({ search: '?os=mac-intel', userAgent: 'Windows' }), 'mac-intel');
  // Review Focus #4: invalid ?os= ignored, falls back to UA
  assert.equal(mod.detectOsSync({ search: '?os=bogus<script>', userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)' }), 'win');
  assert.equal(mod.detectOsSync({ userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)' }), 'win');
  assert.equal(mod.detectOsSync({ userAgent: 'Mozilla/5.0 (X11; Linux x86_64)' }), 'linux');
  assert.equal(mod.detectOsSync({ userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0)' }), 'mobile');
  assert.equal(mod.detectOsSync({ userAgent: 'Mozilla/5.0 (Linux; Android 15; Pixel 9) Mobile' }), 'mobile');
  // Review Focus #2: iPadOS desktop UA
  assert.equal(mod.detectOsSync({ userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)', platform: 'MacIntel', maxTouchPoints: 5 }), 'mobile');
  // Mac WebGL heuristics + Review Focus #3: Paravirtual/SwiftShader/null degrade to mac-unknown
  assert.equal(mod.detectOsSync({ userAgent: 'Macintosh', webglRenderer: 'Apple M3 Pro' }), 'mac-arm64');
  assert.equal(mod.detectOsSync({ userAgent: 'Macintosh', webglRenderer: 'Apple GPU' }), 'mac-arm64');
  assert.equal(mod.detectOsSync({ userAgent: 'Macintosh', webglRenderer: 'Intel(R) Iris(TM) Plus Graphics 655' }), 'mac-intel');
  assert.equal(mod.detectOsSync({ userAgent: 'Macintosh', webglRenderer: 'AMD Radeon Pro 5500M' }), 'mac-intel');
  assert.equal(mod.detectOsSync({ userAgent: 'Macintosh', webglRenderer: 'Apple Paravirtual device' }), 'mac-unknown');
  assert.equal(mod.detectOsSync({ userAgent: 'Macintosh', webglRenderer: 'SwiftShader' }), 'mac-unknown');
  assert.equal(mod.detectOsSync({ userAgent: 'Macintosh', webglRenderer: null }), 'mac-unknown');
  assert.equal(mod.detectOsSync({ userAgent: '' }), 'unknown');
});

test('refineOsFromUach: refines macOS arm/x86, Windows, Linux, mobile, and no-ops on null', () => {
  assert.equal(mod.refineOsFromUach('mac-unknown', { platform: 'macOS', architecture: 'arm', mobile: false }), 'mac-arm64');
  assert.equal(mod.refineOsFromUach('mac-unknown', { platform: 'macOS', architecture: 'x86', mobile: false }), 'mac-intel');
  assert.equal(mod.refineOsFromUach('mac-unknown', { platform: 'macOS', architecture: 'x86' }), 'mac-intel');
  assert.equal(mod.refineOsFromUach('unknown', { platform: 'Windows', architecture: 'x86', mobile: false }), 'win');
  assert.equal(mod.refineOsFromUach('unknown', { platform: 'Linux', architecture: 'x86', mobile: false }), 'linux');
  assert.equal(mod.refineOsFromUach('unknown', { platform: 'Android', mobile: true }), 'mobile');
  assert.equal(mod.refineOsFromUach('mac-arm64', null), 'mac-arm64');
  assert.equal(mod.refineOsFromUach('win', null), 'win');
});

test('getOsViewModel: returns exact spec §6.2 labels, actions, hints, and topRowKey for all 7 states', () => {
  const release = mod.buildReleaseUrls('0.4.11');
  assert.equal(mod.getOsViewModel('win', release).primaryLabel, '下载 Windows 版');
  assert.equal(mod.getOsViewModel('win', release).primaryAction, release.win);
  assert.equal(mod.getOsViewModel('win', release).topRowKey, 'win');
  assert.equal(mod.getOsViewModel('mac-arm64', release).primaryLabel, '下载 macOS 版');
  assert.equal(mod.getOsViewModel('mac-arm64', release).primaryAction, release.mac);
  assert.equal(mod.getOsViewModel('mac-arm64', release).topRowKey, 'mac-arm64');
  assert.match(mod.getOsViewModel('mac-unknown', release).hintPrefix, /桌面安装包支持 Apple 芯片/);
  assert.equal(mod.getOsViewModel('mac-unknown', release).topRowKey, 'mac-arm64');
  assert.equal(mod.getOsViewModel('mac-intel', release).primaryLabel, '查看安装方式');
  assert.equal(mod.getOsViewModel('mac-intel', release).primaryAction, '#download');
  assert.equal(mod.getOsViewModel('mac-intel', release).topRowKey, 'mac-intel');
  assert.equal(mod.getOsViewModel('linux', release).primaryLabel, '用 Docker 部署');
  assert.equal(mod.getOsViewModel('linux', release).primaryAction, '#download-docker');
  assert.equal(mod.getOsViewModel('mobile', release).primaryLabel, '在电脑上下载');
  assert.equal(mod.getOsViewModel('mobile', release).primaryAction, '#download');
  assert.equal(mod.getOsViewModel('unknown', release).primaryLabel, '下载 Molio');
  assert.equal(mod.getOsViewModel('unknown', release).highlightRow, false);
  assert.equal(mod.getOsViewModel('unknown', release).topRowKey, null);
  // Fallback when release is null
  assert.equal(mod.getOsViewModel('win', null).primaryAction, mod.GITHUB_RELEASES_LATEST);
  assert.equal(mod.getOsViewModel('mac-arm64', null).primaryAction, mod.GITHUB_RELEASES_LATEST);
});

test('buildReleaseUrls & formatShanghaiDate: normalizes version, rejects malformed input (Review Focus #1)', () => {
  const r = mod.buildReleaseUrls('0.4.11');
  assert.equal(r.win, 'https://molio-releases.oss-cn-guangzhou.aliyuncs.com/releases/v0.4.11/Molio-Setup-0.4.11-windows.exe');
  assert.equal(r.mac, 'https://molio-releases.oss-cn-guangzhou.aliyuncs.com/releases/v0.4.11/Molio-0.4.11-mac-arm64.dmg');
  assert.equal(mod.buildReleaseUrls('v0.4.11').version, '0.4.11');
  assert.equal(mod.buildReleaseUrls(''), null);
  assert.equal(mod.buildReleaseUrls('not a version'), null);
  assert.equal(mod.buildReleaseUrls('0.4'), null);
  assert.equal(mod.formatShanghaiDate('2026-12-11T04:46:45Z'), '2026 年 12 月 11 日');
  assert.equal(mod.formatShanghaiDate('2026-12-11T20:00:00Z'), '2026 年 12 月 12 日');
  assert.equal(mod.formatShanghaiDate('invalid'), '');
  assert.equal(mod.formatShanghaiDate(undefined), '');
});

test('copyTextSafe: resolves false without throwing when navigator.clipboard is absent (Review Focus #5)', async () => {
  assert.equal(await mod.copyTextSafe('dsh plugin add dsh-plugin-molio', {}), false);
  assert.equal(await mod.copyTextSafe('x', null), false);
  let copied = '';
  const ok = await mod.copyTextSafe('abc', { clipboard: { writeText: async (t) => { copied = t; } } });
  assert.equal(ok, true);
  assert.equal(copied, 'abc');
});

/* ---------- DOM 桩测试：装配层（评审 #1/#2/#4/#6/#7/#10 的回归） ---------- */

// 最小 DOM 桩：只实现 home-download.js 用到的操作。
function makeEl(tag = 'div') {
  const el = {
    tag,
    attrs: {},
    children: [],
    parentNode: null,
    listeners: {},
    textContent: '',
    innerHTML: '',
    classList: {
      _set: new Set(),
      add(...c) { c.forEach((x) => this._set.add(x)); },
      remove(...c) { c.forEach((x) => this._set.delete(x)); },
      contains(c) { return this._set.has(c); },
    },
    setAttribute(k, v) { el.attrs[k] = String(v); },
    getAttribute(k) { return k in el.attrs ? el.attrs[k] : null; },
    removeAttribute(k) { delete el.attrs[k]; },
    hasAttribute(k) { return k in el.attrs; },
    appendChild(n) {
      // 真实 DOM 的 appendChild 是「移动」：先从原父节点移除，再挂到末尾
      if (n.parentNode) {
        const siblings = n.parentNode.children;
        const at = siblings.indexOf(n);
        if (at !== -1) siblings.splice(at, 1);
      }
      n.parentNode = el;
      el.children.push(n);
      return n;
    },
    addEventListener(type, fn) { (el.listeners[type] = el.listeners[type] || []).push(fn); },
    querySelector(sel) {
      const all = [];
      const walk = (n) => (n.children || []).forEach((c) => { all.push(c); walk(c); });
      walk(el);
      return all.find((n) => sel.split(',').map((s) => s.trim()).some((s) => matchesSel(n, s))) || null;
    },
    querySelectorAll(sel) {
      const all = [];
      const walk = (n) => (n.children || []).forEach((c) => { all.push(c); walk(c); });
      walk(el);
      return all.filter((n) => sel.split(',').map((s) => s.trim()).some((s) => matchesSel(n, s)));
    },
    focus() {},
  };
  return el;
}

function findByAttr(root, attr, value) {
  const hits = [];
  const walk = (n) => {
    if (n.attrs && attr in n.attrs && (value === undefined || n.attrs[attr] === value)) hits.push(n);
    (n.children || []).forEach(walk);
  };
  walk(root);
  return hits;
}

function matchesSel(n, sel) {
  if (!n.attrs) return false;
  if (sel.startsWith('[') && sel.endsWith(']')) {
    const inner = sel.slice(1, -1);
    const eq = inner.indexOf('=');
    if (eq === -1) return inner in n.attrs;
    const [k, v] = [inner.slice(0, eq), inner.slice(eq + 1).replace(/"/g, '')];
    return n.attrs[k] === v;
  }
  if (sel.startsWith('.')) return n.classList.contains(sel.slice(1));
  if (sel === 'code') return n.tag === 'code';
  return false;
}

function querySelectorIn(root, sel) {
  const all = [];
  const walk = (n) => { (n.children || []).forEach((c) => { all.push(c); walk(c); }); };
  walk(root);
  return all.find((n) => sel.split(',').map((s) => s.trim()).some((s) => matchesSel(n, s))) || null;
}

function makeDoc() {
  const doc = {
    children: [],
    addEventListener() {},
    createElement: (t) => makeEl(t),
    documentElement: makeEl('html'),
  };
  doc.querySelector = (sel) => querySelectorIn(doc, sel);
  doc.querySelectorAll = (sel) => {
    const all = [];
    const walk = (n) => { (n.children || []).forEach((c) => { all.push(c); walk(c); }); };
    walk(doc);
    return all.filter((n) => sel.split(',').map((s) => s.trim()).some((s) => matchesSel(n, s)));
  };
  return doc;
}

function buildPageDom() {
  const doc = makeDoc();
  const primaryNav = makeEl('a');
  primaryNav.setAttribute('data-dl-primary', '');
  primaryNav.setAttribute('href', 'https://github.com/zhuzhaoyun/Molio/releases/latest');
  primaryNav.appendChild(Object.assign(makeEl('span'), { attrs: { 'data-dl-label': '' } }));
  const primaryHero = makeEl('a');
  primaryHero.setAttribute('data-dl-primary', '');
  primaryHero.setAttribute('href', 'https://github.com/zhuzhaoyun/Molio/releases/latest');
  primaryHero.appendChild(Object.assign(makeEl('span'), { attrs: { 'data-dl-label': '' } }));
  const hint = makeEl('p');
  hint.setAttribute('data-dl-hint', '');
  const panel = makeEl('div');
  panel.setAttribute('data-dl-panel', '');
  const rowWin = makeEl('div'); rowWin.setAttribute('data-dl-row', 'win');
  const rowMac = makeEl('div'); rowMac.setAttribute('data-dl-row', 'mac-arm64');
  const rowIntel = makeEl('div'); rowIntel.setAttribute('data-dl-row', 'mac-intel');
  const rowLinux = makeEl('div'); rowLinux.setAttribute('data-dl-row', 'linux');
  const rowMobile = makeEl('div'); rowMobile.setAttribute('data-dl-row', 'mobile');
  // 真实页面结构：docker-cmd 在 linux 行容器内部（评审 Critical #2 的修复结构）
  const dockerCmd = makeEl('div'); dockerCmd.classList.add('home-dl-docker-cmd');
  rowLinux.appendChild(dockerCmd);
  [rowWin, rowMac, rowIntel, rowLinux, rowMobile].forEach((n) => panel.appendChild(n));
  doc.children.push(primaryNav, primaryHero, hint, panel);
  return { doc, primaryNav, primaryHero, hint, panel, rowWin, rowMac, rowIntel, rowLinux, rowMobile, dockerCmd };
}

test('装配：两个 data-dl-primary（导航 + 首屏）同步更新（评审 Critical #1）', () => {
  const { doc, primaryNav, primaryHero } = buildPageDom();
  const release = mod.buildReleaseUrls('0.4.11');
  mod.applyViewModel(doc, mod.getOsViewModel('win', release), release);
  for (const p of [primaryNav, primaryHero]) {
    const label = p.children.find((c) => c.attrs['data-dl-label'] !== undefined);
    assert.equal(label.textContent, '下载 Windows 版', '两个主按钮都要更新文案');
    assert.equal(p.attrs.href, release.win, '两个主按钮都要换 OSS 直链');
    assert.equal(p.attrs['data-platform'], 'win');
  }
});

test('装配：mac-intel 状态保留锚点 href（不裸 a），并清掉 data-platform（评审 Important #5）', () => {
  const { doc, primaryNav } = buildPageDom();
  mod.applyViewModel(doc, mod.getOsViewModel('mac-intel', null), null);
  assert.equal(primaryNav.attrs.href, '#download', 'fragment 动作也要有 href（键盘可达 + 原生滚动）');
  assert.ok(!('data-platform' in primaryNav.attrs), '不残留 data-platform（避免误报埋点）');
});

test('装配：reorderPanel 不把 docker-cmd 顶到面板最前，且重复调用能复位默认顺序（评审 Critical #2）', () => {
  const { doc, panel, rowLinux, dockerCmd } = buildPageDom();
  const release = mod.buildReleaseUrls('0.4.11');
  mod.applyViewModel(doc, mod.getOsViewModel('mac-arm64', release), release);
  const kids = panel.children.map((c) => c.attrs['data-dl-row']);
  assert.equal(kids[0], 'mac-arm64', '置顶的是 mac 行');
  assert.equal(kids[kids.indexOf('linux')], 'linux');
  assert.ok(rowLinux.children.includes(dockerCmd), 'docker-cmd 始终在 linux 行容器内');
  // 第二次调用（unknown）→ 回到默认顺序
  mod.applyViewModel(doc, mod.getOsViewModel('unknown', release), release);
  const kids2 = panel.children.map((c) => c.attrs['data-dl-row']);
  assert.deepEqual(kids2, ['win', 'mac-arm64', 'mac-intel', 'linux', 'mobile'], 'unknown 状态恢复默认顺序: ' + JSON.stringify(kids2));
});

test('装配：is-current 行带「你的系统」标签（评审 Important #7）', () => {
  const { doc, panel } = buildPageDom();
  // 行内预置标签节点（与 index.html 结构一致）
  findByAttr(doc, 'data-dl-row').forEach((row) => {
    const tag = makeEl('span');
    tag.setAttribute('data-dl-tag', '');
    tag.setAttribute('hidden', '');
    row.appendChild(tag);
  });
  const release = mod.buildReleaseUrls('0.4.11');
  mod.applyViewModel(doc, mod.getOsViewModel('win', release), release);
  const winRow = findByAttr(doc, 'data-dl-row', 'win')[0];
  const macRow = findByAttr(doc, 'data-dl-row', 'mac-arm64')[0];
  const winTag = winRow.children.find((c) => c.hasAttribute('data-dl-tag'));
  const macTag = macRow.children.find((c) => c.hasAttribute('data-dl-tag'));
  assert.ok(winTag && !winTag.hasAttribute('hidden'), 'win 行标签可见');
  assert.ok(macTag && macTag.hasAttribute('hidden'), '非当前行标签隐藏');
});

test('UA-CH 细化不重复拉 latest.json，且用已缓存的 release 立即重渲染（评审 Important #6）', async () => {
  const { doc } = buildPageDom();
  let fetchCount = 0;
  const win = {
    location: { search: '' },
    navigator: {
      userAgent: 'Mozilla/5.0 Macintosh',
      platform: 'MacIntel',
      maxTouchPoints: 0,
      userAgentData: { getHighEntropyValues: async () => ({ platform: 'macOS', architecture: 'x86', mobile: false }) },
    },
    fetch: async () => { fetchCount++; return { ok: true, json: async () => ({ version: '0.4.11', updatedAt: '2026-12-11T04:46:45Z' }) }; },
    setTimeout,
    clearTimeout,
    AbortController: typeof AbortController === 'function' ? AbortController : undefined,
  };
  doc.createElement = (t) => { const e = makeEl(t); e.getContext = () => null; return e; };
  mod.initHomeDownload(doc, win);
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(fetchCount, 1, 'latest.json 只拉一次，UA-CH 细化用缓存重渲染');
  const primary = doc.querySelector('[data-dl-primary]');
  assert.equal(primary.attrs.href, '#download', 'Intel Mac 细化后立即切到查看安装方式');
});

test('?os= 带尾随垃圾不生效；iPad 仅凭 UA 也能识别（评审 Important #10）', () => {
  // search 是 '?os=win<script>'，UA 是 Linux：若 os= 被错误匹配成 win 就会返回 win
  assert.equal(mod.detectOsSync({ search: '?os=win<script>', userAgent: 'Mozilla/5.0 (X11; Linux x86_64)' }), 'linux', '非法 ?os= 值必须整段拒绝');
  assert.equal(mod.detectOsSync({ search: '?os=win_bad', userAgent: 'Mozilla/5.0 (X11; Linux x86_64)' }), 'linux');
  // iPadOS 桌面模式：platform 缺失/冻结时仅凭 UA + touch 判定
  assert.equal(mod.detectOsSync({ userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15', platform: '', maxTouchPoints: 5 }), 'mobile');
});

test('buildVerCopy：版本前缀独立拼装，不吞许可句（评审 Critical #4 的纯函数面）', () => {
  assert.equal(mod.buildVerCopy(mod.buildReleaseUrls('0.4.11'), '2026-12-11T04:46:45Z'), 'v0.4.11，2026 年 12 月 11 日更新。');
  assert.equal(mod.buildVerCopy(null, ''), '');
});

test('不确定 Mac 芯片或已知非 x64 Windows 时不推荐不匹配的包', () => {
  const release = mod.buildReleaseUrls('1.2.3');
  const mac = mod.getOsViewModel('mac-unknown', release);
  assert.equal(mac.primaryAction, '#download');
  assert.equal(mac.highlightRow, false);
  assert.equal(mod.refineOsFromUach('win', { platform: 'Windows', architecture: 'arm' }), 'unknown');
  assert.equal(mod.refineOsFromUach('win', { platform: 'Windows', architecture: 'x86', bitness: '32' }), 'unknown');
  assert.equal(mod.detectOsSync({ userAgent: 'Windows NT 10.0; ARM64' }), 'unknown');
  assert.equal(mod.detectOsSync({ userAgent: 'Darwin' }), 'unknown');
  assert.equal(mod.refineOsFromUach('mobile', { platform: 'macOS', architecture: 'arm' }), 'mobile');
  assert.equal(mod.refineOsFromUach('linux', { platform: 'Android', mobile: false }), 'mobile');
});

test('latest.json 只接受正式发布版本字符串，非法值保留 GitHub 兜底', () => {
  for (const value of [['1.2.3'], {}, '0.4.2-beta.1', '1.2.3-', '1.2.3+build', '1.2.3/xx', '01.2.3']) {
    assert.equal(mod.buildReleaseUrls(value), null, JSON.stringify(value));
  }
});

test('无 AbortController 的超时也能退出，迟到的版本信息不会替换兜底链接', async () => {
  const { doc, primaryHero, hint } = buildPageDom();
  let expire, respond;
  mod.initHomeDownload(doc, {
    location: { search: '?os=win' }, navigator: {},
    fetch: () => new Promise(resolve => { respond = resolve; }),
    setTimeout(fn) { expire = fn; },
  });
  expire();
  respond({ ok: true, json: async () => ({ version: '1.2.3' }) });
  await new Promise(resolve => setImmediate(resolve));
  assert.match(hint.textContent, /GitHub/);
  assert.equal(primaryHero.attrs.href, mod.GITHUB_RELEASES_LATEST);
});
