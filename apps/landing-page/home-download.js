/**
 * Molio 首页设备自适应下载与交互装配（apps/landing-page/home-download.js）
 *
 * 职责（设计稿 docs/2026-12-14-homepage-redesign-design.md §6–§7）：
 *   1. 识别访客系统/芯片（?os= 覆盖 → UA-CH → UA 字符串 → WebGL 启发式）
 *   2. 按 §6.2 状态视图更新首屏主按钮、提示行与下载面板行序/高亮
 *   3. 拉取 latest.json 刷新版本号与 OSS 直链；失败时保持 GitHub Releases 兜底
 *   4. 分体按钮下拉菜单、命令复制按钮、图谱视频点击播放、GA4 埋点
 *
 * 纯函数可被 node:test 直接加载（module.exports 守卫）；浏览器中自动初始化。
 * 无任何第三方依赖，不写存储，不做服务端嗅探。
 */
(function () {
  'use strict';

  var GITHUB_RELEASES_LATEST = 'https://github.com/zhuzhaoyun/Molio/releases/latest';
  var OSS_BASE = 'https://molio-releases.oss-cn-guangzhou.aliyuncs.com/releases';

  var OS_WHITELIST = ['win', 'mac-arm64', 'mac-intel', 'linux', 'mobile'];
  var VERSION_RE = /^v?(\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?)$/;
  var DISCRETE_GPU_WORDS = ['intel', 'amd', 'radeon', 'nvidia'];
  var VIRTUAL_GPU_WORDS = ['paravirtual', 'swiftshader'];

  /* ---------- 识别 ---------- */

  // WebGL 渲染器探针：任何异常都吞掉，返回字符串或 null。
  function probeWebglRenderer(doc) {
    try {
      var canvas = doc.createElement('canvas');
      var gl = canvas.getContext('webgl') || canvas.getContext('experimental-webgl');
      if (!gl) return null;
      var ext = gl.getExtension('WEBGL_debug_renderer_info');
      var renderer = ext ? String(gl.getParameter(ext.UNMASKED_RENDERER_WEBGL)) : '';
      if (gl.getExtension('WEBGL_lose_context')) gl.getExtension('WEBGL_lose_context').loseContext();
      return renderer || null;
    } catch (e) {
      return null;
    }
  }

  function classifyMacGpu(renderer) {
    var s = String(renderer || '');
    if (!s) return 'mac-unknown';
    var sLower = s.toLowerCase();
    for (var i = 0; i < VIRTUAL_GPU_WORDS.length; i++) {
      if (sLower.indexOf(VIRTUAL_GPU_WORDS[i]) !== -1) return 'mac-unknown';
    }
    var looksApple = s.indexOf('Apple M') !== -1 || s.indexOf('Apple GPU') !== -1;
    var discrete = DISCRETE_GPU_WORDS.some(function (w) { return sLower.indexOf(w) !== -1; });
    if (looksApple && !discrete) return 'mac-arm64';
    if (discrete) return 'mac-intel';
    return 'mac-unknown';
  }

  /**
   * 同步识别。入参全部可注入，便于测试：
   *   { search, userAgent, platform, maxTouchPoints, webglRenderer }
   */
  function detectOsSync(env) {
    env = env || {};
    var search = env.search || '';
    var override = /(?:^|[?&])os=([a-z0-9-]*)/i.exec(search);
    if (override && OS_WHITELIST.indexOf(override[1]) !== -1) return override[1];

    var ua = String(env.userAgent || '');
    var platform = String(env.platform || '');
    var touch = typeof env.maxTouchPoints === 'number' ? env.maxTouchPoints : 0;

    if (/Android|iPhone|iPad|iPod|Mobile/i.test(ua)) return 'mobile';
    // iPadOS 桌面模式：UA 报 Macintosh，但带多点触控
    if (platform === 'MacIntel' && touch > 1) return 'mobile';
    if (/Win/i.test(ua)) return 'win';
    if (/Linux|X11/i.test(ua)) return 'linux';
    if (/Mac/i.test(ua) || platform === 'MacIntel') return classifyMacGpu(env.webglRenderer);
    return 'unknown';
  }

  /**
   * UA-CH 异步细化。?os= 覆盖的排除在 initHomeDownload 层做（同步结果已是覆盖值）。
   */
  function refineOsFromUach(syncOs, uach) {
    if (!uach) return syncOs;
    var platform = String(uach.platform || '');
    var arch = String(uach.architecture || '');
    if (uach.mobile === true) return 'mobile';
    if (platform === 'Windows') return 'win';
    if (platform === 'macOS') {
      if (arch === 'arm') return 'mac-arm64';
      if (arch === 'x86') return 'mac-intel';
      return syncOs === 'mac-unknown' || syncOs === 'unknown' ? 'mac-unknown' : syncOs;
    }
    if (platform === 'Linux' || platform === 'Chrome OS') return 'linux';
    return syncOs;
  }

  /* ---------- 版本与链接 ---------- */

  function buildReleaseUrls(version, ossBase) {
    var m = VERSION_RE.exec(String(version == null ? '' : version).trim());
    if (!m) return null;
    var v = m[1];
    var base = ossBase || OSS_BASE;
    return {
      version: v,
      win: base + '/v' + v + '/Molio-Setup-' + v + '-windows.exe',
      mac: base + '/v' + v + '/Molio-' + v + '-mac-arm64.dmg'
    };
  }

  // updatedAt（ISO UTC）→ 上海时区「YYYY 年 M 月 D 日」；无法解析返回 ''。
  function formatShanghaiDate(isoString) {
    var ts = Date.parse(isoString);
    if (isNaN(ts)) return '';
    var shifted = new Date(ts + 8 * 3600 * 1000); // UTC+8，无夏令时
    return shifted.getUTCFullYear() + ' 年 ' + (shifted.getUTCMonth() + 1) + ' 月 ' + shifted.getUTCDate() + ' 日';
  }

  /* ---------- §6.2 状态视图 ---------- */

  function getOsViewModel(os, release) {
    var dl = release || { win: GITHUB_RELEASES_LATEST, mac: GITHUB_RELEASES_LATEST };
    switch (os) {
      case 'win':
        return {
          os: os,
          primaryLabel: '下载 Windows 版',
          primaryAction: dl.win,
          primaryPlatform: 'win',
          hintPrefix: '已识别你的系统：Windows（64 位）。',
          topRowKey: 'win',
          highlightRow: true
        };
      case 'mac-arm64':
        return {
          os: os,
          primaryLabel: '下载 macOS 版',
          primaryAction: dl.mac,
          primaryPlatform: 'mac',
          hintPrefix: '已识别你的系统：macOS（Apple 芯片）。',
          topRowKey: 'mac-arm64',
          highlightRow: true
        };
      case 'mac-unknown':
        return {
          os: os,
          primaryLabel: '下载 macOS 版',
          primaryAction: dl.mac,
          primaryPlatform: 'mac',
          hintPrefix: '已识别你的系统：macOS。桌面安装包支持 Apple 芯片。',
          topRowKey: 'mac-arm64',
          highlightRow: true
        };
      case 'mac-intel':
        return {
          os: os,
          primaryLabel: '查看安装方式',
          primaryAction: '#download',
          primaryPlatform: null,
          hintPrefix: '你的 Mac 使用 Intel 芯片，桌面安装包暂只支持 Apple 芯片。',
          topRowKey: 'mac-intel',
          highlightRow: true
        };
      case 'linux':
        return {
          os: os,
          primaryLabel: '用 Docker 部署',
          primaryAction: '#download-docker',
          primaryPlatform: null,
          hintPrefix: '已识别你的系统：Linux，可以用 Docker 部署。',
          topRowKey: 'linux',
          highlightRow: true
        };
      case 'mobile':
        return {
          os: os,
          primaryLabel: '在电脑上下载',
          primaryAction: '#download',
          primaryPlatform: null,
          hintPrefix: 'Molio 是桌面应用，请在 Windows 或 Mac 上下载。',
          topRowKey: 'mobile',
          highlightRow: false
        };
      default:
        return {
          os: 'unknown',
          primaryLabel: '下载 Molio',
          primaryAction: '#download',
          primaryPlatform: null,
          hintPrefix: '支持 Windows、macOS（Apple 芯片）和 Docker 部署。',
          topRowKey: null,
          highlightRow: false
        };
    }
  }

  /* ---------- 复制 ---------- */

  function copyTextSafe(text, nav) {
    return new Promise(function (resolve) {
      try {
        if (!nav || !nav.clipboard || typeof nav.clipboard.writeText !== 'function') {
          resolve(false);
          return;
        }
        nav.clipboard.writeText(text).then(
          function () { resolve(true); },
          function () { resolve(false); }
        );
      } catch (e) {
        resolve(false);
      }
    });
  }

  /* ---------- DOM 装配 ---------- */

  function isFragment(action) {
    return typeof action === 'string' && action.charAt(0) === '#';
  }

  function applyViewModel(doc, vm, release) {
    var primary = doc.querySelector('[data-dl-primary]');
    if (primary) {
      var labelEl = primary.querySelector('[data-dl-label]') || primary;
      labelEl.textContent = vm.primaryLabel;
      if (isFragment(vm.primaryAction)) {
        primary.removeAttribute('href');
        primary.setAttribute('data-scroll-target', vm.primaryAction);
      } else {
        primary.setAttribute('href', vm.primaryAction);
        primary.setAttribute('data-platform', vm.primaryPlatform || '');
        primary.removeAttribute('data-scroll-target');
      }
    }

    var hint = doc.querySelector('[data-dl-hint]');
    if (hint) {
      var suffix = release ? 'v' + release.version + '，免费开源。' : '';
      hint.textContent = vm.hintPrefix + suffix;
    }

    reorderPanel(doc, vm);
  }

  function reorderPanel(doc, vm) {
    var panel = doc.querySelector('[data-dl-panel]');
    if (!panel) return;
    var rows = Array.prototype.slice.call(panel.querySelectorAll('[data-dl-row]'));
    if (!rows.length) return;

    var noticeCard = panel.querySelector('[data-dl-notice]');
    var byKey = {};
    rows.forEach(function (row) { byKey[row.getAttribute('data-dl-row')] = row; });

    // 复位：按 HTML 原始顺序（panel 内先出现的在前）
    var ordered = rows.slice().sort(function (a, b) {
      return Array.prototype.indexOf.call(panel.children, a) - Array.prototype.indexOf.call(panel.children, b);
    });

    rows.forEach(function (row) {
      row.classList.remove('is-current', 'is-notice');
      row.removeAttribute('data-current');
    });
    if (noticeCard) noticeCard.hidden = true;

    var anchor = vm.topRowKey ? byKey[vm.topRowKey] : null;
    if (anchor) {
      ordered = [anchor].concat(ordered.filter(function (r) { return r !== anchor; }));
      if (vm.highlightRow) {
        anchor.classList.add('is-current');
        anchor.setAttribute('data-current', '');
      }
    }

    if (vm.os === 'mac-intel' && byKey['mac-intel']) {
      byKey['mac-intel'].classList.add('is-notice');
    }
    if (vm.os === 'mobile' && noticeCard) {
      noticeCard.hidden = false;
      ordered = [noticeCard].concat(ordered);
    }

    ordered.forEach(function (node) {
      if (node.parentNode === panel) panel.appendChild(node);
    });
  }

  function fetchLatestRelease(win, cb) {
    var controller = null;
    var options = {};
    if (typeof win.AbortController === 'function') {
      controller = new win.AbortController();
      options.signal = controller.signal;
      setTimeout(function () { controller.abort(); }, 6000);
    }
    win.fetch(OSS_BASE + '/latest.json', options).then(function (res) {
      if (!res.ok) throw new Error('HTTP ' + res.status);
      return res.json();
    }).then(function (data) {
      var release = data && data.version ? buildReleaseUrls(data.version) : null;
      cb(release, data && data.updatedAt ? String(data.updatedAt) : '');
    }).catch(function () {
      cb(null, '');
    });
  }

  function wireSplitMenus(doc) {
    Array.prototype.forEach.call(doc.querySelectorAll('[data-split-toggle]'), function (toggle) {
      var holder = toggle.closest('[data-split-menu]') || toggle.parentElement;
      var menu = holder && holder.querySelector('[data-split-items]');
      if (!menu) return;

      function setOpen(open) {
        toggle.setAttribute('aria-expanded', String(open));
        if (open) menu.removeAttribute('hidden');
        else menu.setAttribute('hidden', '');
      }
      function isOpen() { return !menu.hasAttribute('hidden'); }

      toggle.addEventListener('click', function (e) {
        e.stopPropagation();
        setOpen(!isOpen());
      });
      toggle.addEventListener('keydown', function (e) {
        if (e.key === 'Escape' && isOpen()) { setOpen(false); toggle.focus(); }
      });
      menu.addEventListener('click', function (e) {
        if (e.target.closest('a, button')) setOpen(false);
      });
      doc.addEventListener('click', function (e) {
        if (isOpen() && !holder.contains(e.target)) setOpen(false);
      });
      doc.addEventListener('keydown', function (e) {
        if (e.key === 'Escape' && isOpen()) setOpen(false);
      });
    });
  }

  function wireCopyButtons(doc, win) {
    Array.prototype.forEach.call(doc.querySelectorAll('[data-copy-cmd]'), function (btn) {
      var targetSel = btn.getAttribute('data-copy-target');
      var source = targetSel ? doc.querySelector(targetSel) : btn.parentElement.querySelector('code');
      var label = btn.textContent;
      btn.addEventListener('click', function () {
        if (!source) return;
        copyTextSafe(source.textContent, win.navigator).then(function (ok) {
          if (!ok) return;
          btn.textContent = '已复制';
          btn.classList.add('is-copied');
          setTimeout(function () {
            btn.textContent = label;
            btn.classList.remove('is-copied');
          }, 2000);
        });
      });
    });
  }

  function wireGraphPlay(doc) {
    var plays = doc.querySelectorAll('[data-graph-play]');
    var stage = doc.querySelector('[data-graph-stage]');
    if (!plays.length || !stage) return;
    Array.prototype.forEach.call(plays, function (play) {
      play.addEventListener('click', function () {
        if (stage.querySelector('video')) return; // 已在播放
        var video = doc.createElement('video');
        video.controls = true;
        video.autoplay = true;
        video.playsInline = true;
        video.setAttribute('playsinline', '');
        video.src = 'videos/zizhitongjian-overview-v2.mp4';
        video.setAttribute('aria-label', '《资治通鉴》知识库演示视频');
        video.className = 'home-graph-video';
        stage.innerHTML = '';
        stage.appendChild(video);
        Array.prototype.forEach.call(plays, function (p2) { p2.hidden = true; });
        var p = video.play();
        if (p && p.catch) p.catch(function () { /* 自动播放被拦时保持控件可手动播 */ });
      });
    });
  }

  function trackDownload(win, platform, position) {
    try {
      if (typeof win.gtag === 'function') {
        win.gtag('event', 'download_click', { platform: platform || 'unknown', position: position || 'unknown' });
      }
    } catch (e) { /* 埋点失败静默 */ }
  }

  function wireDownloadTracking(doc, win) {
    Array.prototype.forEach.call(doc.querySelectorAll('[data-dl]'), function (a) {
      a.addEventListener('click', function () {
        trackDownload(win, a.getAttribute('data-dl'), 'panel');
      });
    });
    Array.prototype.forEach.call(doc.querySelectorAll('[data-dl-primary][data-platform]'), function (a) {
      a.addEventListener('click', function () {
        trackDownload(win, a.getAttribute('data-platform'), 'hero');
      });
    });
    // mac-intel / linux / mobile / unknown 状态：主按钮变页内滚动
    Array.prototype.forEach.call(doc.querySelectorAll('[data-dl-primary][data-scroll-target]'), function (a) {
      a.addEventListener('click', function (e) {
        e.preventDefault();
        var target = doc.querySelector(a.getAttribute('data-scroll-target'));
        if (target) target.scrollIntoView({ behavior: 'smooth', block: 'start' });
      });
    });
  }

  function initHomeDownload(doc, win) {
    if (!doc || !doc.documentElement) return;

    var hasOverride = OS_WHITELIST.indexOf((/(?:^|[?&])os=([a-z0-9-]*)/i.exec(win.location.search || '') || [])[1] || '') !== -1;

    var webgl = hasOverride ? null : probeWebglRenderer(doc);
    var os = detectOsSync({
      search: win.location.search,
      userAgent: win.navigator.userAgent,
      platform: win.navigator.platform,
      maxTouchPoints: win.navigator.maxTouchPoints,
      webglRenderer: webgl
    });

    applyViewModel(doc, getOsViewModel(os, null), null);
    wireSplitMenus(doc);
    wireCopyButtons(doc, win);
    wireGraphPlay(doc);
    wireDownloadTracking(doc, win);

    // 移动端说明卡：复制官网链接按钮
    var copySite = doc.querySelector('[data-copy-site-url]');
    if (copySite) {
      copySite.addEventListener('click', function () {
        copyTextSafe(win.location.origin + '/', win.navigator).then(function (ok) {
          if (ok) {
            copySite.textContent = '已复制';
            setTimeout(function () { copySite.textContent = '复制官网链接'; }, 2000);
          }
        });
      });
    }

    if (!hasOverride && win.navigator.userAgentData && typeof win.navigator.userAgentData.getHighEntropyValues === 'function') {
      win.navigator.userAgentData.getHighEntropyValues(['platform', 'architecture', 'mobile']).then(function (uach) {
        var refined = refineOsFromUach(os, uach);
        if (refined !== os) {
          os = refined;
          fetchLatestRelease(win, function (release) {
            applyViewModel(doc, getOsViewModel(os, release), release);
          });
        }
      }).catch(function () { /* UA-CH 不可用时保持同步结果 */ });
    }

    fetchLatestRelease(win, function (release, updatedAt) {
      if (!release) return; // 保持 GitHub 兜底与静态文案
      Array.prototype.forEach.call(doc.querySelectorAll('[data-dl="win"]'), function (a) { a.setAttribute('href', release.win); });
      Array.prototype.forEach.call(doc.querySelectorAll('[data-dl="mac"]'), function (a) { a.setAttribute('href', release.mac); });
      Array.prototype.forEach.call(doc.querySelectorAll('[data-dl-meta="ver"]'), function (el) { el.textContent = 'v' + release.version; });
      var dateStr = updatedAt ? formatShanghaiDate(updatedAt) : '';
      Array.prototype.forEach.call(doc.querySelectorAll('[data-dl-ver-copy]'), function (el) {
        el.textContent = 'v' + release.version + (dateStr ? '，' + dateStr + '更新。' : '。');
      });
      applyViewModel(doc, getOsViewModel(os, release), release);
    });
  }

  /* ---------- 导出与自启 ---------- */

  var api = {
    GITHUB_RELEASES_LATEST: GITHUB_RELEASES_LATEST,
    OSS_BASE: OSS_BASE,
    probeWebglRenderer: probeWebglRenderer,
    detectOsSync: detectOsSync,
    refineOsFromUach: refineOsFromUach,
    buildReleaseUrls: buildReleaseUrls,
    formatShanghaiDate: formatShanghaiDate,
    getOsViewModel: getOsViewModel,
    copyTextSafe: copyTextSafe,
    initHomeDownload: initHomeDownload
  };

  if (typeof module === 'object' && module.exports) {
    module.exports = api;
    return;
  }
  if (typeof document !== 'undefined') {
    initHomeDownload(document, window);
  }
})();
