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
