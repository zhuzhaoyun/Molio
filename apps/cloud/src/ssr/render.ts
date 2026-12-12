import { marketCatalogView } from '@molio/contracts';
// apps/cloud/src/ssr/render.ts
// 商品详情页 / 动态 sitemap 的服务端渲染（设计：docs/2026-09-01-ssr-product-pages-design.md）。
// 纯函数模块：只吃 MarketListing 吐字符串，不发请求、不碰时钟 → 可单测。
//
// 两条消费方：
//   1. 搜索引擎 / AI 爬虫 —— 不执行 JS，HTML 必须自带完整内容与结构化数据；
//   2. 真实用户 —— 同一份 HTML 是购买转化页：按钮/登录/支付交互由
//      /resource-hydrate.js（官网静态文件）读内嵌 __LISTING__ 激活（渐进增强）。
//
// 安全：商品 name/summary/tags 等是用户提交内容，拼 HTML 一律过 escapeHtml；
// 内嵌 JSON 额外把 '<' 转成 < 防 </script> 逃逸。

import type {
  MarketContent, MarketContentDelivery, MarketContentFact, MarketContentPositioning,
  MarketContentQuestion, MarketContentReview, MarketContentSample, MarketContentTheme,
  MarketListing,
} from '@molio/contracts';

export const SITE_BASE = 'https://molio.cn';
// 与官网 resources-data.js 的 MOLIO_PAY_BASE 保持一致（支付后端正式域名）
export const PAY_BASE = 'https://pay.molio.cn';

/** 商品页规范地址（canonical / sitemap / og:url 共用） */
export function productUrl(id: string): string {
  return `${SITE_BASE}/resource/${id}.html`;
}

/** HTML 转义：与官网 resource.html 的 esc() 同一张表 */
export function escapeHtml(s: unknown): string {
  return String(s).replace(/[&<>"']/g, (c) => (
    { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c] ?? c
  ));
}

/** 内嵌 <script> 的 JSON：转掉 '<' 防用户内容里的 </script> 截断脚本块 */
export function safeJson(v: unknown): string {
  return JSON.stringify(v).replace(/</g, '\\u003c');
}

/** meta description：摘要折叠换行后按码点截断（中文 1 字符 = 1 码点） */
export function metaDescription(summary: string, max = 150): string {
  const flat = summary.replace(/\s+/g, ' ').trim();
  const cps = Array.from(flat);
  return cps.length > max ? cps.slice(0, max).join('') + '…' : flat;
}

function formatPriceYuan(cents: number): string {
  return String(cents / 100);
}

function formatSize(bytes: number | null): string {
  if (bytes == null) return '—';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function formatDate(iso: string | null): string {
  if (!iso) return '—';
  const d = new Date(iso);
  if (isNaN(d.getTime())) return escapeHtml(iso);
  const mm = d.getMonth() + 1;
  const dd = d.getDate();
  return `${d.getFullYear()}-${mm < 10 ? '0' + mm : mm}-${dd < 10 ? '0' + dd : dd}`;
}

// ── 结构化数据 ──

function productJsonLd(m: MarketListing): string {
  const content = m.content ?? null;
  const image = m.previews.length > 0 ? m.previews : [`${SITE_BASE}/images/brand.webp`];
  const ld = {
    '@context': 'https://schema.org',
    '@type': 'Product',
    name: m.name,
    description: content?.seo?.description ?? metaDescription(m.summary, 500),
    // 同义/别称（如「高中数学知识图谱」）：schema.org Thing 的标准属性，
    // Google 与 AI 搜索用它把用户的另一种说法映射到这份资源上。
    ...(content?.seo?.aliases?.length ? { alternateName: content.seo.aliases } : {}),
    // 检索词（同义词/简称）也让结构化数据能读到，而不只是页面上一个可见标签：
    // AI 摘录与 Google 实体匹配都会用到 Product.keywords。
    ...(m.tags.length > 0 ? { keywords: m.tags.join(', ') } : {}),
    image,
    sku: m.id,
    brand: { '@type': 'Brand', name: 'Molio 墨流' },
    // 以下都是页面上已经可见的事实（侧栏、事实卡与分类标签）。
    ...(m.category?.name ? { category: m.category.name } : {}),
    ...(m.updatedAt ? { dateModified: m.updatedAt } : {}),
    itemCondition: 'https://schema.org/NewCondition',
    additionalProperty: [
      { '@type': 'PropertyValue', name: '交付形式', value: content?.delivery.format ?? 'Markdown 文件夹（.zip）' },
      { '@type': 'PropertyValue', name: '兼容', value: 'Molio / Obsidian' },
      ...(m.resourceType?.name
        ? [{ '@type': 'PropertyValue', name: '资源类型', value: m.resourceType.name }]
        : []),
      ...(content?.facts ?? []).map((f) => ({ '@type': 'PropertyValue', name: f.label, value: f.value })),
    ],
    offers: {
      '@type': 'Offer',
      url: productUrl(m.id),
      priceCurrency: 'CNY',
      price: (m.priceCents / 100).toFixed(2),
      availability: 'https://schema.org/InStock',
    },
  };
  return `<script type="application/ld+json">${safeJson(ld)}</script>`;
}

function breadcrumbJsonLd(m: MarketListing): string {
  const ld = {
    '@context': 'https://schema.org',
    '@type': 'BreadcrumbList',
    itemListElement: [
      { '@type': 'ListItem', position: 1, name: '首页', item: `${SITE_BASE}/` },
      { '@type': 'ListItem', position: 2, name: '资源库', item: `${SITE_BASE}/resources.html` },
      { '@type': 'ListItem', position: 3, name: m.name, item: productUrl(m.id) },
    ],
  };
  return `<script type="application/ld+json">${safeJson(ld)}</script>`;
}

/** FAQPage 只表达页面上真实可见的知识问答；没有问答时不输出。 */
function faqJsonLd(m: MarketListing): string {
  const qs = m.content?.questions ?? [];
  if (qs.length === 0) return '';
  const ld = {
    '@context': 'https://schema.org',
    '@type': 'FAQPage',
    mainEntity: qs.map((q) => ({
      '@type': 'Question',
      name: q.question,
      acceptedAnswer: { '@type': 'Answer', text: q.answer },
    })),
  };
  return `<script type="application/ld+json">${safeJson(ld)}</script>`;
}

// ── 页面骨架（与官网静态页同款 nav/footer；资源引用一律根相对路径，页面在 /resource/ 目录下）──

const NAV = `
<nav class="top-nav" aria-label="主导航">
  <div class="nav-inner">
    <a href="/index.html" class="nav-logo"><img class="logo-icon-sm" src="/images/new/black.png" alt="Molio" /> Molio</a>
    <div class="nav-links">
      <a href="/index.html" class="nav-link">首页</a>
      <a href="/resources.html" class="nav-link active">资源</a>
      <a href="/blog/index.html" class="nav-link">博客</a>
      <a href="/enterprise.html" class="nav-link">定制服务</a>
      <span id="nav-auth"></span><a href="https://github.com/zhuzhaoyun/Molio" target="_blank" rel="noopener noreferrer" class="nav-gh" aria-label="GitHub 仓库"><svg viewBox="0 0 24 24"><path d="M12 0c-6.626 0-12 5.373-12 12 0 5.302 3.438 9.8 8.207 11.387.599.111.793-.261.793-.577v-2.234c-3.338.726-4.033-1.416-4.033-1.416-.546-1.387-1.333-1.756-1.333-1.756-1.089-.745.083-.729.083-.729 1.205.084 1.839 1.237 1.839 1.237 1.07 1.834 2.807 1.304 3.492.997.107-.775.418-1.305.762-1.604-2.665-.305-5.467-1.334-5.467-5.931 0-1.311.469-2.381 1.236-3.221.124-.303-.535-1.524.117-3.176 0 0 1.008-.322 3.301 1.23.957-.266 1.983-.399 3.003-.404 1.02.005 2.047.138 3.006.404 2.291-1.552 3.297-1.23 3.297-1.23.653 1.653.242 2.874.118 3.176.77.84 1.235 1.102 1.235 3.221 0 4.609-2.807 5.624-5.479 5.921.43.372.823 1.102.823 2.222v3.293c0 .319.192.694.801.576 4.765-1.589 8.199-6.086 8.199-11.386 0-6.627-5.373-12-12-12z"/></svg></a>
    </div>
  </div>
</nav>`;

const FOOTER = `
<footer class="site-footer">
  <div class="footer-inner">
    <div class="footer-brand">
      <a href="/index.html" class="footer-logo"><img class="logo-icon-sm" src="/images/new/black.png" alt="Molio" /> Molio</a>
      <p>兼容 Obsidian 的本地 AI 知识库。内置 Claude Code 图形界面、微信 AI 助手和 Chrome Web Clipper，数据全在你自己电脑上。</p>
    </div>
    <div class="footer-links">
      <h4>产品</h4>
      <a href="/index.html">首页</a>
      <a href="/resources.html">资源</a>
      <a href="/enterprise.html">定制服务</a>
      <a href="https://github.com/zhuzhaoyun/Molio" target="_blank" rel="noopener noreferrer">GitHub 开源</a>
    </div>
    <div class="footer-links">
      <h4>资源</h4>
      <a href="https://www.bilibili.com/video/BV1M68H6nEGs/" target="_blank" rel="noopener noreferrer">2 分钟上手视频</a>
      <a href="/resources.html">现成知识底座</a>
      <a href="https://github.com/zhuzhaoyun/Molio/issues" target="_blank" rel="noopener noreferrer">问题反馈</a>
    </div>
    <div class="footer-links">
      <h4>关于</h4>
      <a href="/blog/index.html">博客</a>
      <a href="/privacy.html">隐私政策</a>
      <a href="https://beian.miit.gov.cn/" target="_blank" rel="noopener noreferrer">粤ICP备2023134483号-4</a>
    </div>
  </div>
  <div class="footer-bottom">
    <span>© 2026 Molio 墨流. 基于 MIT 协议开源.</span>
    <span>Molio 墨流 — 兼容 Obsidian 的本地知识库 + Claude Code GUI + 微信 AI 助手，数据全在你自己电脑上</span>
  </div>
</footer>`;

// GA4 + 百度统计：与官网静态页同款（行为分析不因换页断档）
const ANALYTICS = `
<script async src="https://www.googletagmanager.com/gtag/js?id=G-X6LMX9VR0Y"></script>
<script>
  window.dataLayer = window.dataLayer || [];
  function gtag(){dataLayer.push(arguments);}
  gtag('js', new Date());
  gtag('config', 'G-X6LMX9VR0Y');
</script>
<script>
var _hmt = _hmt || [];
(function() {
  var hm = document.createElement("script");
  hm.src = "https://hm.baidu.com/hm.js?887d065c4dc67dfb05913b2e131a44a3";
  var s = document.getElementsByTagName("script")[0];
  s.parentNode.insertBefore(hm, s);
})();
</script>`;

// ── 商品页 ──

/** 购买/下载 CTA：按付费形态三选一（与旧 resource.html renderMarketDetail 同逻辑） */
/** 通用交付边界（2026-10-08 补）。
 *
 *  为什么放模板：这一类边界本来写在 15 份商品页**文案**里（每件措辞不同），
 *  但那要卖家逐个粘贴。而**这一条对全部 17 件都成立** ——
 *  本库 2026-10-08 实测：17 个商品页登记的交付格式**全部是「Markdown（.zip）」**
 *  （`curl` 逐页取 `<span class="k">格式</span>` 的登记值）。
 *
 *  与商品**目录/条目数**无关，所以不涉及那些还在核的口径问题。
 *  商品特有的边界（图纸不是识别软件、PCB 不含 MES、妇产超声不是诊断工具、
 *  广东高考不是填报工具、古典诗文/金瓶梅不含全文）**仍走文案**，此处不替代它们。 */
const DELIVERY_BOUNDARY = `<p class="res-boundary"><strong>这是一份 Markdown 知识资料，不是可运行的软件</strong>，
        不包含程序、模型权重或 AI 调用服务。买到的是一个解压即可阅读的文件夹。</p>
      <p class="res-boundary">解压后，Obsidian 与 Molio（墨流）可以直接打开；
        <strong>放进你自己的环境，Claude Code、Codex 这类 Agent 也能直接读它</strong>。
        这是它和电子书最根本的区别。
        <strong>数据全程在你自己电脑上，不需要上传，也不需要注册任何服务。</strong></p>`;

function renderCta(m: MarketListing): { cta: string; note: string } {
  const price = formatPriceYuan(m.priceCents);
  if (m.priceCents > 0 && m.payUrl) {
    return {
      cta: `<button type="button" class="btn btn-primary" id="payurl-btn" data-url="${escapeHtml(m.payUrl)}" data-auth-gate="购买 ¥${escapeHtml(price)}">购买 ¥${escapeHtml(price)}</button>`,
      note: '点击后在支付页完成付款，自动发货下载链接。',
    };
  }
  if (m.priceCents > 0) {
    return {
      cta: `<button type="button" class="btn btn-primary" id="pay-btn" data-testid="resource-pay-btn" data-auth-gate="立即购买 ¥${escapeHtml(price)}">立即购买 ¥${escapeHtml(price)}</button>`,
      note: '支付成功后自动解锁下载，下载链接 1 小时内有效。',
    };
  }
  return {
    cta: '<button type="button" class="btn btn-primary" id="market-dl-btn" data-auth-gate="下载 .zip">下载 .zip</button>',
    note: '下载解压后，用 Molio“打开本地仓库”加载即可开始阅读与写作。',
  };
}

/**
 * 商品 → 配套解释文的映射（2026-10-07 补，对应本库 action-board 的 S05）。
 *
 * 为什么需要它：此前 17 个商品页**没有一个链到配套文章**。
 * 而文章是「这套东西怎么用、为什么这样整理」的唯一说明，
 * 也是搜索与 AI 抓取的主要对象。商品页已被 Bing 收录，从它链出去
 * 是一条能立刻建立的发现路径（本库 2026-10-07 实测：全站外链只有 6 条）。
 *
 * ⚠️ **这是第二处真相，会漂。** 权威清单在本库的 `seo/product-content-map.md`
 * 与文章自己的 frontmatter。改文章标题或换配套文章时，**这里要跟着改**。
 * 只有 8 件商品有配套文章；其余 9 件没有对应文章，此处留空是正常的。
 */
const RELATED_ARTICLES: Record<string, { slug: string; title: string }> = {
  '01M10MC4S9ZH54WVFCXJWZ2JWS': { slug: 'western-philosophy-history-map', title: '西方哲学史梳理：2500 年只有几条主线，人物要按对手关系记' },
  '01M10RZP9118BA6YRBZ1D4FKM2': { slug: 'zizhitongjian-people-graph', title: '资治通鉴人物关系图：294 卷、626 个人物，一张图为什么不够用' },
  '01M10WWK7WNMM61QNJJJXHNWS2': { slug: 'shiji-knowledge-system', title: '史记知识体系：130 篇、近 3000 年，怎么读才不乱' },
  '01M110NNMKNWXKBXT01HVJ06ZW': { slug: 'hongloumeng-knowledge-graph', title: '红楼梦知识图谱：60 个人物、6 组对照，怎么把人物读明白' },
  '01M111M5CSYX96FTKGC3V1QC2T': { slug: 'mingshi-people-and-institutions', title: '明史人物与制度：列传 220 卷、311 个人物条目，每条都能回到原文' },
  '01M13QT669Q6E94PWACEH00YJF': { slug: 'ontology-modeling-guide', title: '本体论怎么落地：GB/T 48000 要求的三类构件，和 Palantir 多出的那个“动作”' },
  '01M35QEB3RMK46SGCQ6WSZ3GZR': { slug: 'drawing-data-extraction', title: '图纸数据提取：为什么直接读 DWG 拿不到门窗表，从解析到导出 Excel 的完整链路' },
  '01M35RVX9S3TQK6ZE0QT9J6NG4': { slug: 'sanguo-people-graph', title: '三国人物关系图：关羽与曹操的关系怎样随事件变化' },
};

function renderArticleLink(m: MarketListing): string {
  const art = RELATED_ARTICLES[m.id];
  if (!art) return '';
  return `
<section class="res-section">
  <h2 class="res-section-title">这套东西怎么用</h2>
  <p><a href="${SITE_BASE}/blog/${escapeHtml(art.slug)}.html">${escapeHtml(art.title)}</a></p>
  <p>配套长文讲的是：这份知识库为什么这样整理、它能回答哪类问题、不能回答哪类，
  以及实际用起来是什么样。买之前可以先读一遍。</p>
</section>`;
}

/** 购买决策点上的「免费样品」入口（2026-10-08 补）。
 *
 *  为什么放在模板里、而不是只写进商品页文案：
 *  文案要靠卖家逐个粘贴（15 份），而**模板一次部署就覆盖全部商品页**。
 *
 *  本库 2026-10-08 实测：两件免费商品（周易、老庄）的源目录结构与付费品**完全一致**
 *  （entities / concepts / comparisons / sources 四类目录相同），是现成的同格式样品。
 *  数字商品最大的购买顾虑是「我到底买到什么」，这一行直接回答它。
 *
 *  ⚠️ 免费品自己不需要这一行（它本来就是样品）。 */
const FREE_SAMPLE_IDS = ['01M12YMV1144F4RZMX1HBK8GQ0', '01M114523M19P4J7GZMZ7E6188'];

function renderSampleHint(m: MarketListing): string {
  if (m.priceCents === 0 || FREE_SAMPLE_IDS.indexOf(m.id) >= 0) return '';
  return `<p class="res-side-note" style="margin-top:12px;padding-top:10px;border-top:1px solid rgba(0,0,0,.08)">想先看清到手是什么形式？可以先下载免费的两套：<a href="/resource/01M12YMV1144F4RZMX1HBK8GQ0.html">《周易》六十四卦全解</a> · <a href="/resource/01M114523M19P4J7GZMZ7E6188.html">老庄思想图谱</a>。结构与这件商品一致。</p>`;
}

// ── 组合推荐（2026-12-08）──
//
// 为什么放模板：组合互挂写进 15 份商品页文案要逐个粘贴且必然漂移；
// 模板 + 配置一次部署覆盖全部成员页，价格全部从在售目录实时取（不打死在文案里）。
// 与 RELATED_ARTICLES 同属「代码内配置」的第二真相，改组员要跟着改这里。

/** 组合组配置：成员互挂 + 可选全套商品。 */
export interface ProductGroupConfig {
  key: string;
  /** 组合块标题（如「配套科目」） */
  title: string;
  memberIds: string[];
  /** 全套商品 id；空/缺省 = 尚未上架（该组不渲染任何块，无死链）。 */
  bundleId?: string;
  /** 列表页 banner 挂载的分类 id（仅挂这一个分类的 section） */
  bannerCategoryId?: string;
}

export const PRODUCT_GROUPS: ProductGroupConfig[] = [
  {
    key: 'guji',
    title: '古籍全套',
    memberIds: [
      '01M10RZP9118BA6YRBZ1D4FKM2', // 资治通鉴
      '01M10WWK7WNMM61QNJJJXHNWS2', // 史记
      '01M111M5CSYX96FTKGC3V1QC2T', // 明史
      '01M35RVX9S3TQK6ZE0QT9J6NG4', // 三国
      '01M2GAA83Q83CMQZPN40T9GQZ8', // 金瓶梅
      '01M5MRDBHGE1QGF57EDJVQ0N6S', // 封神演义
      '01M110NNMKNWXKBXT01HVJ06ZW', // 红楼梦
      '01M12YMV1144F4RZMX1HBK8GQ0', // 周易（免费）
      '01M114523M19P4J7GZMZ7E6188', // 老庄（免费）
    ],
    // ⚠️ 哨兵占位：U/L 不在 ULID 字母表，永远不会与真实商品冲突。
    // 「古籍全景包」真实上架后，把哨兵替换为真实 ULID（一行改动），入口与 banner 即自动点亮。
    bundleId: '01M0BUNDLE0000000000000000',
    bannerCategoryId: 'history-literature',
  },
  {
    key: 'k12',
    title: '配套科目',
    memberIds: [
      '01M4PZPNGWR1YZ1W9GGVTJG82N', // 人教版高中数学五册
      '01M61964GV2SHWHHG0WAJ10MGV', // 人教版高中物理六册
      '01M60MKYN3N61GYKA6XPTBT2PQ', // 人教版高中化学五册
      '01M60J26C7GJQDPYGV7Q9QB17V', // 高中地理五册
    ],
    // 无 bundleId：K12 打包商品维持搁置（年更价值假设未验证），
    // 互挂只显单项价格，绝不出现打包/合购话术——避免预置锚价毒化后续会员制定价。
  },
];

export interface ResolvedProductGroup {
  key: string;
  title: string;
  /** 按配置顺序、仅保留当前在售的成员 */
  members: MarketListing[];
  /** 全套商品；未上架为 null */
  bundle: MarketListing | null;
  /** 在售成员价格合计（分）——实时求和，不打死在配置里 */
  totalCents: number;
  bannerCategoryId?: string;
}

/** 按当前在售目录解析组合组（service.list() 只吐在售条目，下架成员自动淡出）。 */
export function resolveProductGroups(
  all: MarketListing[],
  groups: ProductGroupConfig[] = PRODUCT_GROUPS,
): ResolvedProductGroup[] {
  return groups.map((g) => {
    const members = g.memberIds
      .map((id) => all.find((l) => l.id === id))
      .filter((l): l is MarketListing => !!l);
    const bundle = g.bundleId ? all.find((l) => l.id === g.bundleId) ?? null : null;
    return {
      key: g.key,
      title: g.title,
      members,
      bundle,
      totalCents: members.reduce((s, m) => s + m.priceCents, 0),
      ...(g.bannerCategoryId ? { bannerCategoryId: g.bannerCategoryId } : {}),
    };
  });
}

/** 商品页组合块：有全套的组挂全套入口/成员清单；无全套的组（K12）成员互挂单项价格。 */
function renderProductGroupBlock(group: ResolvedProductGroup, currentId: string): string {
  const { members, bundle } = group;
  if (members.length < 2) return '';
  if (bundle) {
    if (currentId === bundle.id) {
      return `<section class="res-section" data-testid="product-group-members">
  <h2 class="res-section-title">这个全套包含的知识库</h2>
  <p class="res-c-desc">以下 ${members.length} 部知识库也单卖：单买合计 ¥${formatPriceYuan(group.totalCents)}，全套打包价 ¥${formatPriceYuan(bundle.priceCents)}。</p>
  <div class="res-grid">${members.map(renderResourceCard).join('')}</div>
</section>`;
    }
    if (members.some((m) => m.id === currentId)) {
      return `<section class="res-section" data-testid="product-group-bundle">
  <h2 class="res-section-title">整套更划算</h2>
  <p>这套同系列知识库有合售的全套：<a href="/resource/${encodeURIComponent(bundle.id)}.html">${escapeHtml(bundle.name)}</a>——打包 ¥${formatPriceYuan(bundle.priceCents)}，单买合计 ¥${formatPriceYuan(group.totalCents)}。</p>
</section>`;
    }
    return '';
  }
  // 无全套的组：成员互挂，复用「相关资源」同款卡片网格（零新增 CSS）
  if (!members.some((m) => m.id === currentId)) return '';
  const others = members.filter((m) => m.id !== currentId);
  if (others.length === 0) return '';
  return `<section class="res-section" data-testid="product-group-related">
  <h2 class="res-section-title">${escapeHtml(group.title)}</h2>
  <div class="res-grid">${others.map(renderResourceCard).join('')}</div>
</section>`;
}

function renderProductGroupBlocks(groups: ResolvedProductGroup[], currentId: string): string {
  return groups.map((g) => renderProductGroupBlock(g, currentId)).filter(Boolean).join('\n');
}

/** 列表页分类 section 内的全套 banner（仅挂配置指定的分类，且全套已上架时）。 */
function renderGroupBanner(groups: ResolvedProductGroup[], categoryId: string): string {
  const g = groups.find((x) => x.bannerCategoryId === categoryId);
  if (!g || !g.bundle) return '';
  const b = g.bundle;
  return `<a class="rl-desc" data-testid="group-banner" href="/resource/${encodeURIComponent(b.id)}.html" style="display:block;margin:0 0 12px;padding:10px 14px;border:1px solid rgba(0,0,0,.12);border-radius:8px">整套更划算：${escapeHtml(b.name)} — 打包 ¥${formatPriceYuan(b.priceCents)}（单买合计 ¥${formatPriceYuan(g.totalCents)}）→</a>`;
}

function renderRelated(related: MarketListing[]): string {
  if (related.length === 0) return '';
  // 复用列表页的卡片：全站一种卡片一套样式（原型 .card）
  const cards = related.map(renderResourceCard).join('\n');
  return `
<section class="res-section">
  <h2 class="res-section-title">相关资源</h2>
  <div class="res-grid">${cards}</div>
</section>`;
}

function contentParagraphs(text: string): string {
  return text.split(/\n{2,}/).map((p) => p.trim()).filter(Boolean)
    .map((p) => `<p>${escapeHtml(p)}</p>`).join('');
}

function renderContentFacts(facts: MarketContentFact[]): string {
  if (facts.length === 0) return '';
  return `<dl class="res-facts">${facts.map((f) => `<div class="res-fact"><dt>${escapeHtml(f.label)}</dt><dd>${escapeHtml(f.value)}</dd></div>`).join('')}</dl>`;
}

function renderContentPositioning(p: MarketContentPositioning): string {
  const who = p.who.length > 0
    ? `<div><h3>适合谁</h3><ul>${p.who.map((x) => `<li>${escapeHtml(x)}</li>`).join('')}</ul></div>`
    : '';
  const notFor = p.notFor.length > 0
    ? `<div><h3>不是什么</h3><ul>${p.notFor.map((x) => `<li>${escapeHtml(x)}</li>`).join('')}</ul></div>`
    : '';
  return `<section class="res-section res-c-section" id="what">
  <div class="res-kicker">01 / 这是什么</div>
  <h2 class="res-section-title">先把边界说清楚</h2>
  <div class="res-c-lead">${contentParagraphs(p.what)}</div>
  <div class="res-c-two-col">${who}${notFor}</div>
</section>`;
}

function renderContentQuestions(qs: MarketContentQuestion[]): string {
  if (qs.length === 0) return '';
  return `<section class="res-section res-c-section" id="questions">
  <div class="res-kicker">02 / 常见问题</div>
  <h2 class="res-section-title">你可能想先弄明白</h2>
  ${qs.map((q) => `<article class="res-c-question">
    <h3>${escapeHtml(q.question)}</h3>
    ${contentParagraphs(q.answer)}
    ${q.source ? `<p class="res-c-source">依据：${escapeHtml(q.source)}</p>` : ''}
  </article>`).join('')}
</section>`;
}

function renderContentThemes(themes: MarketContentTheme[]): string {
  if (themes.length === 0) return '';
  return `<section class="res-section res-c-section" id="scope">
  <div class="res-kicker">03 / 内容范围</div>
  <h2 class="res-section-title">你需要的内容，在不在里面</h2>
  <p class="res-c-desc">以下按知识主题整理。条目名称来自真实知识库；完整正文在资源包内。</p>
  <div class="res-c-themes">${themes.map((t, i) => `<details class="res-c-theme"${i === 0 ? ' open' : ''}>
    <summary><strong>${escapeHtml(t.name)}</strong><span>${t.items.length} 条</span></summary>
    <p>${escapeHtml(t.summary)}</p>
    <ul>${t.items.map((x) => `<li>${escapeHtml(x)}</li>`).join('')}</ul>
  </details>`).join('')}</div>
</section>`;
}

function renderContentSamples(samples: MarketContentSample[]): string {
  if (samples.length === 0) return '';
  return `<section class="res-section res-c-section" id="samples">
  <div class="res-kicker">04 / 真实样例</div>
  <h2 class="res-section-title">先读一段，再决定</h2>
  ${samples.map((sample) => `<article class="res-c-sample">
    <h3>${escapeHtml(sample.title)}</h3>
    ${contentParagraphs(sample.body)}
    ${sample.source ? `<p class="res-c-source">摘编自：${escapeHtml(sample.source)}</p>` : ''}
  </article>`).join('')}
</section>`;
}

function renderContentDelivery(d: MarketContentDelivery): string {
  const includes = d.includes.length > 0
    ? `<div><h3>包含什么</h3><ul>${d.includes.map((x) => `<li>${escapeHtml(x)}</li>`).join('')}</ul></div>`
    : '';
  const requirements = d.requirements.length > 0
    ? `<div><h3>使用要求</h3><ul>${d.requirements.map((x) => `<li>${escapeHtml(x)}</li>`).join('')}</ul></div>`
    : '';
  return `<section class="res-section res-c-section" id="delivery">
  <div class="res-kicker">05 / 交付与使用</div>
  <h2 class="res-section-title">你会拿到什么</h2>
  <p class="res-c-format"><strong>格式：</strong>${escapeHtml(d.format)}</p>
  <p class="res-c-format"><strong>打开方式：</strong>下载 .zip 解压后，在 Molio 中选择「打开本地仓库」；也可用 Obsidian 等 Markdown 工具打开。</p>
  <div class="res-c-two-col">${includes}${requirements}</div>
</section>`;
}

function renderContentReview(r: MarketContentReview): string {
  const draftNote = r.status === 'draft' && r.autoDrafted === true
    ? '<p class="res-c-source">内容由发布者整理，仍在核对中；如与资源原文有出入，以原文为准。</p>'
    : '';
  return `<section class="res-section res-c-section" id="source">
  <div class="res-kicker">06 / 来源与核对</div>
  <h2 class="res-section-title">这份内容是怎么来的</h2>
  <p>${escapeHtml(r.basis)}</p>
  <p class="res-c-source">整理日期：${escapeHtml(r.reviewedAt)}</p>
  ${draftNote}
</section>`;
}

function renderContentSections(content: MarketContent): string {
  return [
    renderContentPositioning(content.positioning),
    renderContentQuestions(content.questions),
    renderContentThemes(content.themes),
    renderContentSamples(content.samples ?? []),
  ].join('\n');
}

/**
 * 渲染完整商品详情页。
 * 注意：正文内容全部服务端产出（爬虫零 JS 可读）；交互（登录门槛/支付/下载/灯箱）
 * 由 resource-hydrate.js 读 __LISTING__ 渐进增强，脚本加载前页面已完整可读。
 */
export function renderProductPage(m: MarketListing, related: MarketListing[], groups: ResolvedProductGroup[] = []): string {
  const url = productUrl(m.id);
  const content = m.content ?? null;
  const title = content?.seo?.title ?? `${m.name} — 知识图谱下载 | Molio`;
  const desc = content?.seo?.description ?? metaDescription(m.summary);
  const ogImage = m.previews.length > 0 ? m.previews[0]! : `${SITE_BASE}/images/brand.webp`;
  const paid = m.priceCents > 0;
  const price = formatPriceYuan(m.priceCents);
  const { cta, note } = renderCta(m);

  // 正文：摘要按空行分段 + 详情段落 + 亮点（与旧详情页 renderMarketDetail 一致）
  const summaryParas = m.summary.split(/\n{2,}/).map((p) => p.trim()).filter(Boolean)
    .map((p) => `<p>${escapeHtml(p)}</p>`).join('');
  const overviewParas = m.overview.map((p) => `<p>${escapeHtml(p)}</p>`).join('');
  const highlights = m.highlights.length > 0
    ? '<ul>' + m.highlights.map((h) => `<li><strong>${escapeHtml(h)}</strong></li>`).join('') + '</ul>'
    : '';
  const tags = m.tags.length > 0
    ? `<div class="res-tags">${m.tags.map((t) => `<span>${escapeHtml(t)}</span>`).join('')}</div>`
    : '';
  const previews = m.previews.map((p) => `<figure><a href="${escapeHtml(p)}" target="_blank" rel="noopener noreferrer"><img src="${escapeHtml(p)}" alt="${escapeHtml(m.name)} 效果预览" loading="lazy"></a></figure>`).join('');

  // 交互层只需要商品/价格/预览等字段；content 已在正文 SSR 输出，避免在 __LISTING__ 里重复一遍。
  const hydrationListing = { ...m, content: null };

  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<meta name="theme-color" content="#1A1714">

<!-- SEO：每个商品独立 title/description/canonical（CSR 时代全站共用一份，是收录失败的根因之一） -->
<title>${escapeHtml(title)}</title>
<meta name="description" content="${escapeHtml(desc)}">
<meta name="robots" content="index, follow">
<link rel="canonical" href="${url}">

<link rel="preconnect" href="https://fonts.googleapis.com">
<link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
<link rel="icon" type="image/png" href="/images/favicon-32.png">
<link rel="apple-touch-icon" href="/images/favicon-180.png">
<link rel="stylesheet" href="/styles.css?v=20261103-copylink">

<!-- Open Graph -->
<meta property="og:title" content="${escapeHtml(title)}">
<meta property="og:description" content="${escapeHtml(desc)}">
<meta property="og:type" content="product">
<meta property="og:url" content="${url}">
<meta property="og:image" content="${escapeHtml(ogImage)}">
<meta property="og:site_name" content="Molio 墨流">
<meta property="og:locale" content="zh_CN">

<!-- Twitter -->
<meta name="twitter:card" content="summary_large_image">
<meta name="twitter:title" content="${escapeHtml(title)}">
<meta name="twitter:description" content="${escapeHtml(desc)}">
<meta name="twitter:image" content="${escapeHtml(ogImage)}">

${productJsonLd(m)}
${breadcrumbJsonLd(m)}
${faqJsonLd(m)}
</head>
<body>
${NAV}

<main class="page-content page-wide">
  <div id="res-detail">
    <div class="breadcrumb"><a href="/index.html">首页</a><span class="sep">/</span><a href="/resources.html">资源</a><span class="sep">/</span> ${escapeHtml(m.name)}</div>
    <div class="res-detail-head reveal">
      <div class="res-icon" style="background:${escapeHtml(m.tint)}">${escapeHtml(m.icon)}</div>
      <div>
        <div class="res-detail-title"><h1>${escapeHtml(m.name)}</h1>
        <span class="res-price ${paid ? 'paid' : 'free'}">${paid ? '¥' + escapeHtml(price) : '免费'}</span></div>
        <div class="res-meta-line">Markdown 格式 · 兼容 Obsidian · 用 Molio“打开本地仓库”加载</div>
        ${tags}
      </div>
    </div>
    ${content ? renderContentFacts(content.facts) : ''}
    <div class="res-detail-grid">
      <div class="res-main">
        ${content ? renderContentSections(content) : `<h2 class="res-section-title">概述</h2>
        <div class="article-body">${summaryParas}${overviewParas}${highlights}</div>`}
        ${previews ? `<h2 class="res-section-title">效果预览</h2>
        <div class="res-preview-grid">${previews}</div>` : ''}
        ${content ? renderContentDelivery(content.delivery) : `<h2 class="res-section-title">资源包导入说明</h2>
        ${DELIVERY_BOUNDARY}
        <div class="step-card"><ol>
          <li>下载资源包 <code>.zip</code> 并解压到本地任意目录</li>
          <li>打开 Molio，在知识库管理界面选择“打开本地仓库”</li>
          <li>选择（或输入）解压后的文件夹路径，资源包立即加载</li>
        </ol></div>`}
        ${content ? renderContentReview(content.review) : ''}
      </div>
      <aside class="res-side">
        <div class="res-side-card res-purchase-card">${cta}<p class="res-side-note">${escapeHtml(note)}</p>${renderSampleHint(m)}</div>
        <div class="res-side-card reveal">
          <div class="res-info-row"><span class="k">作者</span><span class="v">${escapeHtml(m.author)}</span></div>
          <div class="res-info-row"><span class="k">版本</span><span class="v">${escapeHtml(m.version)}</span></div>
          <div class="res-info-row"><span class="k">大小</span><span class="v">${formatSize(m.fileSize)}</span></div>
          <div class="res-info-row"><span class="k">发布时间</span><span class="v">${formatDate(m.publishedAt)}</span></div>
          ${m.updatedAt ? `<div class="res-info-row"><span class="k">更新时间</span><span class="v">${formatDate(m.updatedAt)}</span></div>` : ''}
          <div class="res-info-row"><span class="k">格式</span><span class="v">Markdown（.zip）</span></div>
          <div class="res-info-row"><span class="k">兼容</span><span class="v">Molio / Obsidian</span></div>
          <div class="res-info-row"><span class="k">价格</span><span class="v">${paid ? '¥' + escapeHtml(price) : '免费'}</span></div>
        </div>
      </aside>
    </div>
    ${renderArticleLink(m)}
    ${renderProductGroupBlocks(groups, m.id)}
    ${renderRelated(related)}
  </div>
</main>

<!-- 灯箱：预览图点击放大（交互由 resource-hydrate.js 绑定） -->
<div class="res-lightbox" id="res-lightbox" hidden role="dialog" aria-modal="true" aria-label="效果预览大图">
  <button type="button" class="res-lightbox-close" aria-label="关闭">×</button>
  <img src="" alt="效果预览大图">
</div>

${FOOTER}

<!-- 交互层：登录门槛 / 微信支付 / 签名下载 / 灯箱。内嵌 __LISTING__ 避免二次请求 -->
<script>window.MOLIO_PAY_BASE = '${PAY_BASE}';window.__LISTING__ = ${safeJson(hydrationListing)};</script>
<script src="/vendor/qrcode.min.js"></script>
<script src="/auth.js?v=20260824a"></script>
<script src="/pay.js?v=20261103-copylink"></script>
<script src="/resource-hydrate.js?v=20260901a"></script>
<script src="/shared.js?v=20260813a"></script>
${ANALYTICS}
</body>
</html>`;
}

/** 商品不存在（真 404，非软 200）：保留导航与出口链接，降低用户流失 */
export function renderNotFoundPage(): string {
  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>资源不存在 — Molio 资源</title>
<meta name="robots" content="noindex">
<link rel="icon" type="image/png" href="/images/favicon-32.png">
<link rel="stylesheet" href="/styles.css?v=20261027b">
</head>
<body>
${NAV}
<main class="page-content page-wide">
  <div class="breadcrumb"><a href="/index.html">首页</a><span class="sep">/</span><a href="/resources.html">资源</a></div>
  <h1 class="page-title">资源不存在</h1>
  <div class="tip-box">你访问的资源不存在或已下架。<a href="/resources.html">返回资源库 →</a></div>
</main>
${FOOTER}
</body>
</html>`;
}

// ── 资源市场列表页（SSR）──

/**
 * ItemList 结构化数据：列表页让搜索引擎/AI 干净提取「商品名/价格/链接」清单。
 * 与详情页 Product JSON-LD 互补 —— 详情页给单品的富摘要，列表页给整站的商品目录。
 */
function itemListJsonLd(listings: MarketListing[]): string {
  const items = listings.map((m, i) => {
    const image = m.previews.length > 0 ? m.previews[0] : `${SITE_BASE}/images/brand.webp`;
    return {
      '@type': 'ListItem',
      position: i + 1,
      item: {
        '@type': 'Product',
        name: m.name,
        url: productUrl(m.id),
        image,
        description: metaDescription(m.summary, 160),
        // 列表页卡片**可见**「分类 / 类型」，结构化数据里此前没有。
        // 对「Molio 有哪些历史类资源」这类问句，category 是机器可用的分组依据。
        ...(m.category?.name ? { category: m.category.name } : {}),
        offers: {
          '@type': 'Offer',
          url: productUrl(m.id),
          priceCurrency: 'CNY',
          price: (m.priceCents / 100).toFixed(2),
          availability: 'https://schema.org/InStock',
        },
      },
    };
  });
  const ld = {
    '@context': 'https://schema.org',
    '@type': 'ItemList',
    name: 'Molio 知识资源库',
    itemListElement: items,
  };
  return `<script type="application/ld+json">${safeJson(ld)}</script>`;
}

/**
 * 单个商品卡片 —— 结构对齐设计原型 docs/prototype/resources-catalog.html 的 .card：
 * 元信息条（符号 + 分类 / 类型 + 版本）、衬线标题、描述（3 行截断）、标签、底栏（价格 + 动作）。
 * 列表页与详情页「相关资源」共用这一份（renderRelated 直接复用），全站一种卡片一套样式。
 *
 * 两个钩子不能动：data-resource-id（resource-catalog.js 据此索引 SSR 卡片节点）、
 * .rl-buy[data-id]（内联脚本在 #res-grid 上做购买/下载事件委托）。
 * 详情入口在标题的 <a> 上 —— 底栏再放一个「查看详情」是同一个去处的重复，也挤占底栏宽度。
 */
/** 卡片级的长文入口：复用 rl-desc 样式，不引入新 CSS。
 *  放在卡片上而不是只放商品详情页，是因为这个组件同时被列表页与商品页复用，
 *  两处都能把链接带出去（见本库 audits/2026-10-07/internal-link-gap.md）。 */
function renderCardArticleLink(m: MarketListing): string {
  const art = RELATED_ARTICLES[m.id];
  if (!art) return '';
  return `<p class="rl-desc"><a href="/blog/${escapeHtml(art.slug)}.html">这套是怎么整理出来的 →</a></p>`;
}

function renderResourceCard(m: MarketListing): string {
  const paid = m.priceCents > 0;
  const price = formatPriceYuan(m.priceCents);
  const gate = paid ? `购买 ¥${price}` : '下载';
  const tags =
    m.tags.length > 0
      ? `<div class="rl-tags">${m.tags.map((t) => `<span>${escapeHtml(t)}</span>`).join('')}</div>`
      : '';
  return `<article class="rl-card" data-resource-id="${escapeHtml(m.id)}" data-price="${m.priceCents}">
    <div class="rl-cardmeta">
      <span class="rl-stamp"><span class="rl-symbol" style="background:${escapeHtml(m.tint)}">${escapeHtml(m.icon)}</span>${escapeHtml(m.category?.name ?? '未分类')} / ${escapeHtml(m.resourceType?.name ?? '知识库')}</span>
      <span class="rl-ver">${escapeHtml(m.version)}</span>
    </div>
    <h3 class="rl-name"><a href="/resource/${encodeURIComponent(m.id)}.html">${escapeHtml(m.name)}</a></h3>
    <p class="rl-desc">${escapeHtml(metaDescription(m.summary, 160))}</p>
    ${renderCardArticleLink(m)}
    ${tags}
    <div class="rl-cardfoot">
      <span class="rl-price ${paid ? 'paid' : 'free'}">${paid ? '¥' + escapeHtml(price) : '免费'}</span>
      <button type="button" class="rl-buy" data-id="${encodeURIComponent(m.id)}" data-auth-gate="${escapeHtml(gate)}">${escapeHtml(gate)}</button>
    </div>
  </article>`;
}

/**
 * 渲染资源市场列表页。
 * 正文（全部商品卡片 + 内链到详情页）服务端产出，爬虫零 JS 可读 —— 这是列表页
 * 此前 CSR 空壳导致的收录失败的关键修复。交互（筛选/购买/下载）由内嵌 __LISTINGS__
 * 驱动的轻量脚本渐进增强，脚本加载前商品已完整可见。
 */
export function renderListingPage(listings: MarketListing[]): string {
  const catalog = marketCatalogView(listings);
  const groups = resolveProductGroups(listings);
  // 这里必须输出**全部**卡片，不能按分类截断到 6 条：列表页的 SEO 价值就在于这些
  // 指向商品详情页的内链（见 docs/2026-09-03-seo-strategy-resources.md），
  // 「每类只露 6 条」是 resource-catalog.js 拿到 DOM 之后的交互裁剪。
  const cards = catalog.categories
    .map((c) => {
      const items = listings.filter((m) => (m.category?.id ?? 'uncategorized') === c.id);
      return `<section class="rl-section"><header><h2>${escapeHtml(c.name)}<small>${items.length} 个资源</small></h2></header>${renderGroupBanner(groups, c.id)}<div class="rl-grid">${items.map(renderResourceCard).join('')}</div></section>`;
    })
    .join('');
  const grid = listings.length > 0
    ? cards
    : '<p class="rl-empty">资源整理中，稍后回来看看。</p>';
  const title = '知识图谱资源库 — 现成可导入 AI 的结构化知识底座 | Molio 墨流';
  const desc = '从红楼梦、史记、资治通鉴等经史典籍，到专业领域的积累，逐部提取实体与概念、建立关联，加工成结构化的知识底座：你可以顺着图谱阅读探索，Claude Code、Codex 也能立即在它上面工作。微信支付后自动解锁下载，兼容 Obsidian。';

  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<meta name="theme-color" content="#1A1714">

<!-- SEO -->
<title>${escapeHtml(title)}</title>
<meta name="description" content="${escapeHtml(desc)}">
<meta name="robots" content="index, follow">
<link rel="canonical" href="${SITE_BASE}/resources.html">

<link rel="preconnect" href="https://fonts.googleapis.com">
<link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
<link rel="icon" type="image/png" href="/images/favicon-32.png">
<link rel="apple-touch-icon" href="/images/favicon-180.png">
<link rel="stylesheet" href="/styles.css?v=20261027b">

<!-- Open Graph -->
<meta property="og:title" content="${escapeHtml(title)}">
<meta property="og:description" content="${escapeHtml(desc)}">
<meta property="og:type" content="website">
<meta property="og:url" content="${SITE_BASE}/resources.html">
<meta property="og:image" content="${SITE_BASE}/images/brand.webp">
<meta property="og:site_name" content="Molio 墨流">
<meta property="og:locale" content="zh_CN">

<!-- Twitter -->
<meta name="twitter:card" content="summary_large_image">
<meta name="twitter:title" content="${escapeHtml(title)}">
<meta name="twitter:description" content="${escapeHtml(desc)}">
<meta name="twitter:image" content="${SITE_BASE}/images/brand.webp">

${itemListJsonLd(listings)}
</head>
<body>
${NAV}

<main class="rl-page">
  <header class="rl-hero">
    <div>
      <div class="rl-eyebrow">MOLIO / RESOURCE LIBRARY</div>
      <h1>让知识，<span>即刻可用。</span></h1>
      <p class="rl-intro">为学习、研究与工作，找到下一份有用的积累。</p>
      <p class="rl-sub">从经史典籍与专业资料中提取实体与概念、建立关联，加工成结构化的知识底座：你顺着图谱阅读探索，Claude Code、Codex 立即在它上面工作。</p>
    </div>
    <div>
      <div class="rl-searchbox">
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" aria-hidden="true"><circle cx="10" cy="10" r="6.5"/><path d="m15 15 6 6"/></svg>
        <input type="search" id="rl-search" aria-label="搜索资源" placeholder="搜索名称、关键词或简介" autocomplete="off">
        <button type="button" id="rl-search-clear" hidden>清空</button>
      </div>
      <div class="rl-searchhint">试试<button type="button" data-query="红楼梦">红楼梦</button><button type="button" data-query="知识工程">知识工程</button><button type="button" data-query="哲学">哲学</button></div>
    </div>
  </header>

  <div class="rl-filters">
    <div class="rl-filterrow">
      <div id="rl-categories" class="rl-quick" role="group" aria-label="资源分类"></div>
      <button id="rl-all-categories" class="rl-allcats" type="button">全部分类 ▾</button>
    </div>
    <div class="rl-types" id="rl-type-label" hidden><label for="rl-type">资源类型</label><select id="rl-type" aria-label="资源类型"></select><span>可与分类、搜索组合使用</span></div>
  </div>

  <div class="rl-resultbar">
    <div class="rl-scope"><strong id="rl-scope"></strong><span id="rl-count" role="status"></span></div>
    <button id="rl-clear" class="rl-clear" type="button" hidden>清除条件</button>
  </div>
  <div id="res-grid">${grid}</div>
  <div class="rl-empty" id="rl-no-match" hidden><h2>暂时没有找到匹配的资源</h2><p>试试更短的关键词，或扩大搜索范围。</p><button class="primary" id="rl-search-all" type="button">搜索全部资源</button><button id="rl-empty-clear" type="button">清除条件</button></div>
  <div id="rl-sentinel" aria-hidden="true"></div>
  <dialog id="rl-dialog"><div class="rl-dialoghead"><h2>全部分类</h2><button type="button" id="rl-close" aria-label="关闭分类">×</button></div><input type="search" id="rl-cat-search" class="rl-dialogsearch" aria-label="查找分类" placeholder="查找分类"><div id="rl-cat-list" class="rl-categorylist"></div></dialog>

  <section class="rl-cta">
    <p>没找到想要的底座？想把你自己的积累加工成底座上架？<a href="/enterprise.html#contact">请联系我们</a></p>
  </section>
</main>

${FOOTER}

<script>window.MOLIO_PAY_BASE = '${PAY_BASE}';window.__LISTINGS__ = ${safeJson(listings)};window.MolioCatalogView = ${marketCatalogView.toString()};</script>
<script src="/resource-catalog.js?v=20261003a" defer></script>
<script src="/vendor/qrcode.min.js"></script>
<script src="/auth.js?v=20260824a"></script>
<script src="/pay.js?v=20261103-copylink"></script>
<script>
(function () {
  'use strict';
  var listings = window.__LISTINGS__ || [];
  function marketBase() { return window.MOLIO_AUTH_BASE || 'https://auth.molio.cn'; }
  function byId(id) {
    for (var i = 0; i < listings.length; i++) if (listings[i].id === id) return listings[i];
    return null;
  }
  function marketDownload(id) {
    if (!window.MolioAuth) return;
    window.MolioAuth.requireAuth().then(function () {
      return window.MolioAuth.getAccessToken();
    }).then(function (token) {
      return fetch(marketBase() + '/market/listings/' + encodeURIComponent(id) + '/download', {
        headers: { 'Accept': 'application/json', 'Authorization': 'Bearer ' + token }
      });
    }).then(function (res) { return res.ok ? res.json() : null; })
      .then(function (body) {
        if (body && body.url) { window.open(body.url, '_blank', 'noopener,noreferrer'); return; }
        throw new Error('download_failed');
      })
      .catch(function () { window.MolioAuth.requireAuth().catch(function () { /* 用户取消 */ }); });
  }

  // 购买/下载：与官网 resources.html 同逻辑，改读内嵌 __LISTINGS__
  var grid = document.getElementById('res-grid');
  if (grid) {
    grid.addEventListener('click', function (e) {
      var btn = e.target.closest('.rl-buy');
      if (!btn) return;
      e.preventDefault();
      var r = byId(decodeURIComponent(btn.getAttribute('data-id')));
      if (!r) return;
      if (r.priceCents > 0) {
        window.MolioPay.open({ id: r.id, price: r.priceCents / 100 });
        return;
      }
      marketDownload(r.id);
    });
  }

  if (window.MolioAuth && window.MolioAuth.refreshLabels) window.MolioAuth.refreshLabels();
})();
</script>
<script src="/shared.js?v=20260813a"></script>
${ANALYTICS}
</body>
</html>`;
}

// ── 动态 sitemap ──

/**
 * 商品 sitemap：实时全量在售商品。
 *
 * lastmod 取「最近更新时间」而不是上架日 —— 老页面改内容（补结构化信息、改标题/简介）时，
 * 只有 lastmod 变了爬虫才认为这个 URL 值得重抓；只取 publishedAt 会让改版对爬虫完全不可见。
 * 老数据没有 updatedAt 就回落 publishedAt，两者都没有则省略 lastmod。
 */
export function renderProductsSitemap(listings: MarketListing[]): string {
  const urls = listings.map((m) => {
    const lastmod = m.updatedAt ?? m.publishedAt;
    return `  <url>
    <loc>${productUrl(m.id)}</loc>
    ${lastmod ? `<lastmod>${formatDate(lastmod)}</lastmod>` : ''}
    <changefreq>weekly</changefreq>
  </url>`;
  }).join('\n');
  return `<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
${urls}
</urlset>
`;
}

// ── llms.txt ──

/**
 * 博客文章清单 —— **兜底用**。正常情况下走不到这里（见 loadBlogPosts）。
 *
 * 真相在静态站的 /blog/posts.json：由 molio-seo-geo 的 tools/blog_deploy.py
 * **扫描 blog/*.html 自动生成**，不手工维护。
 *
 * 为什么不手工维护一份：人工清单必然过期。这份常量就漏过 2 篇
 * （web-clipper-guide、wechat-formatting 上线后一直没登记）。
 *
 * 请求时 fetch posts.json，失败才退回这里——保证 llms.txt 永远是合法内容，不会 5xx。
 * 于是：**新增博客只需重新部署静态站，不必重新部署本函数**。
 *
 * ⚠️ 这份兜底不必每次加文章都改，但建议随大版本顺手同步。
 * 按时间倒序排列（最新的在前）。
 */
const BLOG_POSTS: { title: string; slug: string }[] = [
  { title: '资治通鉴人物关系图：294 卷、626 个人物，一张图为什么不够用', slug: 'zizhitongjian-people-graph' },
  { title: '史记知识体系：130 篇、近 3000 年，怎么读才不乱', slug: 'shiji-knowledge-system' },
  { title: '明史人物与制度：列传 220 卷、311 个人物条目，每条都能回到原文', slug: 'mingshi-people-and-institutions' },
  { title: '红楼梦知识图谱：60 个人物、6 组对照，怎么把人物读明白', slug: 'hongloumeng-knowledge-graph' },
  { title: '2026 年最佳 Obsidian 替代方案推荐', slug: 'obsidian-alternative' },
  { title: 'Molio vs Obsidian 深度对比：AI 时代知识库工具该怎么选', slug: 'molio-vs-obsidian' },
  { title: '为什么本地知识库才是你的最佳选择', slug: 'local-knowledge-base' },
  { title: 'Claude Code 图形界面完全指南', slug: 'claude-code-gui-guide' },
  { title: '2026 年最佳网页剪藏工具推荐', slug: 'web-clipper-guide' },
  { title: '微信公众号排版工具对比', slug: 'wechat-formatting' },
];

/**
 * 拉取静态站的博客清单。
 *
 * 为什么不把博客清单也写成本文件的常量：博客是**静态内容**，放常量里等于
 * 「发布一篇静态文章要重新部署整个函数」——而本函数同时服务 auth.molio.cn，
 * 一次部署会把认证的常驻实例全部销毁重建。代价和收益完全不成比例。
 *
 * posts.json 由 nginx 直接吐出（静态文件），不会回环到本函数。
 * 任何失败都退回 BLOG_POSTS，llms.txt 不会因此挂掉。
 */
async function loadBlogPosts(): Promise<{ title: string; slug: string }[]> {
  try {
    const res = await fetch(`${SITE_BASE}/blog/posts.json`, {
      signal: AbortSignal.timeout(3000),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data: unknown = await res.json();
    if (Array.isArray(data)) {
      const ok = data.filter(
        (p): p is { title: string; slug: string } =>
          !!p &&
          typeof (p as Record<string, unknown>).title === 'string' &&
          typeof (p as Record<string, unknown>).slug === 'string' &&
          ((p as Record<string, unknown>).title as string).length > 0,
      );
      if (ok.length > 0) return ok;
    }
    throw new Error('posts.json 格式不符或为空');
  } catch (e) {
    console.error('[cloud] llms.txt 拉取博客清单失败，退回内置常量:', e);
    return BLOG_POSTS;
  }
}

/**
 * llms.txt：给 AI 爬虫 / 大模型读的站点说明书（设计：docs/2026-09-01-llms-txt-dynamic-design.md）。
 * 与 /sitemap-products.xml 对称 —— 运行时实时拼出全部在售商品，新上架自动出现，零手工维护。
 * 商品段是真动态（读库）；博客段读静态站的 posts.json（见 loadBlogPosts）——
 * 两者都不需要「改内容就得改代码」。
 * 定位「资源重心」：知识图谱商品是营收主角，Molio 软件降级为免费载体。
 * 纯文本 Markdown（text/plain），不产出 HTML；name/summary 是用户提交内容，过 escapeHtml 防注入。
 */
export async function renderLlmsTxt(listings: MarketListing[]): Promise<string> {
  const sorted = [...listings].sort((a, b) => a.priceCents - b.priceCents);
  const free = sorted.filter((m) => m.priceCents === 0);
  const paid = sorted.filter((m) => m.priceCents > 0);
  // name 会进 Markdown 链接文本，折叠换行防注入伪造结构
  const safeName = (m: MarketListing) => escapeHtml(m.name).replace(/[\r\n]+/g, ' ').trim();

  const out: string[] = [
    '# Molio 墨流 · 知识图谱资源库',
    '',
    '> 本站是“结构化知识图谱 / 知识体系”资源库。提供《红楼梦》人物关系图谱、《资治通鉴》知识体系、妇产超声知识图谱、知识工程全景图谱等，Markdown 格式，购买后可一键导入 Molio 或 Obsidian 等本地 AI 知识库。',
    '',
    '## 本站卖什么',
    '',
    '- **知识图谱资源（核心，付费）**：把经典著作 / 专业领域整理成结构化、可关联、可被 AI 问答引用的知识图谱，不是散乱资料堆。',
    '- **Molio 软件（免费开源）**：本地优先的 AI 知识库 + 知识图谱桌面应用，是上述资源的阅读器与载体，永久免费。',
    '',
    '## 与免费开源资源的区别',
    '',
    '免费开源的知识图谱项目很多，各有其定位与取舍，本站不对它们作评价。',
    '本站资源要回答的是另一个问题：**买回来就是一个能直接读、能直接喂给 AI 的本地文件夹**。',
    '已经结构化、条目之间互相链接、带导读，导入 Obsidian 或 Molio 即可查阅，也能直接放进 Agent 的环境。',
    '如果你要的是可编程、可二次开发的数据集，免费开源项目往往是更好的起点；如果你要的是一份拿来就能用的成品，这里是成品。',
    '',
    '## 资源品类',
    '',
    '- **文学国学**：经典著作的结构化知识图谱，涵盖人物关系、历史脉络、意象解读。',
    '- **哲学**：中西哲学思想体系，概念关联与流派演变。',
    '- **医学中医**：临床知识与传统医学理论的图谱化整理。',
    '- **技术工程**：知识工程全景图谱，涵盖本体论、知识表示、语义网、RAG/GraphRAG、AI Agent 工程等关键概念。',
    '',
    '## 在售资源',
    '',
  ];

  if (free.length > 0) {
    out.push('### 免费资源');
    for (const m of free) {
      out.push(`- [${safeName(m)}](${productUrl(m.id)})：${escapeHtml(metaDescription(m.summary, 60))}`);
    }
    out.push('');
  }
  if (paid.length > 0) {
    out.push('### 付费资源');
    for (const m of paid) {
      out.push(`- [${safeName(m)}](${productUrl(m.id)})：¥${formatPriceYuan(m.priceCents)} — ${escapeHtml(metaDescription(m.summary, 60))}`);
    }
    out.push('');
  }

  out.push(
    '## 软件（免费）',
    '',
    '- Molio 桌面端：本地 AI 知识库，免费开源（MIT），GitHub：https://github.com/zhuzhaoyun/Molio',
    '',
    '## 核心页面',
    '',
    '- [首页](https://molio.cn/)：产品介绍、下载入口。',
    '- [资源市场](https://molio.cn/resources.html)：全部在售知识图谱资源。',
    '- [博客](https://molio.cn/blog/index.html)',
    '',
    '## 博客文章',
    '',
  );

  const blogPosts = await loadBlogPosts();
  for (const p of blogPosts) {
    out.push(`- [${p.title}](${SITE_BASE}/blog/${p.slug}.html)`);
  }

  out.push(
    '',
    '## 关键信息',
    '',
    '- 品牌：Molio（墨流）；域名：molio.cn；源码：github.com/zhuzhaoyun/Molio。',
    '- 商品格式：Markdown（.zip）；兼容：Molio / Obsidian。',
    '- 购买：付费资源扫码支付后自动发货，下载链接 1 小时内有效；免费资源直接下载。',
    '',
  );

  return out.join('\n');
}
