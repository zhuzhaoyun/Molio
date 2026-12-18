// node scripts/graph-label-perf.mjs [checkout-root]
// Measures synchronous Pixi scene creation and label updates, not GPU render time or layout convergence.
import { build } from 'esbuild';
import { createRequire } from 'node:module';
import { createHash } from 'node:crypto';
import { resolve } from 'node:path';
const web = createRequire(new URL('../apps/web/package.json', import.meta.url));
const { chromium } = web('@playwright/test');
const root = resolve(process.argv[2] ?? '.');
const { outputFiles } = await build({
  stdin: {
    contents: `export { PixiGraphEngine } from './engine/pixiGraphEngine';
               export { DEFAULT_SETTINGS, LIGHT_THEME } from './types';`,
    resolveDir: resolve(root, 'apps/web/src/components/graph'),
  },
  define: { 'import.meta.env.DEV': 'false' },
  format: 'iife', globalName: 'graphBench', platform: 'browser', bundle: true, write: false,
});
const browser = await chromium.launch();
try {
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  await page.setContent('<body style="margin:0"><div style="width:1440px;height:900px" id="graph"></div></body>');
  await page.addScriptTag({ content: outputFiles[0].text });
  const result = await page.evaluate(async () => {
    const { PixiGraphEngine, DEFAULT_SETTINGS, LIGHT_THEME } = window.graphBench;
    const engine = await PixiGraphEngine.create(document.querySelector('#graph'), {
      ...DEFAULT_SETTINGS, theme: LIGHT_THEME,
    });
    const nodes = Array.from({ length: 5000 }, (_, i) => ({
      key: i + '.md', path: i + '.md', label: '图谱节点 ' + i, linkCount: 4,
    }));
    const seed = new Map(nodes.map(({ key }, i) => [key, {
      x: (i % 100 - 50) * 16, y: (Math.floor(i / 100) - 25) * 20,
    }]));
    const edges = nodes.flatMap(({ key }, i) => [1, 117].map(d => ({
      source: key, target: nodes[(i + d) % nodes.length].key,
    })));
    const init = [], batches = [];
    let visible;
    for (let pass = 0; pass < 9; pass++) {
      const start = performance.now();
      engine.setData(nodes, edges, seed);
      engine.sim.stop();
      const ready = performance.now();
      // Freeze simulation and replay the same 30 viewport changes. No RAF, no rasterization.
      const transform = engine.currentTransform;
      const batch = [];
      for (let frame = 0; frame < 30; frame++) {
        engine.currentTransform = { x: -frame * 9, y: -frame * 6, k: 0.8 + frame / 60 };
        engine.syncLabels();
      }
      const end = performance.now();
      for (const rd of engine.nodeRenderData) {
        if (rd.label?.visible) batch.push(rd.simulationData.id);
      }
      engine.currentTransform = transform;
      visible = batch;
      if (pass >= 2) {
        init.push(ready - start);
        batches.push(end - ready);
      }
    }
    const labels = engine.labelsLayer.children.length;
    engine.destroy();
    const median = arr => arr.sort((a, b) => a - b)[Math.floor(arr.length / 2)];
    return { initMs: median(init), sync30Ms: median(batches), labels, visible };
  });
  const { visible, ...times } = result;
  if (!visible.length) throw new Error('No labels visible at final zoom');
  console.log({ ...times, visible: visible.length,
    hash: createHash('sha256').update(JSON.stringify(visible)).digest('hex').slice(0, 16) });
} finally {
  await browser.close();
}
