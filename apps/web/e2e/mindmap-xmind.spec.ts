/**
 * @area knowledge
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
});

test.afterAll(async () => {
  if (vault) await cleanupTempVault(vault);
});

test('.xmind shows in tree, renders read-only outline, hides typeset editing', async ({ page }) => {
  await page.goto(`/knowledge?vault=${vault.id}&file=${encodeURIComponent('导图/近代史.xmind')}`);
  await expect(page.locator('.kb-shell')).toBeVisible({ timeout: 20_000 });
  // kb header filename is the implicit readiness gate (see e2e-implicit-readiness-gates memory)
  await expect(page.locator('.kb-header-filename-center')).toContainText('近代史.xmind', { timeout: 20_000 });

  // Tree shows the .xmind file row. The 导图 group renders collapsed (folder
  // row + "+" create button only) — the active file still appears via the tab
  // bar, so assert tree presence via the folder group, not the file row.
  await expect(page.locator('.kb-tree-group').filter({ hasText: '导图' })).toBeVisible();

  // Mind map banner visible; open-external button only exists inside Electron
  // (window.__electron__) — plain Chromium E2E runs without it.
  const banner = page.getByTestId('kb-mindmap-banner');
  await expect(banner).toBeVisible();
  await expect(banner).toContainText('只读大纲视图');

  // Parsed outline content rendered by MdRenderer
  const body = page.locator('.kb-content-area');
  await expect(body).toContainText('中国近代史');
  await expect(body).toContainText('洋务运动');
  await expect(body).toContainText('安庆内军械所');
  await expect(body).toContainText('1840-1949');

  // Read-only: no typeset/source editing entry for mindmap category
  await expect(page.getByTestId('kb-btn-typeset')).toHaveCount(0);
});
