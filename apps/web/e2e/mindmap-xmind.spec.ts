/**
 * @area kb
 * @priority P1
 */
import { test, expect } from '@playwright/test';
import * as assert_1 from 'node:assert/strict';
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
  // Tall document for the scroll-restore case: enough paragraphs to scroll.
  // Tall AND an outline note (the 导图 toggle this test clicks only appears
  // for outline-style notes): one heading plus a long bullet list.
  const tall = [
    '# 长文档',
    '',
    '## 小节',
    '',
    ...Array.from({ length: 150 }, (_, i) => `- 第 ${i + 1} 条：这里有一些内容让文档足够长，可以滚动。`),
  ].join('\n');
  fs.writeFileSync(path.join(dir, '长文档.md'), tall);
  // Prose-only note: one H1 over paragraphs — nothing worth mapping.
  fs.writeFileSync(
    path.join(dir, '纯段落.md'),
    '# 随笔\n\n这是一段没有结构的文字。\n\n又是一段。\n',
  );
  // Article: section headings over paragraphs. A mind map would carry only
  // the section titles — a TOC skeleton — so it gets no entry either.
  fs.writeFileSync(
    path.join(dir, '文章.md'),
    [
      '# 一篇文章', '', '## 背景', '', '这是写给读者看的正文。'.repeat(30),
      '', '## 经过', '', '这是写给读者看的正文。'.repeat(30),
      '', '## 结论', '', '这是写给读者看的正文。'.repeat(30), '',
    ].join('\n'),
  );
});

/** 导图 is a VIEW action that lives in the header for every mappable file —
 *  icon-only (label in the tooltip), and for .md right of the file-actions
 *  divider so it never competes with the signature 排版 button. */
async function expectHeaderToggle(
  page: import('@playwright/test').Page,
  opts: { afterDivider: boolean },
): Promise<void> {
  const toggle = page.getByTestId('kb-btn-mindmap-toggle');
  await expect(toggle).toBeVisible({ timeout: 20_000 });
  const placed = await page.evaluate(() => {
    const actions = document.querySelector('.kb-header-actions');
    const divider = actions?.querySelector('.kb-header-actions-divider');
    const btn = actions?.querySelector('[data-testid="kb-btn-mindmap-toggle"]');
    if (!actions || !btn) return 'missing';
    if (!divider) return 'no-divider';
    // compareDocumentPosition answers "where is the ARGUMENT relative to me":
    // FOLLOWING here = the divider comes after the button.
    const dividerAfterButton = (btn.compareDocumentPosition(divider) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0;
    return dividerAfterButton ? 'before-divider' : 'after-divider';
  });
  expect(placed).toBe(opts.afterDivider ? 'after-divider' : 'no-divider');
  await expect(toggle).toHaveText('');
}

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

  // Read-only strip + Electron-gated open button with the right path
  const banner = page.getByTestId('kb-mindmap-banner');
  await expect(banner).toBeVisible();
  await expect(banner).toContainText('只读');
  // The strip carries no view toggle of its own — the 导图 entry lives in the
  // header, exactly where it is for .md files.
  await expect(banner.getByTestId('kb-btn-mindmap-toggle')).toHaveCount(0);
  await expectHeaderToggle(page, { afterDivider: false });
  // One action, one entry: the strip's labelled button replaces the header's
  // generic open-external icon for this file type.
  await expect(page.getByTestId('kb-btn-open-external')).toHaveCount(0);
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
    // Nothing parsed → nothing to map: the toggle stays out of the header.
    await expect(page.getByTestId('kb-btn-mindmap-toggle')).toHaveCount(0);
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
  await expectHeaderToggle(page, { afterDivider: true });

  // Toggle to mind map view: canvas mounts an svg (markmap)
  await page.getByTestId('kb-btn-mindmap-toggle').click();
  const canvas = page.getByTestId('kb-mindmap-canvas');
  await expect(canvas).toBeVisible({ timeout: 20_000 });
  await expect(canvas.locator('svg')).toBeVisible();
  await expect(canvas).toContainText('安庆内军械所');
  // The export-image target (#output) is gone in this view: the button steps
  // aside (disabled, stays in place) instead of failing on click.
  await expect(page.getByTestId('kb-btn-export-image')).toBeDisabled();

  // Toggle back: outline returns, canvas gone, export works again
  await page.getByTestId('kb-btn-mindmap-toggle').click();
  await expect(page.getByTestId('kb-mindmap-canvas')).toHaveCount(0);
  await expect(page.locator('.kb-content-area')).toContainText('安庆内军械所');
  await expect(page.getByTestId('kb-btn-export-image')).toBeEnabled();
});

test('.xmind toggles to the same mind map canvas from the header', async ({ page }) => {
  await page.goto(`/knowledge?vault=${vault.id}&file=${encodeURIComponent('导图/近代史.xmind')}`);
  await expect(page.locator('.kb-shell')).toBeVisible({ timeout: 20_000 });
  await expect(page.locator('.kb-header-filename-center')).toContainText('近代史.xmind', { timeout: 20_000 });
  await expect(page.locator('.kb-content-area')).toContainText('安庆内军械所', { timeout: 20_000 });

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

  // Downloaded bytes are a real zip (triggerDownload must not revoke early →
  // 0-byte files on some browsers).
  const stream = await download.createReadStream();
  const chunks: Buffer[] = [];
  for await (const chunk of stream) chunks.push(chunk as Buffer);
  const body = Buffer.concat(chunks);
  assert_1.ok(body.length > 100, `download non-trivial, got ${body.length} bytes`);
  assert_1.equal(body[0], 0x50);
  assert_1.equal(body[1], 0x4b);
});

test('.xmind files show no export-as-xmind menu item', async ({ page }) => {
  await page.goto(`/knowledge?vault=${vault.id}&file=${encodeURIComponent('导图/近代史.xmind')}`);
  await expect(page.locator('.kb-shell')).toBeVisible({ timeout: 20_000 });
  await expect(page.locator('.kb-header-filename-center')).toContainText('近代史.xmind', { timeout: 20_000 });
  // Mindmap category has no export control at all (image export is a reading/
  // typeset action; re-exporting .xmind is pointless).
  await expect(page.getByTestId('kb-btn-export-image')).toHaveCount(0);
  await expect(page.getByTestId('kb-export-xmind')).toHaveCount(0);
});

test('mind map round trip preserves reading scroll position', async ({ page }) => {
  await page.goto(`/knowledge?vault=${vault.id}&file=${encodeURIComponent('导图/长文档.md')}`);
  await expect(page.locator('.kb-shell')).toBeVisible({ timeout: 20_000 });
  await expect(page.locator('.kb-header-filename-center')).toContainText('长文档.md', { timeout: 20_000 });

  // Scroll well into the document (e2e-implicit-readiness-gates: wait for real content)
  await expect(page.locator('.kb-content-area').locator('h1', { hasText: '长文档' })).toBeVisible({ timeout: 20_000 });
  await page.evaluate(() => {
    const el = document.querySelector('.kb-content-area') as HTMLElement;
    el.scrollTop = 1500;
  });
  await expect.poll(() => page.evaluate(() => (document.querySelector('.kb-content-area') as HTMLElement).scrollTop))
    .toBeGreaterThan(1000);

  // Toggle mind map on and back off
  await page.getByTestId('kb-btn-mindmap-toggle').click();
  await expect(page.getByTestId('kb-mindmap-canvas')).toBeVisible({ timeout: 20_000 });
  await page.getByTestId('kb-btn-mindmap-toggle').click();

  // Reading position restored (scroll memory was not polluted by the canvas swap)
  await expect.poll(() => page.evaluate(() => (document.querySelector('.kb-content-area') as HTMLElement).scrollTop),
    { timeout: 10_000 })
    .toBeGreaterThan(1000);
});

test('export-as-xmind disabled while there are unsaved changes', async ({ page }) => {
  await page.goto(`/knowledge?vault=${vault.id}&file=${encodeURIComponent('导图/复习大纲.md')}`);
  await expect(page.locator('.kb-shell')).toBeVisible({ timeout: 20_000 });
  await expect(page.locator('.kb-header-filename-center')).toContainText('复习大纲.md', { timeout: 20_000 });

  // Typeset mode → type → unsaved marker lights up
  await page.getByTestId('kb-btn-typeset').click();
  const editor = page.locator('.kb-typeset-editor textarea, .kb-typeset-editor [contenteditable="true"]').first();
  await expect(editor).toBeVisible({ timeout: 20_000 });
  await editor.click();
  await page.keyboard.type(' 追加内容');
  // Exit typeset back to reading
  await page.getByTestId('kb-btn-typeset').click();

  await page.getByTestId('kb-btn-export-image').click();
  const item = page.getByTestId('kb-export-xmind');
  await expect(item).toBeVisible();
  await expect(item).toBeDisabled();
  await expect(item).toHaveAttribute('title', /未保存/);
});

test('prose-only .md offers no mind map toggle (nothing to draw)', async ({ page }) => {
  await page.goto(`/knowledge?vault=${vault.id}&file=${encodeURIComponent('导图/纯段落.md')}`);
  await expect(page.locator('.kb-shell')).toBeVisible({ timeout: 20_000 });
  await expect(page.locator('.kb-header-filename-center')).toContainText('纯段落.md', { timeout: 20_000 });
  // Content rendered (readiness gate), yet the header shows no 导图 entry.
  await expect(page.locator('.kb-content-area')).toContainText('没有结构的文字', { timeout: 20_000 });
  await expect(page.getByTestId('kb-btn-mindmap-toggle')).toHaveCount(0);
  // Same gate for the export path: a one-node .xmind is not worth offering.
  await page.getByTestId('kb-btn-export-image').click();
  await expect(page.getByTestId('kb-export-download')).toBeVisible();
  await expect(page.getByTestId('kb-export-xmind')).toHaveCount(0);
});

test('an article with section headings offers no mind map entry (a TOC skeleton is not a map)', async ({ page }) => {
  await page.goto(`/knowledge?vault=${vault.id}&file=${encodeURIComponent('导图/文章.md')}`);
  await expect(page.locator('.kb-shell')).toBeVisible({ timeout: 20_000 });
  await expect(page.locator('.kb-header-filename-center')).toContainText('文章.md', { timeout: 20_000 });
  await expect(page.locator('.kb-content-area')).toContainText('写给读者看的正文', { timeout: 20_000 });
  await expect(page.getByTestId('kb-btn-mindmap-toggle')).toHaveCount(0);
});
