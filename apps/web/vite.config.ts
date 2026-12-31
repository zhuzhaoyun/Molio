import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import path from 'path';
import { readFileSync } from 'node:fs';
import { viteStaticCopy } from 'vite-plugin-static-copy';

let openUIBuild = false;

export default defineConfig({
  plugins: [
    react(),
    {
      // This profile has no dynamic icon picker. Avoid shipping the whole
      // lucide catalog (over 1,600 chunks) for a handful of local controls.
      name: 'molio-openui-static-icons',
      enforce: 'pre',
      apply: 'build',
      resolveId(source, importer) {
        if (importer?.includes('/@openuidev/react-components/') && source === 'lucide-react/dynamicIconImports.mjs') {
          return '\0molio:openui-icons';
        }
      },
      load(id) {
        if (id === '\0molio:openui-icons') return 'export default {};';
      },
    },
    {
      name: 'molio-desktop-entry',
      transformIndexHtml: {
        order: 'pre',
        handler: html => process.env.VITE_MOLIO_HARNESS === '1'
          ? html.replace('/src/main.tsx', '/src/harness-main.tsx') : html,
      },
    },
    {
      name: 'molio-openui-notices',
      apply: 'build',
      configResolved(config) {
        // Match the same resolved env as import.meta.env, including .env files.
        openUIBuild = (config.env.VITE_MOLIO_OPENUI ?? '1') === '1';
      },
      generateBundle() {
        if (!openUIBuild) return;
        // The pinned @openuidev packages share the same Thesys MIT notice.
        for (const [name, pkg] of [['OpenUI', '@openuidev/intelligent-ui-library'], ['Zod', 'zod']]) {
          this.emitFile({ type: 'asset', fileName: 'licenses/' + name + '.txt',
            source: readFileSync(path.resolve(__dirname, 'node_modules', pkg, 'LICENSE')) });
        }
      },
    },
    // pdf.js CJK 字形映射 —— 构建期拷一次；pdfCMapOptions() 通过 BASE_URL + 'cmaps/' 引用
    viteStaticCopy({
      // v4 始终保留目录结构，stripBase 平铺到 dist/cmaps/，与 pdfCMapOptions() 的 /cmaps/ 引用一致
      targets: [
        { src: 'node_modules/pdfjs-dist/cmaps/*', dest: 'cmaps', rename: { stripBase: true } },
      ],
    }),
  ],
  resolve: {
    alias: {
      // Alias for vendored doocs-md module
      '@molio/doocs-md': path.resolve(__dirname, 'vendor/doocs-md'),
    },
  },
  // pdf-worker.mjs（pdf.js worker 包装入口）被 pdf.js 以 `type: "module"` 创建，
  // `?worker&url` 的打包产物必须是 ES module（iife 无法作为模块 worker 实例化）。
  worker: {
    format: 'es',
  },
  build: {
    rollupOptions: {
      output: {
        // 稳定的 vendor 分包：框架层与 markdown 渲染层各自独立 chunk，
        // 业务代码迭代不打爆用户缓存。pixi/d3/marked/hljs 本体已由路由级
        // lazy（App.tsx / HomePage.tsx）拆出首屏，这里只做归拢。
        manualChunks(id: string) {
          if (!id.includes('node_modules')) return undefined;
          // Keep OpenUI's optional math fonts out of the normal Markdown chunk.
          if (openUIBuild && id.includes('/node_modules/katex/')) return undefined;
          if (/node_modules\/(react|react-dom|scheduler|react-router|react-router-dom)\//.test(id)) {
            return 'vendor-react';
          }
          if (/node_modules\/(marked|highlight\.js|katex|dompurify|isomorphic-dompurify|front-matter)\//.test(id)) {
            return 'vendor-md';
          }
          return undefined;
        },
      },
    },
  },
  server: {
    // 端口可被 MOLIO_E2E_WEB_PORT / PORT 覆盖：5173 常被另一个 worktree 的
    // dev server 占用，而复用它会跑到别人的旧代码上（页面正常、断言全红）。
    port: Number(process.env['MOLIO_E2E_WEB_PORT'] ?? process.env['PORT'] ?? 5173),
    strictPort: true,
    proxy: {
      '/api': {
        target: process.env['MOLIO_DAEMON'] ?? 'http://localhost:3100',
        changeOrigin: true,
      },
    },
  },
});
