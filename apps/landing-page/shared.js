/**
 * Molio 全站公共脚本
 * - 注入悬浮二维码（装饰性元素）
 * - 滚动入场 reveal
 * - 首页锚点导航高亮
 * 无 canvas，尊重 prefers-reduced-motion。
 */
(function () {
  'use strict';

  // 脚本自身地址（求值期捕获；回调里 document.currentScript 为 null）。
  // 作为悬浮二维码的解析基准：根部署（/shared.js）、blog（../shared.js 解析后同址）、
  // SSR 商品页（/resource/*.html 加载 /shared.js）、本地 file:// 预览，全部落到正确路径。
  const SCRIPT_BASE = document.currentScript && document.currentScript.src;

  const prefersReduced = window.matchMedia('(prefers-reduced-motion: reduce)').matches;

  /* ---------- 2. 注入悬浮元素 ---------- */
  function injectFloaters() {
    if (document.getElementById('molio-floaters')) return;

    const customQr = document.body.dataset.floatQr;
    const customCaption = document.body.dataset.floatCaption;
    // 相对脚本位置解析：此前固定根绝对路径 '/images/qrcode.png'，
    // 在本地 file:// / 非根路径预览下解析到盘符根目录 → 裂图。
    const qrSrc = SCRIPT_BASE
      ? new URL(customQr || 'images/qrcode.png', SCRIPT_BASE).href
      : ((location.pathname.includes('/blog/') ? '../' : '') + (customQr || '/images/qrcode.png'));
    const caption = customCaption || '加入用户群';
    const altText = customCaption ? (customCaption + '二维码') : 'Molio 墨流用户交流群二维码';

    const wrap = document.createElement('div');
    wrap.id = 'molio-floaters';

    // 收起态胶囊模式（data-float-qr-mode="pill"）：默认只有一枚小胶囊，
    // 悬停 / 聚焦 / 点击才展开二维码弹层；未设置模式时兼容旧版卡片。
    if (document.body.dataset.floatQrMode === 'pill') {
      wrap.innerHTML = `
        <div class="float-qr-pill-wrap">
          <button type="button" class="float-qr-trigger" aria-expanded="false" aria-controls="float-qr-popover">
            <svg viewBox="0 0 24 24" aria-hidden="true"><path fill="currentColor" d="M8.7 7.2c2.9-2 6.6-1.6 8.9.7 1.6 1.7 2 4.2 1 6.3l.9 2.6-2.7-.9a6.5 6.5 0 0 1-3.1.8c-.6 0-1.2-.1-1.8-.2a7.5 7.5 0 0 1-2.5.4c-.5 0-1.1-.1-1.6-.2l-1.6.6.5-1.6A5.9 5.9 0 0 1 5.5 11c0-1.5.6-2.8 1.6-3.8Z"/></svg>
            <span>${customCaption || '加入交流群'}</span>
          </button>
          <div id="float-qr-popover" class="float-qr-popover" hidden>
            <img src="${qrSrc}" alt="${altText}" loading="lazy" width="144" height="144">
            <span class="float-qr-popover-caption">${customCaption ? '扫码咨询定制服务' : '安装答疑，获取版本通知'}</span>
          </div>
        </div>
      `;
      document.body.appendChild(wrap);

      // 最小桩（node:test）没有真实 DOM 事件，守卫后再绑事件。
      if (typeof wrap.querySelector !== 'function') return;
      const holder = wrap.querySelector('.float-qr-pill-wrap');
      const trigger = wrap.querySelector('.float-qr-trigger');
      const popover = wrap.querySelector('.float-qr-popover');
      if (!holder || !trigger || !popover) return;

      const setOpen = (open) => {
        trigger.setAttribute('aria-expanded', String(open));
        if (open) popover.removeAttribute('hidden');
        else popover.setAttribute('hidden', '');
      };
      const isOpen = () => !popover.hasAttribute('hidden');

      let openedByHover = false; // 桌面 hover 展开后，同一次悬停内的 click 不应再收起
      let pointerPressed = false; // 指针按下引发的聚焦不计入 focusin（开合交给 click）

      trigger.addEventListener('pointerdown', () => { pointerPressed = true; });

      trigger.addEventListener('click', (e) => {
        e.stopPropagation();
        pointerPressed = false;
        if (openedByHover) {
          openedByHover = false; // hover 已展开：这次点击只确认，不翻转
          return;
        }
        setOpen(!isOpen()); // 触屏 / 键盘 Enter：正常开合
      });
      trigger.addEventListener('keydown', (e) => {
        if (e.key === 'Escape' && isOpen()) { setOpen(false); openedByHover = false; trigger.focus(); }
      });
      document.addEventListener('click', (e) => {
        if (isOpen() && !holder.contains(e.target)) { setOpen(false); openedByHover = false; }
      });
      document.addEventListener('keydown', (e) => {
        if (e.key === 'Escape' && isOpen()) { setOpen(false); openedByHover = false; }
      });
      // 键盘 Tab 聚焦展开；焦点移出收起。指针按下引发的聚焦交给 click 处理，
      // 否则触屏 tap 的「聚焦→click」序列会变成开了又关。
      holder.addEventListener('focusin', () => {
        if (!pointerPressed) setOpen(true);
      });
      holder.addEventListener('focusout', (e) => {
        if (!holder.contains(e.relatedTarget)) { setOpen(false); openedByHover = false; }
      });
      // 桌面指针设备：悬停展开，移开收起（移动端纯点击不受影响）
      holder.addEventListener('pointerenter', (e) => {
        if (e.pointerType === 'mouse') { openedByHover = true; setOpen(true); }
      });
      holder.addEventListener('pointerleave', (e) => {
        if (e.pointerType === 'mouse' && !holder.contains(document.activeElement)) {
          openedByHover = false;
          setOpen(false);
        }
      });
      return;
    }

    wrap.innerHTML = `
      <div class="float-qr-wrap" aria-label="${altText}">
        <div class="float-qr-img">
          <img src="${qrSrc}" alt="${altText}" loading="lazy" width="90" height="90">
        </div>
        <div class="float-qr-caption">${caption}</div>
      </div>
    `;
    document.body.appendChild(wrap);
  }

  /* ---------- 3. 滚动 reveal ---------- */
  function initReveal() {
    const items = document.querySelectorAll('.reveal');
    if (!items.length) return;

    if (prefersReduced || typeof IntersectionObserver === 'undefined') return;

    const observer = new IntersectionObserver(
      (entries) => {
        entries.forEach(entry => {
          if (entry.isIntersecting) {
            entry.target.classList.add('in-view');
            observer.unobserve(entry.target);
          }
        });
      },
      { threshold: 0, rootMargin: '0px 0px -40px 0px' }
    );

    items.forEach(el => {
      if (el.getBoundingClientRect().top >= window.innerHeight) observer.observe(el);
    });
  }

  /* ---------- 4. 首页锚点高亮 ---------- */
  function initAnchorNav() {
    const anchors = document.querySelectorAll('[data-anchor]');
    const sections = document.querySelectorAll('section[id], .section[id]');
    if (!anchors.length || !sections.length) return;

    function updateActive() {
      let current = '';
      const halfVH = window.innerHeight / 2;
      sections.forEach(sec => {
        const rect = sec.getBoundingClientRect();
        if (rect.top <= halfVH && rect.bottom >= halfVH) {
          current = sec.id;
        }
      });
      anchors.forEach(a => {
        a.classList.toggle('active', a.getAttribute('href') === '#' + current);
      });
    }

    window.addEventListener('scroll', updateActive, { passive: true });
    updateActive();
  }

  /* ---------- 5. 移动端汉堡菜单（按钮由脚本注入，各页 HTML 无需改动） ---------- */
  function initMobileNav() {
    const nav = document.querySelector('.top-nav');
    const inner = nav && nav.querySelector('.nav-inner');
    const links = nav && nav.querySelector('.nav-links');
    if (!nav || !inner || !links || nav.querySelector('.nav-toggle')) return;

    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'nav-toggle';
    btn.setAttribute('aria-label', '打开菜单');
    btn.setAttribute('aria-expanded', 'false');
    btn.innerHTML = '<span class="nav-toggle-bar"></span><span class="nav-toggle-bar"></span><span class="nav-toggle-bar"></span>';
    // 按钮先于链接，展开后 Tab 自然进入导航，Shift+Tab 可回到按钮。
    if (!links.id) links.id = 'site-nav-links';
    btn.setAttribute('aria-controls', links.id);
    links.before(btn);

    function setOpen(open) {
      nav.classList.toggle('nav-open', open);
      btn.setAttribute('aria-expanded', String(open));
      btn.setAttribute('aria-label', open ? '关闭菜单' : '打开菜单');
      if (!open) links.dispatchEvent(new Event('nav-close'));
    }

    btn.addEventListener('click', function (e) {
      e.stopPropagation();
      setOpen(!nav.classList.contains('nav-open'));
    });

    // 点击链接 / 登录入口后收起面板
    links.addEventListener('click', function (e) {
      if (!e.target.closest('a, .nav-auth-btn')) return;
      const download = nav.classList.contains('nav-open') && e.target.closest('a[data-dl], a[data-platform]');
      setOpen(false);
      if (download) btn.focus();
    });

    document.addEventListener('click', function (e) {
      if (nav.classList.contains('nav-open') && !nav.contains(e.target)) setOpen(false);
    });
    document.addEventListener('focusin', function (e) {
      if (nav.classList.contains('nav-open') && !nav.contains(e.target)) setOpen(false);
    });
    document.addEventListener('keydown', function (e) {
      if (e.key !== 'Escape' || !nav.classList.contains('nav-open')) return;
      setOpen(false);
      btn.focus();
    });

    const mq = window.matchMedia('(min-width: 721px)');
    const onWiden = function (e) { if (e.matches) setOpen(false); };
    if (typeof mq.addEventListener === 'function') mq.addEventListener('change', onWiden);
    else if (typeof mq.addListener === 'function') mq.addListener(onWiden);
  }
  /* ---------- 初始化 ---------- */
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', run);
  } else {
    run();
  }

  function run() {
    injectFloaters();
    initReveal();
    initAnchorNav();
    initMobileNav();
  }
})();
