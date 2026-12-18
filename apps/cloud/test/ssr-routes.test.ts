// apps/cloud/test/ssr-routes.test.ts
// 官网商品页 SSR（/resource/{id}.html + /sitemap-products.xml）全链路：
// createApp().fetch + 内存 store。覆盖 SEO 要素、XSS 转义、404 语义、缓存头、
// 相关商品互链与 sitemap 内容 —— 这些是收录效果的核心契约，回归必须挡住。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { createApp } from '../src/app.js';
import { MarketService } from '../src/market/service.js';
import { OssSigner } from '../src/market/signer.js';
import { AuthService } from '../src/service.js';
import { MemoryAuthStore } from '../src/store/memory.js';
import { MemoryMarketStore } from '../src/store/market-memory.js';
import type { MarketListingRecord } from '../src/store/market-types.js';
import { makeClock, testConfig } from './helpers.js';

const MARKET_CFG = {
  oss: { accessKeyId: 'ak', accessKeySecret: 'sk', bucket: 'molio-pay', region: 'cn-guangzhou', endpointOverride: 'https://mock' },
  maxZipMb: 50,
  adminEmails: ['admin@x.com'],
  maxActivePerUser: 10,
  maxDailyCreates: 5,
};

function listing(over: Partial<MarketListingRecord>): MarketListingRecord {
  return {
    id: '01JABCDE0000000000000001', userId: 'u1', source: 'community',
    name: '红楼梦人物关系图谱', icon: '📖', tint: '#FFE8E8',
    summary: '结构化人物关系，导入即用。\n\n覆盖主要人物与亲属关系。',
    overview: [], highlights: [], tags: ['红楼梦', '知识图谱'],
    previews: ['https://mock/images/p1.png'], version: 'v1.0',
    priceCents: 590, payUrl: '', authorDisplay: '墨友0001',
    ossKey: 'zips/x.zip', fileSize: 2048, status: 'active', removedReason: null,
    createdAt: 1_750_000_000_000, updatedAt: 1_750_000_000_000, publishedAt: 1_750_000_000_000,
    ...over,
  };
}

async function bootSsrApp() {
  const clock = makeClock();
  const authStore = new MemoryAuthStore();
  const marketStore = new MemoryMarketStore();
  const config = testConfig({ market: MARKET_CFG });
  const authService = new AuthService({ store: authStore, config, sendMail: async () => {}, now: clock.now });
  const real = new OssSigner(MARKET_CFG.oss, { now: clock.now });
  const signer = {
    signPut: real.signPut.bind(real),
    signGet: real.signGet.bind(real),
    baseUrl: real.baseUrl.bind(real),
    headObject: async () => ({ size: 10 }),
    copyObject: async () => {},
    deleteObject: async () => {},
  };
  const marketService = new MarketService({
    store: marketStore, users: authStore, signer: signer as never, config: { market: MARKET_CFG }, now: clock.now,
  });
  const app = createApp({ service: authService, config, storeKind: 'memory', now: clock.now, market: { service: marketService } });
  const appNoMarket = createApp({ service: authService, config: testConfig(), storeKind: 'memory', now: clock.now });
  return { app, appNoMarket, marketStore };
}

test('SSR 商品页：200 + SEO 要素齐全（title/canonical/OG/Product JSON-LD/正文）', async () => {
  const { app, marketStore } = await bootSsrApp();
  await marketStore.insertListing(listing({}));
  const res = await app.request('/resource/01JABCDE0000000000000001.html');
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('cache-control'), 'public, max-age=3600');
  const html = await res.text();
  // 爬虫零 JS 可读：正文/价格/元信息直接在 HTML 里
  assert.ok(html.includes('<h1>红楼梦人物关系图谱</h1>'), 'H1 商品名');
  assert.ok(html.includes('¥5.9'), '价格（分→元）');
  assert.ok(html.includes('结构化人物关系，导入即用。'), '摘要正文');
  // SEO 标签
  assert.ok(html.includes('<title>红楼梦人物关系图谱 — 知识图谱下载 | Molio</title>'));
  assert.ok(html.includes('<link rel="canonical" href="https://molio.cn/resource/01JABCDE0000000000000001.html">'));
  assert.ok(html.includes('<meta property="og:type" content="product">'));
  // Product 结构化数据：价格换算 + InStock
  assert.ok(html.includes('"@type":"Product"'));
  assert.ok(html.includes('"price":"5.90"'));
  assert.ok(html.includes('"priceCurrency":"CNY"'));
  assert.ok(html.includes('https://schema.org/InStock'));
  // 面包屑（HTML + BreadcrumbList JSON-LD）
  assert.ok(html.includes('"@type":"BreadcrumbList"'));
  // 内嵌数据供交互层水合
  assert.ok(html.includes('window.__LISTING__'));
});

test('SSR 商品页：用户提交内容做 XSS 转义（HTML 与内嵌 JSON 双通道）', async () => {
  const { app, marketStore } = await bootSsrApp();
  await marketStore.insertListing(listing({ name: '<script>alert(1)</script>', summary: '"><img src=x onerror=alert(1)>' }));
  const html = await (await app.request('/resource/01JABCDE0000000000000001.html')).text();
  assert.ok(!html.includes('<script>alert(1)</script>'), 'HTML 中不得出现未转义脚本');
  assert.ok(html.includes('&lt;script&gt;alert(1)&lt;/script&gt;'), 'HTML 通道转义');
  assert.ok(html.includes('\\u003c'), '内嵌 JSON 通道 < 转义');
  assert.ok(!html.includes('"><img src=x onerror=alert(1)>'), 'summary 注入被转义');
});

test('SSR 商品页：付费形态三选一 CTA', async () => {
  const { app, marketStore } = await bootSsrApp();
  // 微信支付（priceCents>0 且无 payUrl）
  await marketStore.insertListing(listing({}));
  let html = await (await app.request('/resource/01JABCDE0000000000000001.html')).text();
  assert.ok(html.includes('id="pay-btn"'), '微信支付按钮');
  assert.ok(html.includes('data-auth-gate="立即购买 ¥5.9"'), '登录门槛文案不限定支付通道');
  assert.ok(html.includes('/pay.js?v=20261103-copylink'), '支付脚本使用新版本以避开旧缓存');
  // 外链购买（有 payUrl）
  await marketStore.insertListing(listing({ id: '01JABCDE0000000000000002', payUrl: 'https://pay.example/x?a=1&b=2' }));
  html = await (await app.request('/resource/01JABCDE0000000000000002.html')).text();
  assert.ok(html.includes('id="payurl-btn"'));
  assert.ok(html.includes('data-url="https://pay.example/x?a=1&amp;b=2"'), 'payUrl 属性转义');
  // 免费（签名下载）
  await marketStore.insertListing(listing({ id: '01JABCDE0000000000000003', priceCents: 0 }));
  html = await (await app.request('/resource/01JABCDE0000000000000003.html')).text();
  assert.ok(html.includes('id="market-dl-btn"'), '免费下载按钮');
  assert.ok(html.includes('>免费</span>'), '免费价格展示');
});

test('SSR 商品页：相关商品互链排除自身、链接指向新格式', async () => {
  const { app, marketStore } = await bootSsrApp();
  await marketStore.insertListing(listing({ categoryId: 'history-literature' }));
  await marketStore.insertListing(listing({ id: '01JABCDE0000000000000002', name: '唐诗三百首知识图谱', categoryId: 'history-literature' }));
  await marketStore.insertListing(listing({ id: '01JABCDE0000000000000003', name: '光伏电站知识库', categoryId: 'engineering' }));
  const html = await (await app.request('/resource/01JABCDE0000000000000001.html')).text();
  const relatedBlock = html.slice(html.indexOf('相关资源'));
  assert.ok(relatedBlock.includes('/resource/01JABCDE0000000000000002.html'), '同类商品互链指向新格式');
  assert.ok(relatedBlock.includes('唐诗三百首知识图谱'));
  // resource-hydrate 只绑定主商品的按钮，相关推荐必须走真实链接。
  assert.ok(!relatedBlock.includes('<button type="button" class="rl-buy"'));
  assert.ok(relatedBlock.includes('>查看详情</a>'));
  assert.ok(!relatedBlock.includes('光伏电站知识库'), '不拿跨类商品凑数');
  assert.ok(!relatedBlock.includes('/resource/01JABCDE0000000000000001.html'), '相关区不含自身');
});

test('SSR 商品页：不存在/非法 id → 真实 404 且不缓存', async () => {
  const { app } = await bootSsrApp();
  // 格式合法但不存在
  const miss = await app.request('/resource/01JZZZZZZZZZZZZZZZZZZZZZZZ.html');
  assert.equal(miss.status, 404);
  assert.equal(miss.headers.get('cache-control'), 'no-store');
  assert.ok((await miss.text()).includes('资源不存在'));
  // 非法字符（正则拦截，不进 service）
  assert.equal((await app.request('/resource/..%2Fevil.html')).status, 404);
  // 缺 .html 后缀
  assert.equal((await app.request('/resource/01JABCDE0000000000000001')).status, 404);
});

test('SSR 商品页：已下架条目 → 404（不泄露下架内容）', async () => {
  const { app, marketStore } = await bootSsrApp();
  await marketStore.insertListing(listing({ status: 'removed' }));
  assert.equal((await app.request('/resource/01JABCDE0000000000000001.html')).status, 404);
});

test('动态 sitemap：全量在售商品 + lastmod，非法/下架条目不出现', async () => {
  const { app, marketStore } = await bootSsrApp();
  await marketStore.insertListing(listing({}));
  await marketStore.insertListing(listing({ id: '01JABCDE0000000000000002' }));
  await marketStore.insertListing(listing({ id: '01JABCDE0000000000000003', status: 'uploading' }));
  const res = await app.request('/sitemap-products.xml');
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-type') ?? '', /application\/xml/);
  assert.equal(res.headers.get('cache-control'), 'public, max-age=600');
  const xml = await res.text();
  assert.ok(xml.startsWith('<?xml version="1.0" encoding="UTF-8"?>'));
  assert.ok(xml.includes('<loc>https://molio.cn/resource/01JABCDE0000000000000001.html</loc>'));
  assert.ok(xml.includes('<loc>https://molio.cn/resource/01JABCDE0000000000000002.html</loc>'));
  assert.ok(!xml.includes('01JABCDE0000000000000003'), 'uploading 不进 sitemap');
  assert.match(xml, /<lastmod>\d{4}-\d{2}-\d{2}<\/lastmod>/);
});

test('动态 sitemap：lastmod 取最近更新时间，内容改版才看得见', async () => {
  const { app, marketStore } = await bootSsrApp();
  // 2025 年上架、2026 年补内容：lastmod 必须是 2026。
  // 若回落 publishedAt，老页面改版对爬虫就是隐形的（2026-10-27 商品页结构化内容上线踩过）。
  await marketStore.insertListing(listing({
    publishedAt: Date.parse('2025-01-02T12:00:00Z'),
    updatedAt: Date.parse('2026-03-05T12:00:00Z'),
  }));
  const xml = await (await app.request('/sitemap-products.xml')).text();
  assert.match(xml, /<lastmod>2026-03-0[56]<\/lastmod>/);
  assert.ok(!xml.includes('2025-01-02'), 'lastmod 不应回落到上架日');
});

test('资源列表页 SSR：200 + SEO 要素 + 服务端商品卡片 + ItemList JSON-LD', async () => {
  const { app, marketStore } = await bootSsrApp();
  await marketStore.insertListing(listing({})); // 付费 ¥5.9
  await marketStore.insertListing(listing({ id: '01JABCDE0000000000000002', name: '免费示例图谱', priceCents: 0 }));
  const res = await app.request('/resources.html');
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('cache-control'), 'no-store');
  const html = await res.text();
  // 爬虫零 JS 可读：商品名/价格/简介/详情内链直接在 HTML 里（CSR 时代是空壳）
  assert.ok(html.includes('红楼梦人物关系图谱'), '商品名在 HTML');
  assert.ok(html.includes('免费示例图谱'));
  assert.ok(html.includes('¥5.9'), '价格（分→元）');
  assert.ok(html.includes('/resource/01JABCDE0000000000000001.html'), '内链到详情页');
  assert.ok(html.includes('/resource/01JABCDE0000000000000002.html'));
  // SEO 标签
  assert.ok(html.includes('<link rel="canonical" href="https://molio.cn/resources.html">'));
  assert.ok(html.includes('<meta name="robots" content="index, follow">'));
  // ItemList 结构化数据：价格换算 + InStock
  assert.ok(html.includes('"@type":"ItemList"'));
  assert.ok(html.includes('"@type":"Product"'));
  assert.ok(html.includes('"price":"5.90"'));
  assert.ok(html.includes('"price":"0.00"'));
  assert.ok(html.includes('https://schema.org/InStock'));
  // 内嵌数据供筛选/购买交互层使用
  assert.ok(html.includes('window.__LISTINGS__'));
  // 关键词搜索框 + 无匹配空态（客户端过滤已渲染卡片，不重新拉取）
  assert.ok(html.includes('id="rl-search"'), '搜索框挂载点');
  assert.ok(html.includes('id="rl-no-match"'), '无匹配空态挂载点');
  // 与静态页平权：导航登录入口挂载点（auth.js 渲染）+ 支付后端地址（缺失则付费按钮降级"联系购买"）
  assert.ok(html.includes('id="nav-auth"'), '导航登录入口挂载点');
  assert.ok(html.includes("window.MOLIO_PAY_BASE = 'https://pay.molio.cn'"), '支付后端地址内嵌');
});

test('资源列表页 SSR：用户提交内容做 XSS 转义', async () => {
  const { app, marketStore } = await bootSsrApp();
  await marketStore.insertListing(listing({ name: '<script>alert(1)</script>' }));
  const html = await (await app.request('/resources.html')).text();
  assert.ok(!html.includes('<script>alert(1)</script>'), 'HTML 中不得出现未转义脚本');
  assert.ok(html.includes('&lt;script&gt;alert(1)&lt;/script&gt;'), 'name 转义');
});

test('资源列表页 SSR：无商品 → 200 空态（不 5xx）', async () => {
  const { app } = await bootSsrApp();
  const res = await app.request('/resources.html');
  assert.equal(res.status, 200);
  const html = await res.text();
  assert.ok(html.includes('rl-empty'), '空态提示');
  assert.ok(html.includes('window.__LISTINGS__ = []'), '空数组内嵌');
});

test('市场未挂载（无 OSS 凭证）→ SSR 路由同样 404', async () => {
  const { appNoMarket } = await bootSsrApp();
  assert.equal((await appNoMarket.request('/resource/01JABCDE0000000000000001.html')).status, 404);
  assert.equal((await appNoMarket.request('/resources.html')).status, 404);
  assert.equal((await appNoMarket.request('/sitemap-products.xml')).status, 404);
  assert.equal((await appNoMarket.request('/llms.txt')).status, 404);
});

test('动态 llms.txt：资源重心定位 + 免费款在前 + 价格', async () => {
  const { app, marketStore } = await bootSsrApp();
  // 先插付费款再插免费款，验证免费排前（排序不依赖插入顺序）
  await marketStore.insertListing(listing({})); // priceCents 590 付费
  await marketStore.insertListing(listing({ id: '01JABCDE0000000000000002', name: '免费示例图谱', priceCents: 0 }));
  const res = await app.request('/llms.txt');
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-type') ?? '', /text\/plain/);
  assert.equal(res.headers.get('cache-control'), 'public, max-age=600');
  const txt = await res.text();
  assert.ok(txt.startsWith('# Molio 墨流 · 知识图谱资源库'), '资源重心标题');
  assert.ok(txt.includes('红楼梦人物关系图谱'));
  assert.ok(txt.includes('免费示例图谱'));
  assert.doesNotMatch(txt, /\bMIT\b|永久免费/);
  for (const word of ['Modified Apache 2.0', '云端模型', 'Windows x64', 'Intel Mac', 'Docker']) {
    assert.ok(txt.includes(word), word);
  }
  assert.ok(txt.indexOf('### 免费资源') < txt.indexOf('### 付费资源'), '免费小节在前');
  assert.ok(txt.indexOf('免费示例图谱') < txt.indexOf('红楼梦人物关系图谱'), '免费商品排在付费商品前');
  assert.ok(txt.includes('¥5.9'), '付费价格（分→元）');
});

test('llms.txt：用户提交内容做 HTML 转义', async () => {
  const { app, marketStore } = await bootSsrApp();
  await marketStore.insertListing(listing({ name: '<script>alert(1)</script>' }));
  const txt = await (await app.request('/llms.txt')).text();
  assert.ok(!txt.includes('<script>alert(1)</script>'), '不得出现未转义脚本');
  assert.ok(txt.includes('&lt;script&gt;alert(1)&lt;/script&gt;'), 'name 转义');
});


test('catalog API and SSR keep every active resource beyond the former 200 limit', async () => {
  const {app,marketStore}=await bootSsrApp();
  for(let i=0;i<217;i++) await marketStore.insertListing(listing({id:String(i).padStart(26,'0'),categoryId:'history-literature'}));
  const body=await (await app.request('/market/listings')).json() as {listings:unknown[]};
  assert.equal(body.listings.length,217);
  const html=await (await app.request('/resources.html')).text();
  assert.equal((html.match(/data-resource-id=/g)??[]).length,217);
});
test('catalog upstream failure returns 503, not an empty successful catalog', async () => {
  const {app,marketStore}=await bootSsrApp();
  marketStore.listActiveListings=async()=>{throw new Error('offline');};
  const res=await app.request('/resources.html');
  assert.equal(res.status,503);
  assert.equal(res.headers.get('cache-control'),'no-store');
});

test('SSR 商品页：MarketContent 渲染事实卡/问答/范围/样例/FAQ', async () => {
  const { app, marketStore } = await bootSsrApp();
  const content = JSON.parse(readFileSync(
    path.resolve(process.cwd(), 'test/fixtures/market/math-listing.json'),
    'utf8',
  ));
  await marketStore.insertListing(listing({
    id: '01M4PZPNGWR1YZ1W9GGVTJG82N',
    name: '人教版高中数学五册知识图谱',
    tags: ['高中数学', '高数', '知识图谱'],
    content,
    updatedAt: 1_760_000_000_000,
  }));
  const html = await (await app.request('/resource/01M4PZPNGWR1YZ1W9GGVTJG82N.html')).text();
  assert.ok(html.includes('res-facts'), '事实卡');
  assert.ok(html.includes('200 个'), '事实值');
  assert.ok(html.includes('互斥事件和对立事件有什么区别？'), '知识问答');
  assert.ok(html.includes('集合与逻辑'), '内容范围主题');
  assert.ok(html.includes('先读一段，再决定'), '真实样例');
  assert.ok(html.includes('"@type":"FAQPage"'), 'FAQPage JSON-LD');
  // 别称进结构化数据：AI/Google 才能把「高中数学知识图谱」这类另一种说法
  // 映射到同一份资源（content.seo.aliases → Product.alternateName）。
  assert.ok(html.includes('"alternateName"'), 'Product alternateName 来自 seo.aliases');
  assert.ok(html.includes('高中数学知识图谱'), '别名值原样输出');
  // 标签是检索词（同义词/简称）的另一条通道：进 Product.keywords，
  // AI 摘录与 Google 实体匹配能直接读到，而不只是页面上的可见 span。
  assert.ok(html.includes('"keywords":"高中数学, 高数, 知识图谱"'), 'Product keywords 来自 tags');
  assert.ok(html.includes('"dateModified"'), 'dateModified');
  assert.ok(!html.includes('概述</h2>'), 'content 模式不再渲染旧概述');
});


test('SSR 商品页：只有 AI 自动起草的 draft 显示核对提示', async () => {
  const { app, marketStore } = await bootSsrApp();
  const base = JSON.parse(readFileSync(
    path.resolve(process.cwd(), 'test/fixtures/market/math-listing.json'),
    'utf8',
  ));
  await marketStore.insertListing(listing({
    id: '01JABCDE0000000000000021',
    name: 'AI 草稿内容商品',
    content: { ...base, review: { ...base.review, status: 'draft', autoDrafted: true } },
  }));
  await marketStore.insertListing(listing({
    id: '01JABCDE0000000000000022',
    name: '人工草稿内容商品',
    content: { ...base, review: { ...base.review, status: 'draft', autoDrafted: undefined } },
  }));
  await marketStore.insertListing(listing({
    id: '01JABCDE0000000000000023',
    name: '已核对内容商品',
    content: { ...base, review: { ...base.review, status: 'reviewed', autoDrafted: true } },
  }));
  const autoDraft = await (await app.request('/resource/01JABCDE0000000000000021.html')).text();
  const manualDraft = await (await app.request('/resource/01JABCDE0000000000000022.html')).text();
  const reviewed = await (await app.request('/resource/01JABCDE0000000000000023.html')).text();
  assert.ok(autoDraft.includes('仍在核对中'), 'AI draft 明确提示');
  assert.ok(!manualDraft.includes('仍在核对中'), '存量人工 draft 不加提示，避免 19 个线上商品页突然降级');
  assert.ok(!reviewed.includes('仍在核对中'), 'reviewed 不提示');
});

test('资源库：真实样例可从首页和卡片直达，价格取在售值，首屏不依赖脚本', async () => {
  const { app, marketStore } = await bootSsrApp();
  const content = JSON.parse(readFileSync('test/fixtures/market/math-listing.json', 'utf8'));
  const id = '01M110NNMKNWXKBXT01HVJ06ZW';
  content.samples[0].title = '木石前盟与金玉良缘 <试读>';
  content.seo.description = '整理人物关系和关键回目。';
  await marketStore.insertListing(listing({ id, content, priceCents: 1280 }));
  await marketStore.insertListing(listing({ name: '无样例资源', priceCents: 0 }));
  const html = await (await app.request('/resources.html')).text();
  assert.ok(html.includes('<h1>知识图谱与知识库下载</h1>'));
  assert.ok(html.includes('Obsidian'));
  const hero = html.slice(html.indexOf('class="rl-hero"'), html.indexOf('class="rl-filters"'));
  assert.ok(hero.includes('/resource/' + id + '.html#samples'));
  assert.ok(hero.includes('¥12.8'));
  assert.ok(html.slice(html.indexOf('id="res-grid"')).includes('/resource/' + id + '.html#samples'));
  assert.ok(!html.includes('01JABCDE0000000000000001.html#samples'));
  const detail = await (await app.request('/resource/' + id + '.html')).text();
  const head = detail.slice(0, detail.indexOf('</head>'));
  assert.ok(head.includes('整理人物关系和关键回目。'));
  assert.ok(head.includes('可在线试读'));
  assert.ok(head.includes('¥12.8'));
  const intro = detail.slice(detail.indexOf('<main'), detail.indexOf('class="res-facts'));
  assert.ok(intro.includes('href="#samples"'));
  assert.ok(intro.includes('木石前盟与金玉良缘 &lt;试读&gt;'));
  assert.ok(!detail.includes('<试读>'));
  assert.ok(detail.includes('id="samples"'));
  assert.ok(detail.includes('id="pay-btn"'));
  const basic = await (await app.request('/resource/01JABCDE0000000000000001.html')).text();
  assert.ok(!basic.includes('href="#samples"'));
  assert.ok(!basic.includes('可在线试读'));
});

test('明确标注勿付费的测试资源不进搜索、推荐或公开列表，保留直接测试地址', async () => {
  const { app, marketStore } = await bootSsrApp();
  const categoryId = 'engineering';
  const id = '01M5GT5BA205VXBP3GT7PWK91T';
  await marketStore.insertListing(listing({ id, name: '勿付费下载-测试库-光伏', priceCents: 1, categoryId }));
  await marketStore.insertListing(listing({ name: '软件测试知识库', priceCents: 1, categoryId }));
  for (const route of ['/resources.html', '/sitemap-products.xml', '/llms.txt', '/resource/01JABCDE0000000000000001.html']) {
    const html = await (await app.request(route)).text();
    assert.ok(!html.includes(id), route);
    assert.ok(html.includes('01JABCDE0000000000000001'), route);
  }
  const res = await app.request('/resource/' + id + '.html');
  assert.equal(res.status, 200);
  const html = await res.text();
  assert.ok(html.includes('name="robots" content="noindex, follow"'));
  assert.ok(!html.includes('"@type":"Product"'));
});

test('窄屏相关资源卡不撑宽页面，群二维码不悬浮遮挡试读或购买入口', async () => {
  const { app, marketStore } = await bootSsrApp();
  await marketStore.insertListing(listing({}));
  const page = await (await app.request('/resource/01JABCDE0000000000000001.html')).text();
  assert.ok(page.includes('minmax(min(100%, 340px), 1fr)'));
  assert.ok(page.includes('@media (max-width: 1600px)'));
  assert.ok(page.includes('.float-qr-wrap, .float-qr-pill-wrap { display: none;'));
});

test('外链购买从列表进入对应详情，不触发内置支付，普通付费按钮保持可用', async () => {
  const { app, marketStore } = await bootSsrApp();
  await marketStore.insertListing(listing({ payUrl: 'https://example.com/buy' }));
  await marketStore.insertListing(listing({ id: '01JABCDE0000000000000002' }));
  const page = await (await app.request('/resources.html')).text();
  assert.ok(page.includes('href="/resource/01JABCDE0000000000000001.html">查看详情</a>'));
  assert.ok(!page.includes('data-id="01JABCDE0000000000000001"'));
  assert.ok(page.includes('data-id="01JABCDE0000000000000002"'));
  assert.ok(page.includes('resource_buy_click'));
});

test('资源列表、详情和缺失页共用官网商标、下载入口和许可', async () => {
  const { app, marketStore } = await bootSsrApp();
  await marketStore.insertListing(listing({}));
  for (const url of ['/resources.html', '/resource/01JABCDE0000000000000001.html', '/resource/01JABCDE0000000000000002.html']) {
    const html = await (await app.request(url)).text();
    for (const part of ['rel="icon" type="image/png" href="/images/home/logo-mark.png"',
      'rel="apple-touch-icon" href="/images/home/logo-mark.png"', 'src="/images/home/logo-mark.png"',
      'href="/index.html#download"', 'href="/terms.html"', '/blob/main/LICENSE', 'Modified Apache 2.0',
      'src="/shared.js?v=20261218a"', 'href="/styles.css?v=20261214d"']) {
      assert.ok(html.includes(part), url + ' ' + part);
    }
    assert.doesNotMatch(html, /基于 MIT|数据全在你自己电脑上|数据全程在/);
    if (url.endsWith('1.html')) assert.ok(html.includes('模型提供方'));
  }
});
