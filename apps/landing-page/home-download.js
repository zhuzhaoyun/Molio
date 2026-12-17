/**
 * Molio 首页设备自适应下载与交互装配（apps/landing-page/home-download.js）
 *
 * 职责（设计稿 docs/2026-12-14-homepage-redesign-design.md §6–§7）：
 *   1. 识别访客系统/芯片（?os= 覆盖 → UA-CH → UA 字符串 → WebGL 启发式）
 *   2. 按 §6.2 状态视图更新首屏与导航主按钮、提示行、下载面板行序/高亮/标签
 *   3. 拉取 latest.json 刷新版本号与 OSS 直链；失败时保持 GitHub Releases 兜底
 *   4. 分体按钮下拉菜单、命令复制按钮、图谱视频点击播放、GA4 埋点
 *
 * 纯函数可被 node:test 直接加载（读源码 + Function 包装，见 home-download.test.mjs）；
 * 浏览器中自动初始化。无第三方依赖，不写存储，不做服务端嗅探。
 */
(function () {
  'use strict';

  const GITHUB_RELEASES_LATEST = 'https://github.com/zhuzhaoyun/Molio/releases/latest';
  const OSS_BASE = 'https://molio-releases.oss-cn-guangzhou.aliyuncs.com/releases';

  const OS_WHITELIST = ['win', 'mac-arm64', 'mac-intel', 'linux', 'mobile'];
  const VERSION_RE = /^v?((?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*))$/; // latest.json 仅发布正式版
  const OS_OVERRIDE_RE = /(?:^|[?&])os=([^&#]*)/i;
  const DISCRETE_GPU_WORDS = ['intel', 'amd', 'radeon', 'nvidia'];
  const VIRTUAL_GPU_WORDS = ['paravirtual', 'swiftshader'];

  // 面板默认行序快照：UA-CH 二次重渲染时能复位（WeakMap 按面板节点缓存）
  const panelBaseOrder = typeof WeakMap === 'function' ? new WeakMap() : null;

  /* ---------- 识别 ---------- */

  // WebGL 渲染器探针：任何异常都吞掉，返回字符串或 null。
  function probeWebglRenderer(doc) {
    try {
      const canvas = doc.createElement('canvas');
      const gl = canvas.getContext('webgl') || canvas.getContext('experimental-webgl');
      if (!gl) return null;
      const ext = gl.getExtension('WEBGL_debug_renderer_info');
      const renderer = ext ? String(gl.getParameter(ext.UNMASKED_RENDERER_WEBGL)) : '';
      const lose = gl.getExtension('WEBGL_lose_context');
      if (lose) lose.loseContext();
      return renderer || null;
    } catch (e) {
      return null;
    }
  }

  function classifyMacGpu(renderer) {
    const s = String(renderer || '');
    if (!s) return 'mac-unknown';
    const sLower = s.toLowerCase();
    for (let i = 0; i < VIRTUAL_GPU_WORDS.length; i++) {
      if (sLower.indexOf(VIRTUAL_GPU_WORDS[i]) !== -1) return 'mac-unknown';
    }
    const looksApple = s.indexOf('Apple M') !== -1 || s.indexOf('Apple GPU') !== -1;
    const discrete = DISCRETE_GPU_WORDS.some(function (w) { return sLower.indexOf(w) !== -1; });
    if (looksApple && !discrete) return 'mac-arm64';
    if (discrete) return 'mac-intel';
    return 'mac-unknown';
  }

  // ?os= 覆盖：整段参数必须严格命中白名单（?os=win<script> 之类一律拒绝）
  function parseOsOverride(search) {
    const m = OS_OVERRIDE_RE.exec(String(search || ''));
    if (!m) return null;
    const v = String(m[1]).toLowerCase();
    return OS_WHITELIST.indexOf(v) !== -1 ? v : null;
  }

  /**
   * 同步识别。入参全部可注入，便于测试：
   *   { search, userAgent, platform, maxTouchPoints, webglRenderer }
   */
  function detectOsSync(env) {
    env = env || {};
    const override = parseOsOverride(env.search);
    if (override) return override;

    const ua = String(env.userAgent || '');
    const platform = String(env.platform || '');
    const touch = typeof env.maxTouchPoints === 'number' ? env.maxTouchPoints : 0;

    if (/Android|iPhone|iPad|iPod|Mobile/i.test(ua)) return 'mobile';
    // iPadOS 桌面模式：UA 报 Macintosh（platform 可能被冻结/缺失），带多点触控
    if (touch > 1 && (platform === 'MacIntel' || /Macintosh/i.test(ua))) return 'mobile';
    if (/\b(?:Windows|Win32|Win64)\b/i.test(ua)) {
      return /\b(?:ARM64|aarch64|i[3-6]86)\b/i.test(ua) ? 'unknown' : 'win';
    }
    if (/Linux|X11/i.test(ua)) return 'linux';
    if (/Mac/i.test(ua) || platform === 'MacIntel') return classifyMacGpu(env.webglRenderer);
    return 'unknown';
  }

  /**
   * UA-CH 异步细化。?os= 覆盖的排除在 initHomeDownload 层做（同步结果已是覆盖值）。
   */
  function refineOsFromUach(syncOs, uach) {
    if (!uach) return syncOs;
    const platform = String(uach.platform || '');
    const arch = String(uach.architecture || '');
    if (syncOs === 'mobile' || uach.mobile === true || platform === 'Android') return 'mobile';
    if (platform === 'Windows') {
      if ((arch && arch !== 'x86') || uach.bitness === '32') return 'unknown';
      return 'win';
    }
    if (platform === 'macOS') {
      if (arch === 'arm') return 'mac-arm64';
      if (arch === 'x86') return 'mac-intel';
      return syncOs === 'mac-unknown' || syncOs === 'unknown' ? 'mac-unknown' : syncOs;
    }
    if (platform === 'Chrome OS') return 'unknown';
    if (platform === 'Linux') return 'linux';
    return syncOs;
  }

  /* ---------- 版本与链接 ---------- */

  function buildReleaseUrls(version, ossBase) {
    if (typeof version !== 'string') return null;
    const m = VERSION_RE.exec(version.trim());
    if (!m) return null;
    const v = m[1];
    const base = ossBase || OSS_BASE;
    return {
      version: v,
      win: base + '/v' + v + '/Molio-Setup-' + v + '-windows.exe',
      mac: base + '/v' + v + '/Molio-' + v + '-mac-arm64.dmg'
    };
  }

  // updatedAt（ISO UTC）→ 上海时区「YYYY 年 M 月 D 日」；无法解析返回 ''。
  function formatShanghaiDate(isoString) {
    const ts = Date.parse(isoString);
    if (isNaN(ts)) return '';
    const shifted = new Date(ts + 8 * 3600 * 1000); // UTC+8，无夏令时
    return shifted.getUTCFullYear() + ' 年 ' + (shifted.getUTCMonth() + 1) + ' 月 ' + shifted.getUTCDate() + ' 日';
  }

  // 下载区版本前缀：许可句在 HTML 静态文本里，这里只拼「 vX.Y.Z，日期更新。」
  function buildVerCopy(release, updatedAt) {
    if (!release) return '';
    const dateStr = typeof updatedAt === 'string' ? formatShanghaiDate(updatedAt) : '';
    return 'v' + release.version + (dateStr ? '，' + dateStr + '更新。' : '。');
  }

  /* ---------- §6.2 状态视图 ---------- */

  function getOsViewModel(os, release) {
    const dl = release || { win: GITHUB_RELEASES_LATEST, mac: GITHUB_RELEASES_LATEST };
    switch (os) {
      case 'win':
        return { os: os, primaryLabel: '下载 Windows 版', primaryAction: dl.win, primaryPlatform: 'win', hintPrefix: 'Windows 安装包适用于 x64。', topRowKey: 'win', highlightRow: true };
      case 'mac-arm64':
        return { os: os, primaryLabel: '下载 macOS 版', primaryAction: dl.mac, primaryPlatform: 'mac', hintPrefix: '适用于搭载 Apple 芯片的 Mac。', topRowKey: 'mac-arm64', highlightRow: true };
      case 'mac-unknown':
        return { os: os, primaryLabel: '查看安装方式', primaryAction: '#download', primaryPlatform: null, hintPrefix: '请在「关于本机」中确认芯片。桌面安装包支持 Apple 芯片。', topRowKey: 'mac-arm64', highlightRow: false };
      case 'mac-intel':
        return { os: os, primaryLabel: '查看安装方式', primaryAction: '#download', primaryPlatform: null, hintPrefix: 'Intel Mac 暂无桌面安装包，可通过浏览器访问自建服务。', topRowKey: 'mac-intel', highlightRow: true };
      case 'linux':
        return { os: os, primaryLabel: '用 Docker 部署', primaryAction: '#download-docker', primaryPlatform: null, hintPrefix: 'Linux 可用 Docker 部署 Web 版。', topRowKey: 'linux', highlightRow: true };
      case 'mobile':
        return { os: os, primaryLabel: '在电脑上下载', primaryAction: '#download', primaryPlatform: null, hintPrefix: '请在 Windows x64 或 Apple 芯片 Mac 上下载。', topRowKey: 'mobile', highlightRow: false };
      default:
        return { os: 'unknown', primaryLabel: '下载 Molio', primaryAction: '#download', primaryPlatform: null, hintPrefix: '请选择 Windows x64、macOS（Apple 芯片）或 Docker 部署。', topRowKey: null, highlightRow: false };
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

  // 面板默认行序快照（首次调用时采集；之后每次从快照复位）
  function baseRowsOf(panel) {
    if (!panelBaseOrder) return Array.prototype.slice.call(panel.children);
    if (!panelBaseOrder.has(panel)) {
      panelBaseOrder.set(panel, Array.prototype.slice.call(panel.children));
    }
    return panelBaseOrder.get(panel).slice();
  }

  function reorderPanel(doc, vm) {
    const panel = doc.querySelector('[data-dl-panel]');
    if (!panel) return;
    const rows = Array.prototype.slice.call(panel.querySelectorAll('[data-dl-row]'));
    if (!rows.length) return;

    const noticeCard = panel.querySelector('[data-dl-notice]');
    const byKey = {};
    rows.forEach(function (row) { byKey[row.getAttribute('data-dl-row')] = row; });

    // 复位：非活动元素按快照顺序；置顶行随后插到最前
    let ordered = baseRowsOf(panel).filter(function (n) {
      return rows.indexOf(n) !== -1 || n === noticeCard;
    });

    rows.forEach(function (row) {
      row.classList.remove('is-current', 'is-notice');
      const tag = row.querySelector('[data-dl-tag]');
      if (tag) tag.setAttribute('hidden', '');
    });
    if (noticeCard) noticeCard.hidden = true;

    const anchor = vm.topRowKey ? byKey[vm.topRowKey] : null;
    if (anchor) {
      ordered = [anchor].concat(ordered.filter(function (n) { return n !== anchor; }));
      if (vm.highlightRow) {
        anchor.classList.add('is-current');
        const tag = anchor.querySelector('[data-dl-tag]');
        if (tag) tag.removeAttribute('hidden');
      }
    }

    if (vm.os === 'mac-intel' && byKey['mac-intel']) {
      byKey['mac-intel'].classList.add('is-notice');
    }
    if (vm.os === 'mobile' && noticeCard) {
      noticeCard.hidden = false;
      ordered = [noticeCard].concat(ordered.filter(function (n) { return n !== noticeCard; }));
    }

    ordered.forEach(function (node) {
      if (node.parentNode === panel) panel.appendChild(node);
    });
  }

  // 导航 + 首屏两个主按钮同步更新；fragment 动作保留原生锚点 href（键盘可达）
  function applyViewModel(doc, vm, release, failed) {
    Array.prototype.forEach.call(doc.querySelectorAll('[data-dl-primary]'), function (primary) {
      const labelEl = primary.querySelector('[data-dl-label]') || primary;
      labelEl.textContent = vm.primaryLabel;
      primary.setAttribute('href', vm.primaryAction);
      if (vm.primaryPlatform) primary.setAttribute('data-platform', vm.primaryPlatform);
      else primary.removeAttribute('data-platform');
    });

    const hint = doc.querySelector('[data-dl-hint]');
    if (hint) {
      let message = vm.hintPrefix;
      if (vm.primaryPlatform && release) message += ' v' + release.version;
      else if (vm.primaryPlatform && failed) message += '请到 GitHub 发布页选择安装包。';
      hint.textContent = message;
    }

    reorderPanel(doc, vm);
  }

  function fetchLatestRelease(win, cb) {
    const controller = typeof win.AbortController === 'function' ? new win.AbortController() : null;
    let done = false;
    const timer = win.setTimeout(function () {
      finish(null, '');
      if (controller) controller.abort();
    }, 6000);
    function finish(release, updatedAt) {
      if (done) return;
      done = true;
      if (typeof win.clearTimeout === 'function') win.clearTimeout(timer);
      cb(release, updatedAt);
    }
    if (typeof win.fetch !== 'function') return finish(null, '');
    win.fetch(OSS_BASE + '/latest.json', controller ? { signal: controller.signal } : {}).then(function (res) {
      if (!res.ok) throw new Error('HTTP ' + res.status);
      return res.json();
    }).then(function (data) {
      finish(data && buildReleaseUrls(data.version), data && data.updatedAt);
    }).catch(function () {
      finish(null, '');
    });
  }

  function wireSplitMenus(doc) {
    Array.prototype.forEach.call(doc.querySelectorAll('[data-split-toggle]'), function (toggle) {
      const holder = toggle.closest('[data-split-menu]') || toggle.parentElement;
      const menu = holder && holder.querySelector('[data-split-items]');
      if (!menu) return;
      const panel = holder.closest('.nav-links');

      function setOpen(open) {
        toggle.setAttribute('aria-expanded', String(open));
        menu.hidden = !open;
        // 只滚动导航面板。即使菜单因大字号换行，也保留按钮和焦点轮廓。
        if (open && panel && panel.closest('.nav-open')) {
          const offset = toggle.getBoundingClientRect().top - panel.getBoundingClientRect().top;
          panel.scrollTop += offset - 4;
        }
      }
      if (panel) panel.addEventListener('nav-close', function () { setOpen(false); });
      function isOpen() { return !menu.hasAttribute('hidden'); }

      toggle.addEventListener('click', function (e) {
        e.stopPropagation();
        setOpen(!isOpen());
      });
      holder.addEventListener('keydown', function (e) {
        if (e.key !== 'Escape' || !isOpen()) return;
        e.stopPropagation();
        setOpen(false);
        toggle.focus();
      });
      menu.addEventListener('click', function (e) {
        const item = e.target.closest('a, button');
        if (!item) return;
        setOpen(false);
        // 安装包下载后仍停在当前页。移动导航由外层菜单恢复焦点。
        if (item.hasAttribute('data-dl') && !holder.closest('.nav-open')) toggle.focus();
      });
      doc.addEventListener('click', function (e) {
        if (isOpen() && !holder.contains(e.target)) setOpen(false);
      });
      doc.addEventListener('focusin', function (e) {
        if (isOpen() && !holder.contains(e.target)) setOpen(false);
      });
    });
  }

  function wireCopyButtons(doc, win) {
    Array.prototype.forEach.call(doc.querySelectorAll('[data-copy-cmd]'), function (btn) {
      const targetSel = btn.getAttribute('data-copy-target');
      const source = targetSel ? doc.querySelector(targetSel) : btn.parentElement.querySelector('code');
      const label = btn.textContent;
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
    const plays = doc.querySelectorAll('[data-graph-play]');
    const stage = doc.querySelector('[data-graph-stage]');
    if (!plays.length || !stage) return;
    Array.prototype.forEach.call(plays, function (play) {
      play.addEventListener('click', function () {
        if (stage.querySelector('video')) return; // 已在播放
        const video = doc.createElement('video');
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
        const p = video.play();
        if (p && p.catch) p.catch(function () { /* 自动播放被拦时保持控件可手动播 */ });
      });
    });
  }

  function trackDownload(win, platform, position) {
    try {
      if (platform && typeof win.gtag === 'function') {
        win.gtag('event', 'download_click', { platform: platform, position: position || 'unknown' });
      }
    } catch (e) { /* 埋点失败静默 */ }
  }

  // 埋点在点击时读当前属性（UA-CH 细化后状态变化也能取到正确值）
  function wireDownloadTracking(doc, win) {
    Array.prototype.forEach.call(doc.querySelectorAll('[data-dl]'), function (a) {
      a.addEventListener('click', function () {
        trackDownload(win, a.getAttribute('data-dl'), 'panel');
      });
    });
    Array.prototype.forEach.call(doc.querySelectorAll('[data-dl-primary]'), function (a) {
      a.addEventListener('click', function () {
        trackDownload(win, a.getAttribute('data-platform'), 'hero');
      });
    });
  }

  function initHomeDownload(doc, win) {
    if (!doc || !doc.documentElement) return;

    const override = parseOsOverride(win.location.search);
    const hasOverride = !!override;

    const env = {
      search: win.location.search,
      userAgent: win.navigator.userAgent,
      platform: win.navigator.platform,
      maxTouchPoints: win.navigator.maxTouchPoints
    };
    let os = detectOsSync(env);
    if (os === 'mac-unknown') os = classifyMacGpu(probeWebglRenderer(doc));

    let failed = false;
    let currentRelease = null; // 全局只拉一次 latest.json，细化/重渲染共用
    applyViewModel(doc, getOsViewModel(os, null), null);
    wireSplitMenus(doc);
    wireCopyButtons(doc, win);
    wireGraphPlay(doc);
    wireDownloadTracking(doc, win);

    // 移动端说明卡：复制官网链接按钮
    const copySite = doc.querySelector('[data-copy-site-url]');
    if (copySite) {
      copySite.addEventListener('click', function () {
        const origin = win.location && win.location.origin && win.location.origin !== 'null'
          ? win.location.origin
          : 'https://molio.cn';
        copyTextSafe(origin + '/', win.navigator).then(function (ok) {
          if (ok) {
            copySite.textContent = '已复制';
            setTimeout(function () { copySite.textContent = '复制官网链接'; }, 2000);
          }
        });
      });
    }

    // UA-CH 异步细化：用缓存的 release 立即重渲染，不重复请求
    if (!hasOverride && win.navigator.userAgentData && typeof win.navigator.userAgentData.getHighEntropyValues === 'function') {
      win.navigator.userAgentData.getHighEntropyValues(['platform', 'architecture', 'bitness', 'mobile']).then(function (uach) {
        const refined = refineOsFromUach(os, uach);
        if (refined !== os) {
          os = refined;
          applyViewModel(doc, getOsViewModel(os, currentRelease), currentRelease, failed);
        }
      }).catch(function () { /* UA-CH 不可用时保持同步结果 */ });
    }

    fetchLatestRelease(win, function (release, updatedAt) {
      if (!release) {
        failed = true;
        const status = doc.querySelector('[data-dl-ver-copy]');
        if (status) status.textContent = '暂时无法读取版本信息，下载链接将打开 GitHub 最新发布页。';
        applyViewModel(doc, getOsViewModel(os, null), null, failed);
        return;
      }
      currentRelease = release;
      Array.prototype.forEach.call(doc.querySelectorAll('[data-dl="win"]'), function (a) { a.setAttribute('href', release.win); });
      Array.prototype.forEach.call(doc.querySelectorAll('[data-dl="mac"]'), function (a) { a.setAttribute('href', release.mac); });
      Array.prototype.forEach.call(doc.querySelectorAll('[data-dl-meta="ver"]'), function (el) { el.textContent = 'v' + release.version; });
      const verCopy = buildVerCopy(release, updatedAt);
      Array.prototype.forEach.call(doc.querySelectorAll('[data-dl-ver-copy]'), function (el) {
        el.textContent = verCopy;
      });
      applyViewModel(doc, getOsViewModel(os, release), release);
    });
  }

  /* ---------- 导出与自启 ---------- */

  const api = {
    GITHUB_RELEASES_LATEST: GITHUB_RELEASES_LATEST,
    OSS_BASE: OSS_BASE,
    probeWebglRenderer: probeWebglRenderer,
    detectOsSync: detectOsSync,
    parseOsOverride: parseOsOverride,
    refineOsFromUach: refineOsFromUach,
    buildReleaseUrls: buildReleaseUrls,
    formatShanghaiDate: formatShanghaiDate,
    buildVerCopy: buildVerCopy,
    getOsViewModel: getOsViewModel,
    copyTextSafe: copyTextSafe,
    applyViewModel: applyViewModel,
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
