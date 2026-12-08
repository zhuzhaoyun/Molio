// apps/cloud/src/ssr/routes.ts
// 官网商品页 SSR 路由（设计：docs/2026-09-01-ssr-product-pages-design.md）。
// molio.cn 的 nginx 把 /resource/*.html 与 /sitemap-products.xml 反代到本服务；
// 页面在请求时实时读市场数据渲染 —— 新商品上架即可收录，零构建步骤。
//
// 容错原则（设计 §2.6）：市场数据取不到时返回真实 404 / 空 sitemap，
// 绝不 5xx 长阻塞拖垮爬虫与代理链路。
import { Hono, type Context } from 'hono';
import { MarketServiceError, type MarketService } from '../market/service.js';
import { renderListingPage, renderLlmsTxt, renderNotFoundPage, renderProductPage, renderProductsSitemap, resolveProductGroups } from './render.js';

export interface SsrRoutesDeps { service: MarketService; }

/** 商品页缓存 1 小时：商品信息变化不频繁，缓存显著降低 FC 冷启动暴露面 */
const PAGE_CACHE = 'public, max-age=3600';
const SITEMAP_CACHE = 'public, max-age=600';
/** 404 不缓存：新商品上架后不能因为早前的一次 404 被挡在缓存里 */
const MISS_CACHE = 'no-store';

// ULID 是 26 位 Crockford base32；放宽到字母数字 1-64，其余交给 service 判 404
const ID_RE = /^[0-9A-Za-z]{1,64}\.html$/;

export function ssrRoutes(deps: SsrRoutesDeps): Hono {
  const app = new Hono();

  app.get('/resource/:id', async (c) => {
    const raw = c.req.param('id');
    if (!ID_RE.test(raw)) return notFound(c);
    const id = raw.slice(0, -'.html'.length);
    try {
      const listing = await deps.service.get(id);
      // 相关商品：**优先同分类**，不足 6 个再用其它补齐；取失败不影响主内容（空即可）。
      //
      // 2026-10-07 改：原实现是「全量列表排除自身取前 6」，那与当前商品毫无关系——
      // 实测两个免费款详情页（周易 / 老庄）的「相关资源」是完全相同的 6 个，
      // 因为所有页面看到的都是列表顺序最前那 6 个。这既不是「相关」，也起不到导流作用。
      // 改成按 categoryId 分组后，同题材商品会浮到前面（例：哲学免费款先带出哲学付费款）。
      const all = await deps.service.list().catch(() => []);
      const pool = all.filter((l) => l.id !== id);
      const sameCategory = listing.categoryId
        ? pool.filter((l) => l.categoryId === listing.categoryId)
        : [];
      // 只推荐同分类；不足 6 个不拿无关商品凑数。分类为空的旧数据也不跨类推荐。
      const related = sameCategory.slice(0, 6);
      // 组合推荐组（古籍全套 / K12 配套科目）：按当前在售目录解析，全套未上架自动隐藏
      const groups = resolveProductGroups(all);
      c.header('Cache-Control', PAGE_CACHE);
      return c.html(renderProductPage(listing, related, groups));
    } catch (e) {
      if (!(e instanceof MarketServiceError && e.status === 404)) {
        // 非预期错误（DB 故障等）：记日志，但对爬虫仍按 404 降级（设计约定，不产生 5xx）
        console.error('[cloud] ssr render error:', e);
      }
      return notFound(c);
    }
  });

  app.get('/resources.html', async (c) => {
    c.header('Cache-Control', 'no-store');
    try {
      return c.html(renderListingPage(await deps.service.list()));
    } catch (e) {
      console.error('[cloud] ssr listing error:', e);
      return c.html('<!doctype html><html lang="zh-CN"><meta charset="utf-8"><title>资源暂时无法加载</title><main><h1>资源暂时无法加载</h1><p>请稍后重试。</p><a href="/resources.html">重新加载</a></main></html>', 503);
    }
  });

  app.get('/sitemap-products.xml', async (c) => {
    let listings: Awaited<ReturnType<MarketService['list']>> = [];
    try {
      listings = await deps.service.list();
    } catch (e) {
      // 接口故障 → 输出合法空 sitemap，好过 5xx（爬虫会重试，空集不伤收录存量）
      console.error('[cloud] ssr sitemap error:', e);
    }
    c.header('Content-Type', 'application/xml; charset=utf-8');
    c.header('Cache-Control', SITEMAP_CACHE);
    return c.body(renderProductsSitemap(listings));
  });

  app.get('/llms.txt', async (c) => {
    let listings: Awaited<ReturnType<MarketService['list']>> = [];
    try {
      listings = await deps.service.list();
    } catch (e) {
      // 接口故障 → 返回合法但商品为空的 llms.txt（骨架仍在），好过 5xx 拖垮 AI 爬虫
      console.error('[cloud] ssr llms.txt error:', e);
    }
    c.header('Content-Type', 'text/plain; charset=utf-8');
    c.header('Cache-Control', SITEMAP_CACHE);
    return c.body(await renderLlmsTxt(listings));
  });

  return app;
}

function notFound(c: Context): Response {
  c.header('Cache-Control', MISS_CACHE);
  return c.html(renderNotFoundPage(), 404);
}
