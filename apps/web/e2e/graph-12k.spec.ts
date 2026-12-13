/**
 * @area graph
 * @priority P2
 *
 * Opt-in benchmark. Use an isolated daemon and compare on the same GPU, display
 * and Chromium build. Wall time and frame rate are measurements, not CI gates.
 */
import { test, expect, type Page } from '@playwright/test';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const api = 'http://localhost:' + (process.env.MOLIO_E2E_DAEMON_PORT ?? 3100) + '/api/knowledge/vaults';
const total = 12_000;
const size = 300;
test.use({
  launchOptions: { args: process.platform === 'win32' ? ['--enable-gpu', '--use-angle=d3d11'] : ['--enable-gpu'] },
  viewport: { width: 1600, height: 1000 },
});

function writeNotes(dir: string) {
  const name = (i: number) => '笔记' + String(i).padStart(5, '0');
  for (let i = 0; i < total; i++) {
    const section = Math.floor(i / size);
    const folder = join(dir, '主题' + String(section).padStart(2, '0'));
    if (i % size === 0) mkdirSync(folder);
    const offsets = [1, 5 + (i * 3) % 13, 31 + (i * 7) % 49, i % 8 === 0 ? size + i % 133 : 82 + (i * 11) % 47];
    const links = offsets.map(d => '[[' + name(d >= size ? (i + d) % total : section * size + ((i + d) % size)) + ']]');
    writeFileSync(join(folder, name(i) + '.md'), '# ' + name(i) + '\n\n' + links.join(' ') + '\n\n主题相关的笔记。\n');
  }
}

async function sample(page: Page, mode: 'zoom' | 'drag' | 'idle', duration: number) {
  const result = await page.evaluate(async ({ mode, duration }) => {
    const engine = window.__graphEngine!;
    const canvas = engine.canvas;
    const rect = canvas.getBoundingClientRect();
    const x = rect.left + rect.width * 0.52, y = rect.top + rect.height * 0.51;
    // Count actual Pixi submissions as well as animation callbacks. Idle rAF
    // continues to fire when the canvas is entirely static.
    const { renderer } = (engine as unknown as { app: { renderer: { render: (stage: unknown) => void } } }).app;
    const render = renderer.render;
    let draws = 0;
    const intervals: number[] = [];
    const scales = new Set<number>();
    let elapsed = 0;
    try {
      await new Promise<void>(resolve => requestAnimationFrame(() => {
        let last = 0;
        const start = performance.now();
        renderer.render = function (stage) { draws++; render.call(this, stage); };
        const tick = () => {
          const now = performance.now();
          if (last > 0) intervals.push(now - last);
          last = now;
          elapsed = now - start;
          if (elapsed >= duration) return resolve();
          const init = { view: window, cancelable: true, bubbles: true };
          if (mode === 'zoom') {
            canvas.dispatchEvent(new WheelEvent('wheel', {
              ...init, clientX: x, clientY: y, deltaY: Math.floor(elapsed / 600) % 2 ? -14 : 14,
            }));
            scales.add(engine.getViewport().k);
          } else if (mode === 'drag') {
            window.dispatchEvent(new MouseEvent('mousemove', {
              ...init, buttons: 1, clientX: x + 80 * Math.cos(elapsed / 290), clientY: y + 45 * Math.sin(elapsed / 290),
            }));
          }
          requestAnimationFrame(tick);
        };
        tick();
      }));
    } finally {
      renderer.render = render;
    }
    intervals.sort((a, b) => a - b);
    return {
      mode, elapsedMs: Math.round(elapsed), draws, renderFps: +(draws * 1000 / elapsed).toFixed(1),
      p95FrameMs: Math.round(intervals[Math.floor(intervals.length * 0.95)]),
      zoomLevels: scales.size, dragging: engine.getSimState().dragging, alpha: engine.getSimState().alpha,
    };
  }, { mode, duration });
  console.log(result);
  if (mode === 'zoom') expect(result.zoomLevels).toBeGreaterThan(1);
  if (mode === 'drag') expect(result.dragging).toBe(true);
  if (mode !== 'idle') expect(result.draws).toBeGreaterThan(1);
}

test('12k notes, 48k edges, full view and layout recovery', async ({ page }, info) => {
  test.skip(process.env.MOLIO_GRAPH_BENCH !== '1', 'Set MOLIO_GRAPH_BENCH=1 to run the large-vault benchmark');
  test.setTimeout(450_000);
  if (!process.env.MOLIO_E2E_DATA_DIR || process.env.MOLIO_E2E_REUSE_SERVERS === '1') {
    throw new Error('Use an isolated Playwright daemon for this benchmark');
  }
  const dir = mkdtempSync(join(tmpdir(), 'molio-graph-12k-'));
  let id = '';
  try {
    writeNotes(dir);
    const response = await fetch(api, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: '12k graph performance isolated test', path: dir }),
    });
    expect(response.ok).toBeTruthy();
    id = (await response.json()).id;
    await page.addInitScript(id => localStorage.setItem('molio.activeVaultId', id), id);
    const start = Date.now();
    await page.goto('/knowledge?vault=' + id + '&panel=graph', { waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => window.__graphEngine?.getTrunkClustersInfo().length, null, { timeout: 110_000 });
    console.log({ firstViewMs: Date.now() - start, ...await page.evaluate(() => {
      const e = window.__graphEngine!;
      const clusters = e.getTrunkClustersInfo();
      const gl = e.canvas.getContext('webgl2') ?? e.canvas.getContext('webgl');
      const ext = gl?.getExtension('WEBGL_debug_renderer_info');
      return { clusters: clusters.length, largest: Math.max(...clusters.map(c => c.size)),
        gpu: ext && gl?.getParameter(ext.UNMASKED_RENDERER_WEBGL) };
    }) });

    const toggle = page.getByTestId('graph-view-mode-toggle');
    const switchAt = Date.now();
    await toggle.click();
    await page.waitForFunction(n => window.__graphEngine?.getSnapshot()?.nodes.length === n, total, { timeout: 45_000 });
    console.log({ switchMs: Date.now() - switchAt });
    expect(await page.evaluate(() => window.__graphEngine!.getLinkCount())).toBe(48_000);
    await page.waitForFunction(() => window.__graphEngine!.getSimState().alpha <= 0.001, null, { timeout: 240_000 });
    console.log({ settledMs: Date.now() - switchAt });
    await page.mouse.move(3, 3);
    await page.waitForTimeout(900);
    await page.screenshot({ path: info.outputPath('full-12k.png') });
    await sample(page, 'idle', 1700);
    await sample(page, 'zoom', 3500);

    const point = await page.evaluate(() => {
      const e = window.__graphEngine!;
      const { tx, ty, k } = e.getViewport();
      const box = e.canvas.getBoundingClientRect();
      const points = e.getSnapshot()!.nodes.map(n => ({
        x: (n.x + box.width / 2) * k + tx, y: (n.y + box.height / 2) * k + ty,
      }));
      const p = points.find(p => p.x > 110 && p.y > 120 && p.x < box.width - 210 && p.y < box.height - 115)!;
      return { x: p.x + box.left, y: p.y + box.top };
    });
    await page.mouse.move(point.x, point.y);
    await page.mouse.down();
    await sample(page, 'drag', 3000);
    const saved = page.waitForResponse(r => r.url().includes('/layout/') && r.request().method() === 'PUT');
    await page.mouse.up();
    expect((await saved).status()).toBe(204);
    await page.mouse.move(3, 3);
    await page.waitForTimeout(600);
    await sample(page, 'idle', 1700);
    const previous = await page.evaluate(() => window.__graphEngine!.getSnapshot()!.nodes);
    const restart = Date.now();
    await page.reload();
    await page.waitForFunction(() => window.__graphEngine?.getLayoutState().restored, null, { timeout: 45_000 });
    const restoreMs = Date.now() - restart;
    const error = await page.evaluate(previous => {
      const points = window.__graphEngine!.getSnapshot()!.nodes;
      if (previous.length !== points.length || points.some((p, i) => previous[i].key !== p.key)) return Infinity;
      return Math.max(...points.map((p, i) => Math.hypot(previous[i].x - p.x, previous[i].y - p.y)));
    }, previous);
    console.log({ restoreMs, maxPositionError: error });
    expect(error).toBeLessThan(0.001);
    await toggle.click();
    await page.waitForFunction(() => window.__graphEngine?.getTrunkMode());
  } finally {
    await page.close();
    try {
      if (id) await fetch(api + '/' + id, { method: 'DELETE' });
    } finally {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
    }
  }
});
