/**
 * @area kb
 * @priority P1
 */
import { test, expect } from '@playwright/test';
import fs from 'node:fs';
import path from 'node:path';
import { zipSync, strToU8 } from 'fflate';
import { createTempVault, cleanupTempVault, type TempVault } from './helpers/cleanup';

let vault: TempVault;

test.beforeAll(async () => {
  vault = await createTempVault('e2e-xmind');
  const dir = path.join(vault.path, '导图');
  fs.mkdirSync(dir, { recursive: true });
  const xmind = zipSync({
    'content.json': strToU8(JSON.stringify([
      {
        id: 's1',
        title: '中国近代史',
        rootTopic: {
          id: 'r1',
          title: '中国近代史',
          notes: { plain: { content: '1840-1949' } },
          labels: ['历史'],
          children: {
            attached: [
              {
                id: 't1',
                title: '洋务运动',
                children: {
                  attached: [
                    { id: 't1-1', title: '安庆内军械所' },
                  ],
                },
              },
              { id: 't2', title: '戊戌变法' },
            ],
          },
        },
      },
    ])),
  });
  fs.writeFileSync(path.join(dir, '近代史.xmind'), xmind);
  fs.writeFileSync(
    path.join(dir, '复习大纲.md'),
    '# 中国近代史\n\n## 洋务运动\n\n### 安庆内军械所\n\n## 戊戌变法\n',
  );
});

test.afterAll(async () => {
  if (vault) await cleanupTempVault(vault);
});

test('.xmind shows in tree, renders read-only outline, hides typeset editing', async ({ page }) => {
  // Stub the Electron bridge so the open-in-XMind button renders and we can
  // assert it routes the correct absolute path through openPath.
  await page.addInitScript(() => {
    (window as unknown as { __electron__: { openPath: (p: string) => void } }).__electron__ = {
      openPath: (p: string) => {
        (window as unknown as { __openedPath?: string }).__openedPath = p;
      },
    };
  });
  await page.goto(`/knowledge?vault=${vault.id}&file=${encodeURIComponent('导图/近代史.xmind')}`);
  await expect(page.locator('.kb-shell')).toBeVisible({ timeout: 20_000 });
  // kb header filename is the implicit readiness gate (see e2e-implicit-readiness-gates memory)
  await expect(page.locator('.kb-header-filename-center')).toContainText('近代史.xmind', { timeout: 20_000 });

  // Tree shows the .xmind file row. The 导图 group renders collapsed (folder
  // row + "+" create button only) — the active file still appears via the tab
  // bar, so assert tree presence via the folder group, not the file row.
  await expect(page.locator('.kb-tree-group').filter({ hasText: '导图' })).toBeVisible();

  // Mind map banner + Electron-gated open button with the right path
  const banner = page.getByTestId('kb-mindmap-banner');
  await expect(banner).toBeVisible();
  await expect(banner).toContainText('只读大纲视图');
  await page.getByTestId('kb-mindmap-open-external').click();
  await expect.poll(() => page.evaluate(() => (window as unknown as { __openedPath?: string }).__openedPath))
    .toContain('近代史.xmind');

  // Parsed outline content rendered by MdRenderer
  const body = page.locator('.kb-content-area');
  await expect(body).toContainText('中国近代史');
  await expect(body).toContainText('洋务运动');
  await expect(body).toContainText('安庆内军械所');
  await expect(body).toContainText('1840-1949');

  // Read-only: no typeset/source editing entry for mindmap category
  await expect(page.getByTestId('kb-btn-typeset')).toHaveCount(0);
});

test('oversized .xmind shows a too-large hint instead of a blank outline', async ({ page }) => {
  const bigVault = await createTempVault('e2e-xmind-big');
  try {
    // 51MB sparse-ish container > MAX_VIEW_SIZE (50MB): daemon returns
    // tooLarge:true with empty content — the view must say so, not go blank.
    const content = Buffer.alloc(51 * 1024 * 1024, 0x50);
    content.write('PK', 0, 'utf-8');
    fs.writeFileSync(path.join(bigVault.path, 'big.xmind'), content);

    await page.goto(`/knowledge?vault=${bigVault.id}&file=${encodeURIComponent('big.xmind')}`);
    await expect(page.locator('.kb-shell')).toBeVisible({ timeout: 20_000 });
    const banner = page.getByTestId('kb-mindmap-banner');
    await expect(banner).toBeVisible({ timeout: 20_000 });
    await expect(page.locator('.kb-content-area')).toContainText('无法预览', { timeout: 10_000 });
  } finally {
    await cleanupTempVault(bigVault);
  }
});

test('.md toggles between outline and read-only mind map view', async ({ page }) => {
  await page.goto(`/knowledge?vault=${vault.id}&file=${encodeURIComponent('导图/复习大纲.md')}`);
  await expect(page.locator('.kb-shell')).toBeVisible({ timeout: 20_000 });
  await expect(page.locator('.kb-header-filename-center')).toContainText('复习大纲.md', { timeout: 20_000 });

  // Outline first: MdRenderer text visible, no canvas
  await expect(page.locator('.kb-content-area')).toContainText('安庆内军械所');

  // Toggle to mind map view: canvas mounts an svg (markmap)
  await page.getByTestId('kb-btn-mindmap-toggle').click();
  const canvas = page.getByTestId('kb-mindmap-canvas');
  await expect(canvas).toBeVisible({ timeout: 20_000 });
  await expect(canvas.locator('svg')).toBeVisible();
  await expect(canvas).toContainText('安庆内军械所');

  // Toggle back: outline returns, canvas gone
  await page.getByTestId('kb-btn-mindmap-toggle').click();
  await expect(page.getByTestId('kb-mindmap-canvas')).toHaveCount(0);
  await expect(page.locator('.kb-content-area')).toContainText('安庆内军械所');
});

test('.xmind toggles to the same mind map canvas from its banner', async ({ page }) => {
  await page.goto(`/knowledge?vault=${vault.id}&file=${encodeURIComponent('导图/近代史.xmind')}`);
  await expect(page.locator('.kb-shell')).toBeVisible({ timeout: 20_000 });
  await expect(page.locator('.kb-header-filename-center')).toContainText('近代史.xmind', { timeout: 20_000 });

  await page.getByTestId('kb-btn-mindmap-toggle').click();
  const canvas = page.getByTestId('kb-mindmap-canvas');
  await expect(canvas).toBeVisible({ timeout: 20_000 });
  await expect(canvas.locator('svg')).toBeVisible();
  await expect(canvas).toContainText('安庆内军械所');
});

test('.md exports as .xmind from the export menu', async ({ page }) => {
  await page.goto(`/knowledge?vault=${vault.id}&file=${encodeURIComponent('导图/复习大纲.md')}`);
  await expect(page.locator('.kb-shell')).toBeVisible({ timeout: 20_000 });
  await expect(page.locator('.kb-header-filename-center')).toContainText('复习大纲.md', { timeout: 20_000 });

  await page.getByTestId('kb-btn-export-image').click();
  const item = page.getByTestId('kb-export-xmind');
  await expect(item).toBeVisible();

  const [download] = await Promise.all([
    page.waitForEvent('download'),
    item.click(),
  ]);
  expect(download.suggestedFilename()).toBe('复习大纲.xmind');
});
