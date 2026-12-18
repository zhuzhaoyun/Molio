import { test, expect } from '@playwright/test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { gotoHome, clickNav } from './helpers/navigation';
import { createTempVault, cleanupTempVault } from './helpers/cleanup';

/**
 * @area settings
 * @priority P1
 *
 * E2E tests for the Skills library (Settings → 技能 tab).
 *
 * Prerequisites: `pnpm dev` running (daemon :3100, web :5173).
 * The panel lists USER (library) skills only: bundled skills (docling / wiki-* /
 * wechat-article-extractor) are app-owned, hidden by the API, and always
 * effective — so these tests assert their ABSENCE and otherwise work with
 * self-created skills. Tests that create skills delete them again to avoid
 * polluting the library. (remotion used to be bundled but was retired — users
 * install the hub's am-will/remotion instead; a remotion row may legitimately
 * exist on machines where it was hub-installed, so no absence assertion for
 * it here. The same applies to the retired core writing trio ids.)
 *
 * Authoring is the three-field form (name / description / instructions); the
 * instructions box accepts a whole pasted SKILL.md and auto-extracts the
 * frontmatter into the name / description fields. The paste event is
 * dispatched synthetically (ClipboardEvent + DataTransfer) so the test does not
 * depend on the OS clipboard.
 *
 * The "存为技能" chat-button prefill flow needs a live Claude run, so it is NOT
 * covered here (P2 placeholder by design); the daemon prefill parser + fallback
 * are unit-tested in apps/daemon/test/core/skills/prefill.test.ts.
 */

async function gotoSkillsTab(page: import('@playwright/test').Page) {
  await gotoHome(page);
  await clickNav(page, 'settings');
  await page.locator('[data-testid="settings-tab-skills"]').click();
  await expect(page.locator('.sk-shell')).toBeVisible({ timeout: 5_000 });
  // Wait for the library to finish loading (either the list or the empty state —
  // bundled skills are hidden, so with no user skills there are NO rows) so the
  // initial load storm (StrictMode doubles every call + default-vault auto-select
  // writes) has settled before we interact — otherwise a later POST can be queued
  // behind it and look "stuck". The empty state reuses the shared `.rt-empty`
  // class (there is no `.sk-empty`), so wait on `.sk-list, .rt-empty`.
  await expect(page.locator('.sk-list, .rt-empty').first()).toBeVisible({ timeout: 10_000 });
}

/**
 * The built-in skills section is COLLAPSED by default (system facts, not a
 * management surface — opening it must be a deliberate act). Idempotently
 * expand it and wait for its rows before touching `bundled-skill-*` targets.
 */
async function expandBundled(page: import('@playwright/test').Page) {
  const toggle = page.getByTestId('skills-bundled-toggle');
  await expect(toggle).toBeVisible();
  if ((await toggle.getAttribute('aria-expanded')) !== 'true') {
    await toggle.click();
  }
  await expect(page.getByTestId('bundled-skill-row-wiki-query')).toBeVisible();
}

/** Dispatch a synthetic paste of `text` into the instructions textarea. */
async function pasteIntoInstructions(page: import('@playwright/test').Page, text: string) {
  await page.getByTestId('skill-instructions-input').evaluate((el, value) => {
    const dt = new DataTransfer();
    dt.setData('text/plain', value);
    el.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }));
  }, text);
}

test.describe('Skills library', () => {
  test('bundled skills stay out of the LIBRARY list; built-in section + runtime note shown', async ({ page }) => {
    await gotoSkillsTab(page);

    // Bundled skills are app-owned + always effective → they never appear as
    // toggleable LIBRARY rows (a docling `skill-row-` here would mean a
    // regression to the toggleable design that silently breaks KB panel /
    // channel features). They DO appear in the separate read-only built-in
    // section (`bundled-skill-row-*`) introduced with custom instructions.
    await expect(page.locator('.sk-badge--bundled')).toHaveCount(0);
    await expect(page.locator('[data-testid^="skill-row-"]', { hasText: 'docling' })).toHaveCount(0);
    await expect(page.locator('[data-testid^="skill-row-"]', { hasText: 'wiki-query' })).toHaveCount(0);
    // …and the built-in section exists — COLLAPSED by default (system facts,
    // not a management surface; the summary keeps the customized count
    // visible), expanding is a deliberate act.
    const bundled = page.getByTestId('skills-pane-bundled');
    await expect(bundled).toBeVisible();
    const toggle = page.getByTestId('skills-bundled-toggle');
    await expect(toggle).toBeVisible();
    await expect(toggle).toHaveAttribute('aria-expanded', 'false');
    await expect(bundled.getByTestId('skills-bundled-toggle')).toContainText('项');
    await expect(page.getByTestId('bundled-skill-row-wiki-query')).toHaveCount(0);
    await expandBundled(page);
    await expect(page.getByTestId('bundled-skill-row-wiki-query')).toBeVisible();
    // All-runtimes footnote. Scoped to the mine pane: both panes stay mounted
    // now (keep-alive for hub search state), so the hub pane's source note is
    // also in the DOM and an unscoped `.sk-note` matches two elements.
    await expect(page.getByTestId('skills-pane-mine').locator('.sk-note')).toBeVisible();
  });

  test('full lifecycle: create → toggle → edit → delete', async ({ page }) => {
    // 4 mutations, each response waits for the per-vault fan-out — needs a
    // wider window than the default 30s on a many-vault install.
    test.slow();
    await gotoSkillsTab(page);

    const unique = `E2E技能${Date.now()}`;

    // ── Create (three-field form → save) ──
    await page.locator('[data-testid="skill-new-btn"]').click();
    await expect(page.getByTestId('skill-form-overlay')).toBeVisible();
    await page.getByTestId('skill-name-input').fill(unique);
    await page.getByTestId('skill-description-input').fill('自动化测试用技能');
    await page.getByTestId('skill-instructions-input').fill('这是测试指令正文。');
    await page.getByTestId('skill-form-submit').click();

    // The row only appears once the create response is processed, so it is the
    // real success signal — wait on it (generous timeout tolerates the dev-server
    // request-queue stall), then the overlay closes right after.
    const row = page.locator('.sk-row', { hasText: unique });
    await expect(row).toBeVisible({ timeout: 15_000 });
    await expect(page.getByTestId('skill-form-overlay')).toHaveCount(0);
    // The native <input> is visually hidden behind a custom .sk-switch__track,
    // so click the visible track (the wrapping <label> forwards it to the input)
    // but assert on the input's checked state.
    const checkbox = row.locator('input[type="checkbox"]');
    await expect(checkbox).toBeChecked();

    // ── Toggle off ──
    await row.locator('.sk-switch__track').click();
    await expect(checkbox).not.toBeChecked({ timeout: 5_000 });

    // ── Edit (rename) ──
    const renamed = `${unique}-改`;
    await row.locator('[data-testid^="skill-edit-"]').click();
    await expect(page.getByTestId('skill-form-overlay')).toBeVisible();
    // Edit prefills the three fields (loads async) — wait for them.
    await expect(page.getByTestId('skill-name-input')).toHaveValue(unique, { timeout: 10_000 });
    await expect(page.getByTestId('skill-description-input')).toHaveValue('自动化测试用技能', { timeout: 10_000 });
    await expect(page.getByTestId('skill-instructions-input')).toHaveValue('这是测试指令正文。', { timeout: 10_000 });
    await page.getByTestId('skill-name-input').fill(renamed);
    await page.getByTestId('skill-form-submit').click();

    const renamedRow = page.locator('.sk-row', { hasText: renamed });
    await expect(renamedRow).toBeVisible({ timeout: 15_000 });
    await expect(page.getByTestId('skill-form-overlay')).toHaveCount(0);

    // ── Delete (two-step confirm) ──
    await renamedRow.locator('[data-testid^="skill-delete-"]').first().click();
    await renamedRow.locator('[data-testid^="skill-delete-confirm-"]').click();
    // The DELETE response waits for afterGlobalSkillMutation's per-vault fan-out
    // (~5s warm with 14 vaults, slower cold), so the row-disappearance assertion
    // needs the same generous window as the create assertions above.
    await expect(renamedRow).toHaveCount(0, { timeout: 15_000 });
  });

  test('duplicate prefills a copy from an existing skill', async ({ page }) => {
    // create + duplicate-save + 2 deletes, each waiting for the per-vault
    // fan-out — needs a wider window than the default 30s on many-vault installs.
    test.slow();
    await gotoSkillsTab(page);

    // Bundled skills are hidden, so duplicate from a self-created source.
    const srcName = `E2E源技能${Date.now()}`;
    const unique = `E2E副本${Date.now()}`;

    // ── Create the source skill (three-field form → save) ──
    await page.locator('[data-testid="skill-new-btn"]').click();
    await expect(page.getByTestId('skill-form-overlay')).toBeVisible();
    await page.getByTestId('skill-name-input').fill(srcName);
    await page.getByTestId('skill-description-input').fill('复制测试的源技能');
    await page.getByTestId('skill-instructions-input').fill('这是源技能的指令正文。');
    await page.getByTestId('skill-form-submit').click();

    // Row appearance is the real success signal (generous timeout for the
    // dev-server request-queue stall).
    const src = page.locator('.sk-row', { hasText: srcName });
    await expect(src).toBeVisible({ timeout: 15_000 });
    await expect(page.getByTestId('skill-form-overlay')).toHaveCount(0);

    // Duplicate opens the create editor prefilled with the source skill's fields.
    await src.locator('[data-testid^="skill-duplicate-"]').click();
    await expect(page.getByTestId('skill-form-overlay')).toBeVisible();
    // Prefill loads async and carries the "副本" suffix on the name.
    await expect(page.getByTestId('skill-name-input')).toHaveValue(/副本/, { timeout: 10_000 });
    await expect(page.getByTestId('skill-description-input')).not.toHaveValue('', { timeout: 10_000 });
    await expect(page.getByTestId('skill-instructions-input')).not.toHaveValue('', { timeout: 10_000 });

    // Rename to something unique and save.
    await page.getByTestId('skill-name-input').fill(unique);
    await page.getByTestId('skill-form-submit').click();

    const row = page.locator('.sk-row', { hasText: unique });
    await expect(row).toBeVisible({ timeout: 15_000 });

    // Cleanup: delete the copy, then the source.
    await row.locator('[data-testid^="skill-delete-"]').first().click();
    await row.locator('[data-testid^="skill-delete-confirm-"]').click();
    await expect(row).toHaveCount(0, { timeout: 15_000 });
    await src.locator('[data-testid^="skill-delete-"]').first().click();
    await src.locator('[data-testid^="skill-delete-confirm-"]').click();
    await expect(src).toHaveCount(0, { timeout: 15_000 });
  });

  test('create form validates the required fields before saving', async ({ page }) => {
    await gotoSkillsTab(page);

    await page.locator('[data-testid="skill-new-btn"]').click();
    await expect(page.getByTestId('skill-form-overlay')).toBeVisible();

    // All empty → name error.
    await page.getByTestId('skill-form-submit').click();
    await expect(page.getByTestId('skill-form-error')).toBeVisible();

    // Name only → description error (the model matches skills by description).
    await page.getByTestId('skill-name-input').fill('只有名字');
    await page.getByTestId('skill-form-submit').click();
    await expect(page.getByTestId('skill-form-error')).toBeVisible();

    // Name + description but no instructions → instructions error.
    await page.getByTestId('skill-description-input').fill('只有描述');
    await page.getByTestId('skill-form-submit').click();
    await expect(page.getByTestId('skill-form-error')).toBeVisible();

    // A stray click on empty space must NOT wipe the typed fields — only the
    // Back / Cancel buttons close the editor. Click the bottom-left padding
    // region of the fullscreen editor (clear of the top bar and all fields).
    const overlay = page.getByTestId('skill-form-overlay');
    const box = await overlay.boundingBox();
    await overlay.click({ position: { x: 5, y: (box?.height ?? 600) - 5 } });
    await expect(page.getByTestId('skill-form-overlay')).toBeVisible();
    await expect(page.getByTestId('skill-name-input')).toHaveValue('只有名字');

    await page.getByTestId('skill-form-cancel').click();
    await expect(page.getByTestId('skill-form-overlay')).toHaveCount(0);
  });

  test('pasting a platform copy whose frontmatter collapsed onto one line still extracts', async ({ page }) => {
    await gotoSkillsTab(page);

    await page.locator('[data-testid="skill-new-btn"]').click();
    await expect(page.getByTestId('skill-form-overlay')).toBeVisible();

    // Regression (user report): platform copies lose the newlines between
    // frontmatter lines — `name: …` and `description: | …` land on ONE line.
    // Extraction must split them again instead of swallowing everything after
    // `name:` into the name field and leaving description empty.
    const description = '数字生命卡兹克（Khazix）的公众号长文写作skill。当用户需要撰写公众号文章、写稿子时使用。';
    const collapsed = [
      `name: khazix-writer description: | ${description}`,
      '卡兹克公众号长文写作',
      '这是正文第一行。',
    ].join('\n');
    await pasteIntoInstructions(page, collapsed);

    await expect(page.getByTestId('skill-name-input')).toHaveValue('khazix-writer');
    await expect(page.getByTestId('skill-description-input')).toHaveValue(description);
    await expect(page.getByTestId('skill-instructions-input')).toHaveValue('卡兹克公众号长文写作\n这是正文第一行。');

    // Nothing was saved → just close via Cancel, no cleanup needed.
    await page.getByTestId('skill-form-cancel').click();
    await expect(page.getByTestId('skill-form-overlay')).toHaveCount(0);
  });

  test('pasting a full SKILL.md auto-fills name and description', async ({ page }) => {
    await gotoSkillsTab(page);

    const unique = `E2E粘贴提取${Date.now()}`;
    await page.locator('[data-testid="skill-new-btn"]').click();
    await expect(page.getByTestId('skill-form-overlay')).toBeVisible();

    // Paste a whole SKILL.md into the instructions box → the frontmatter is
    // extracted into the name / description fields and stripped from the body.
    const md = `---\nname: ${unique}\ndescription: 粘贴提取测试\n---\n\n这是粘贴来的指令正文。`;
    await pasteIntoInstructions(page, md);

    await expect(page.getByTestId('skill-name-input')).toHaveValue(unique);
    await expect(page.getByTestId('skill-description-input')).toHaveValue('粘贴提取测试');
    await expect(page.getByTestId('skill-instructions-input')).toHaveValue('这是粘贴来的指令正文。');

    // Everything extracted → a single click saves.
    await page.getByTestId('skill-form-submit').click();

    const row = page.locator('.sk-row', { hasText: unique });
    await expect(row).toBeVisible({ timeout: 15_000 });
    await expect(page.getByTestId('skill-form-overlay')).toHaveCount(0);

    // Cleanup.
    await row.locator('[data-testid^="skill-delete-"]').first().click();
    await row.locator('[data-testid^="skill-delete-confirm-"]').first().click();
    await expect(row).toHaveCount(0, { timeout: 15_000 });
  });

  test('save failure shows the error inside the editor, keeping it open', async ({ page }) => {
    await gotoSkillsTab(page);

    // Force the create request to fail. The editor must stay open and surface
    // the daemon's error message itself — before the fix the error rendered
    // only in the panel banner BEHIND the overlay, invisible to the user.
    await page.route('**/api/skills', (route) => {
      if (route.request().method() !== 'POST') return route.continue();
      return route.fulfill({
        status: 500,
        contentType: 'application/json',
        body: JSON.stringify({ error: { code: 'INTERNAL', message: 'E2E模拟保存失败' } }),
      });
    });

    try {
      await page.locator('[data-testid="skill-new-btn"]').click();
      await expect(page.getByTestId('skill-form-overlay')).toBeVisible();
      await page.getByTestId('skill-name-input').fill('E2E失败可见性');
      await page.getByTestId('skill-description-input').fill('错误显示测试');
      await page.getByTestId('skill-instructions-input').fill('这是正文。');
      await page.getByTestId('skill-form-submit').click(); // → save (fails)

      // The error text appears inside the editor and the editor stays open.
      await expect(page.getByTestId('skill-form-error')).toHaveText('E2E模拟保存失败', { timeout: 10_000 });
      await expect(page.getByTestId('skill-form-overlay')).toBeVisible();
    } finally {
      await page.unroute('**/api/skills');
    }

    // Nothing was created, so nothing to clean up — just close the editor.
    await page.getByTestId('skill-form-cancel').click();
    await expect(page.getByTestId('skill-form-overlay')).toHaveCount(0);
  });

  test('import a multi-file skill directory via typed path', async ({ page }) => {
    // Build a real multi-file skill dir on the daemon host (pnpm dev runs the
    // daemon locally, so a host temp path is readable server-side).
    const unique = `E2E目录导入${Date.now()}`;
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'molio-e2e-skill-'));
    fs.writeFileSync(
      path.join(dir, 'SKILL.md'),
      `---\nname: ${unique}\ndescription: 目录导入测试\n---\n\n见 references/guide.md\n`,
      'utf8',
    );
    fs.mkdirSync(path.join(dir, 'references'));
    fs.writeFileSync(path.join(dir, 'references', 'guide.md'), 'detailed guide\n', 'utf8');

    try {
      await gotoSkillsTab(page);

      // Single "新建技能" button opens ONE merged surface: dropzone (import)
      // and the manual three-field form are visible together, no source tabs.
      await page.locator('[data-testid="skill-new-btn"]').click();
      await expect(page.getByTestId('skill-form-overlay')).toBeVisible();
      await expect(page.getByTestId('skill-import-dropzone')).toBeVisible();
      await expect(page.getByTestId('skill-name-input')).toBeVisible();
      await expect(page.getByTestId('skill-source-import')).toHaveCount(0);
      // In a plain browser there is no Electron, so the native browse buttons
      // stay hidden — type the path.
      await expect(page.getByTestId('skill-import-browse-folder')).toHaveCount(0);
      // Preview fills THE form fields (no second card-form): parsed values
      // land in the one and only name/description/instructions set.
      await page.getByTestId('skill-import-folder').fill(dir);
      await page.getByTestId('skill-import-preview-btn').click();
      const check = page.getByTestId('skill-import-check');
      await expect(check).toBeVisible({ timeout: 10_000 });
      await expect(page.getByTestId('skill-name-input')).toHaveValue(unique);
      await expect(page.getByTestId('skill-instructions-input')).not.toHaveValue('');
      // The file listing lives at the BOTTOM (same slot as the editor's).
      await page.getByTestId('skill-import-files-toggle').click();
      await expect(page.locator('.sk-preview__files li', { hasText: 'references/guide.md' })).toBeVisible({ timeout: 10_000 });
      // × clears the check result; the filled fields stay editable.
      await page.getByTestId('skill-import-preview-clear').click();
      await expect(page.getByTestId('skill-import-check')).toHaveCount(0);
      await expect(page.getByTestId('skill-name-input')).toHaveValue(unique);
      // Editing the path invalidates a stale preview — the verdict must never
      // describe a folder different from what import would actually read. The
      // primary button falls back to 保存 (the manual path), never 导入.
      await page.getByTestId('skill-import-folder').fill(`${dir}-moved`);
      await expect(page.getByTestId('skill-import-check')).toHaveCount(0);
      await expect(page.getByTestId('skill-form-submit')).toHaveText('保存');
      await page.getByTestId('skill-import-folder').fill(dir);
      // Re-preview to continue the import.
      await page.getByTestId('skill-import-preview-btn').click();
      await expect(page.getByTestId('skill-import-check')).toBeVisible({ timeout: 10_000 });
      await page.getByTestId('skill-form-submit').click();

      // Row appears once the import is processed (generous timeout for dev queue).
      const row = page.locator('.sk-row', { hasText: unique });
      await expect(row).toBeVisible({ timeout: 15_000 });
      // Freshly imported row flashes for ~3s to guide the eye. Assert right
      // after visibility — the flash window is open exactly now.
      await expect(row).toHaveClass(/sk-row--highlight/, { timeout: 10_000 });
      await expect(page.getByTestId('skill-form-overlay')).toHaveCount(0);

      // Clicking the CARD BODY is the view/edit entry: one interaction opens
      // the editor with details + file listing together (view/edit closure).
      await row.locator('.sk-row__body').click();
      await expect(page.getByTestId('skill-form-overlay')).toBeVisible();
      await page.getByTestId('skill-editor-files-toggle').click();
      await expect(page.locator('.sk-preview__files li', { hasText: 'references/guide.md' })).toBeVisible({ timeout: 10_000 });
      await page.getByTestId('skill-form-cancel').click();
      await expect(page.getByTestId('skill-form-overlay')).toHaveCount(0);

      // Cleanup: delete the imported skill (mirrors the lifecycle test pattern).
      await row.locator('[data-testid^="skill-delete-"]').first().click();
      await row.locator('[data-testid^="skill-delete-confirm-"]').first().click();
      await expect(row).toHaveCount(0, { timeout: 15_000 });
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('dropping non-file content is a silent no-op; file drops in a browser prompt the desktop hint', async ({ page }) => {
    await gotoSkillsTab(page);
    await page.locator('[data-testid="skill-new-btn"]').click();
    await expect(page.getByTestId('skill-form-overlay')).toBeVisible();

    // Review Focus #1: dragging text / page elements (empty files list) is a
    // SILENT no-op — no error, no state change, never a crash.
    await page.getByTestId('skill-import-dropzone').evaluate((el) => {
      el.dispatchEvent(new DragEvent('drop', { dataTransfer: new DataTransfer(), bubbles: true, cancelable: true }));
    });
    await expect(page.getByTestId('skill-form-error')).toHaveCount(0);
    await expect(page.getByTestId('skill-drop-notice')).toHaveCount(0);
    await expect(page.getByTestId('skill-name-input')).toHaveValue('');

    // In a plain browser (no Electron) a real file drop cannot be resolved to
    // a path — the dropzone-adjacent notice says so instead of failing quietly.
    await page.getByTestId('skill-import-dropzone').evaluate((el) => {
      const dt = new DataTransfer();
      dt.items.add(new File(['x'], 'a.md', { type: 'text/markdown' }));
      el.dispatchEvent(new DragEvent('drop', { dataTransfer: dt, bubbles: true, cancelable: true }));
    });
    await expect(page.getByTestId('skill-drop-notice')).toBeVisible();
    // Closing the editor (nothing was imported) — no cleanup needed.
    await page.getByTestId('skill-form-cancel').click();
    await expect(page.getByTestId('skill-form-overlay')).toHaveCount(0);
  });

  test('import preview surfaces a structure error and blocks confirmation', async ({ page }) => {
    await gotoSkillsTab(page);
    await page.locator('[data-testid="skill-new-btn"]').click();
    await expect(page.getByTestId('skill-form-overlay')).toBeVisible();
    const emptyDir = fs.mkdtempSync(path.join(os.tmpdir(), 'molio-e2e-skill-empty-'));
    try {
      await page.getByTestId('skill-import-folder').fill(emptyDir);
      await page.getByTestId('skill-import-preview-btn').click();
      // A hand-typed draft must survive a FAILED preview: fill-on-success only.
      await page.getByTestId('skill-name-input').fill('手写草稿保护');
      await page.getByTestId('skill-import-folder').fill(emptyDir);
      await page.getByTestId('skill-import-preview-btn').click();
      await expect(page.getByTestId('skill-import-check')).toBeVisible({ timeout: 10_000 });
      await expect(page.getByTestId('skill-name-input')).toHaveValue('手写草稿保护');
      await expect(page.getByTestId('skill-form-submit')).toBeDisabled();
      await expect(page.getByTestId('skill-import-check')).toContainText('SKILL.md');
    } finally {
      fs.rmSync(emptyDir, { recursive: true, force: true });
      await page.getByTestId('skill-form-cancel').click();
    }
  });

  test('import preview reports a same-name conflict; both skills coexist after confirm', async ({ page }) => {
    const ts = Date.now();
    const existingName = `E2E冲突${ts}`;
    const droppedName = `e2E冲突${ts} `; // case variant + trailing space — same skill by trim+ci
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'molio-e2e-skill-conflict-'));
    fs.writeFileSync(
      path.join(dir, 'SKILL.md'),
      `---\nname: ${droppedName}\ndescription: 冲突测试\n---\n\nbody\n`,
      'utf8',
    );

    const DAEMON = `http://localhost:${process.env.MOLIO_E2E_DAEMON_PORT ?? '3100'}`;
    // Seed the existing skill directly via API (name collides only by trim+ci).
    const res = await page.request.post(`${DAEMON}/api/skills`, {
      data: { name: existingName, description: '冲突测试已存在', instructions: 'body' },
    });
    const existing = (await res.json())['skill'] as { id: string };

    try {
      await gotoSkillsTab(page);
      await page.locator('[data-testid="skill-new-btn"]').click();
      await expect(page.getByTestId('skill-form-overlay')).toBeVisible();
      await page.getByTestId('skill-import-folder').fill(dir);
      await page.getByTestId('skill-import-preview-btn').click();

      // The conflict chip appears in the check result (trim + ci hit).
      const check = page.getByTestId('skill-import-check');
      await expect(check).toBeVisible({ timeout: 10_000 });
      await expect(page.getByTestId('skill-import-conflict')).toBeVisible();

      // Confirm anyway — both skills are kept (the new one gets a sync suffix).
      await page.getByTestId('skill-form-submit').click();
      await expect(page.getByTestId('skill-form-overlay')).toHaveCount(0, { timeout: 15_000 });

      const both = page.locator('.sk-row', { hasText: String(ts) });
      await expect(both).toHaveCount(2, { timeout: 15_000 });
    } finally {
      // Cleanup: delete both skills (API — rows may carry sync suffixes).
      const list = await page.request.get(`${DAEMON}/api/skills`);
      const skills = ((await list.json())['skills'] as { id: string; name: string }[]) ?? [];
      for (const s of skills) {
        if (s.name.replaceAll(' ', '').toLowerCase().includes(`e2e冲突${ts}`.toLowerCase())) {
          await page.request.delete(`${DAEMON}/api/skills/${s.id}`);
        }
      }
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('import failure after preview keeps the editor open with the error', async ({ page }) => {
    await gotoSkillsTab(page);
    await page.locator('[data-testid="skill-new-btn"]').click();
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'molio-e2e-skill-vanish-'));
    fs.writeFileSync(path.join(dir, 'SKILL.md'), '---\nname: 消失技能\ndescription: d\n---\n\nbody\n', 'utf8');
    await page.route('**/api/skills/import', (route) => route.fulfill({
      status: 404,
      contentType: 'application/json',
      body: JSON.stringify({ error: { code: 'NOT_FOUND', message: 'E2E模拟源已消失' } }),
    }));
    try {
      await page.getByTestId('skill-import-folder').fill(dir);
      await page.getByTestId('skill-import-preview-btn').click();
      await expect(page.getByTestId('skill-import-check')).toBeVisible({ timeout: 10_000 });
      await page.getByTestId('skill-form-submit').click();
      await expect(page.getByTestId('skill-form-error')).toHaveText('E2E模拟源已消失', { timeout: 10_000 });
      await expect(page.getByTestId('skill-form-overlay')).toBeVisible();
    } finally {
      await page.unroute('**/api/skills/import');
      fs.rmSync(dir, { recursive: true, force: true });
      await page.getByTestId('skill-form-cancel').click();
    }
  });
});

test.describe('Skills custom instructions (overlay)', () => {
  // The overlay is the ONLY sanctioned edit channel for bundled skills and the
  // update-proof customization slot for library/hub skills. These cases pin
  // the full loop: edit → save → persist across reload → clear.

  test('bundled skill: edit, save, persist across reload, clear', async ({ page }) => {
    await gotoSkillsTab(page);
    await expandBundled(page);

    // No badge before any overlay exists (wiki-query ships clean).
    await expect(page.getByTestId('bundled-skill-badge-wiki-query')).toHaveCount(0);

    await page.getByTestId('bundled-skill-edit-wiki-query').click();
    const editor = page.getByTestId('custom-instructions-overlay');
    await expect(editor).toBeVisible();
    // Read-only base body of the real shipped skill is shown.
    await expect(page.getByTestId('custom-instructions-base')).not.toBeEmpty();

    const textarea = page.getByTestId('custom-instructions-textarea');
    await textarea.fill('E2E 自定义指令：输出一律简体中文');
    await page.getByTestId('custom-instructions-save').click();
    await expect(page.getByTestId('custom-instructions-saved')).toBeVisible({ timeout: 10_000 });
    await page.keyboard.press('Escape');

    // Badge appears on the row once an overlay exists — and the COLLAPSED
    // summary now counts it (state visible without expanding).
    await expect(page.getByTestId('bundled-skill-badge-wiki-query')).toBeVisible();
    await expect(page.getByTestId('skills-bundled-toggle')).toContainText('1 个已自定义');

    // Persist across a full reload (proves daemon-side storage, not UI state;
    // the expanded preference also survives via localStorage).
    await page.reload();
    await gotoSkillsTab(page);
    await expandBundled(page);
    await page.getByTestId('bundled-skill-edit-wiki-query').click();
    await expect(page.getByTestId('custom-instructions-textarea')).toHaveValue(
      'E2E 自定义指令：输出一律简体中文',
    );

    // Clear → empty value, badge gone.
    await page.getByTestId('custom-instructions-clear').click();
    await expect(page.getByTestId('custom-instructions-textarea')).toHaveValue('');
    await page.keyboard.press('Escape');
    await expect(page.getByTestId('bundled-skill-badge-wiki-query')).toHaveCount(0);
  });
});

test.describe('Skills quarantine banner (safety net)', () => {
  test('a hand-edited bundled mirror surfaces a drift banner; ack dismisses it', async ({ page }) => {
    // Trigger a REAL drift end-to-end: create a temp vault (creation fans out
    // bundled skills + establishes baselines), hand-edit its wiki-query mirror
    // behind Molio's back, then fire a reconcile via any skill mutation (PATCH
    // custom-instructions awaits afterGlobalSkillMutation). The guarded mirror
    // must quarantine the edited bytes and ledger a vault-drift event.
    const DAEMON = `http://localhost:${process.env.MOLIO_E2E_DAEMON_PORT ?? '3100'}`;
    const vault = await createTempVault('e2e-skill-quarantine');
    try {
      const mirrorMd = `${vault.path}/.claude/skills/wiki-query/SKILL.md`;
      fs.writeFileSync(mirrorMd, fs.readFileSync(mirrorMd, 'utf8') + '\n<!-- E2E 手改痕迹 -->', 'utf8');
      // docling overlay patch is just the reconcile trigger; wiki-query's overlay stays clean.
      const trigger = await page.request.patch(`${DAEMON}/api/skills/docling/custom-instructions`, {
        data: { customInstructions: 'E2E reconcile 触发器' },
      });
      expect(trigger.ok()).toBeTruthy();

      await gotoSkillsTab(page);
      const banner = page.getByTestId('skill-quarantine-banner');
      await expect(banner).toBeVisible({ timeout: 10_000 });
      await expect(banner).toContainText('wiki-query');

      // Ack the drift row → banner disappears (this run's only event).
      await page.getByTestId(/^skill-quarantine-ack-/).filter({ hasNotText: 'coldstart' }).first().click();
      await expect(banner).toHaveCount(0, { timeout: 10_000 });

      // Cleanup: clear the trigger overlay so later runs start clean.
      await page.request.patch(`${DAEMON}/api/skills/docling/custom-instructions`, {
        data: { customInstructions: '' },
      });
    } finally {
      await cleanupTempVault(vault);
    }
  });

  test('drift created while the panel is ALREADY open surfaces without remount', async ({ page }) => {
    // The real user flow: settings open, a mirror is hand-edited behind
    // Molio's back, then the user saves an overlay THROUGH THE UI — the PATCH
    // awaits the full-vault reconcile that records the drift event. The panel
    // must re-fetch quarantine events after its own mutations: the banner has
    // to appear WITHOUT a remount/reload (regression: it only loaded on mount,
    // so the event sat invisible until the next page navigation).
    const DAEMON = `http://localhost:${process.env.MOLIO_E2E_DAEMON_PORT ?? '3100'}`;
    const vault = await createTempVault('e2e-skill-quarantine-live');
    try {
      await gotoSkillsTab(page);
      await expect(page.getByTestId('skills-pane-bundled')).toBeVisible();
      await expect(page.getByTestId('skill-quarantine-banner')).toHaveCount(0);
      await expandBundled(page); // the docling edit entry lives inside the collapsed section

      const mirrorMd = `${vault.path}/.claude/skills/wiki-query/SKILL.md`;
      fs.writeFileSync(mirrorMd, fs.readFileSync(mirrorMd, 'utf8') + '\n<!-- E2E 手改痕迹·面板已开 -->', 'utf8');

      // Save an overlay on docling via the modal — its PATCH awaits the
      // reconcile that quarantines wiki-query's drifted mirror.
      await page.getByTestId('bundled-skill-edit-docling').click();
      await page.getByTestId('custom-instructions-textarea').fill('E2E live-banner 触发器');
      await page.getByTestId('custom-instructions-save').click();
      await expect(page.getByTestId('custom-instructions-saved')).toBeVisible(); // PATCH settled
      await page.keyboard.press('Escape'); // close the modal; the page is NOT reloaded

      const banner = page.getByTestId('skill-quarantine-banner');
      await expect(banner).toBeVisible({ timeout: 10_000 });
      await expect(banner).toContainText('wiki-query');

      await page.getByTestId(/^skill-quarantine-ack-/).filter({ hasNotText: 'coldstart' }).first().click();
      await expect(banner).toHaveCount(0, { timeout: 10_000 });

      // Cleanup: clear the trigger overlay so later runs start clean.
      await page.request.patch(`${DAEMON}/api/skills/docling/custom-instructions`, {
        data: { customInstructions: '' },
      });
    } finally {
      await cleanupTempVault(vault);
    }
  });
});

test.describe('Skills custom instructions on LIBRARY rows', () => {
  test('library editor waits for the saved instructions before allowing edits', async ({ page }) => {
    const daemon = `http://localhost:${process.env.MOLIO_E2E_DAEMON_PORT ?? '3100'}`;
    const created = await page.request.post(`${daemon}/api/skills`, {
      data: { name: `E2E慢加载${Date.now()}`, description: 'd', instructions: '正文' },
    });
    expect(created.ok()).toBeTruthy();
    const { skill } = await created.json();
    const url = `${daemon}/api/skills/${skill.id}`;
    const gate = Promise.withResolvers<void>();
    try {
      const seed = await page.request.patch(`${url}/custom-instructions`, {
        data: { customInstructions: '原有要求' },
      });
      expect(seed.ok()).toBeTruthy();
      await gotoSkillsTab(page);
      await page.route(`**/api/skills/${skill.id}`, async route => {
        await gate.promise;
        await route.continue();
      }, { times: 1 });
      const open = page.getByTestId(`skill-custom-${skill.id}`);
      const input = page.getByTestId('custom-instructions-textarea');
      const save = page.getByTestId('custom-instructions-save');
      const clear = page.getByTestId('custom-instructions-clear');
      await open.click();
      await expect(input).toBeVisible();
      await expect(input).toBeDisabled();
      await expect(save).toBeDisabled();
      await expect(clear).toBeDisabled();

      gate.resolve();
      await expect(input).toHaveValue('原有要求');
      await input.fill('新的要求');
      await save.click();
      await expect(page.getByTestId('custom-instructions-saved')).toBeVisible();
      await page.keyboard.press('Escape');
      await open.click();
      await expect(input).toHaveValue('新的要求');
      await expect(clear).toBeEnabled();
    } finally {
      gate.resolve();
      await page.request.delete(url);
    }
  });

  test('library (incl. hub-installed) skills expose the overlay entry; badge reflects state', async ({ page }) => {
    await gotoSkillsTab(page);

    // A library skill stands in for hub-installed ones (same row component,
    // same kind) — created via the daemon API to keep the case focused.
    const DAEMON = `http://localhost:${process.env.MOLIO_E2E_DAEMON_PORT ?? '3100'}`;
    const create = await page.request.post(`${DAEMON}/api/skills`, {
      data: { name: `E2E库技能${Date.now()}`, description: 'd', instructions: '正文' },
    });
    expect(create.ok()).toBeTruthy();
    const { skill } = (await create.json()) as { skill: { id: string } };

    // The panel's list was loaded BEFORE this out-of-band create — reload so
    // the new row (and its custom-instructions entry) exists in the DOM.
    await page.reload();
    await gotoSkillsTab(page);

    try {
      await page.getByTestId(`skill-custom-${skill.id}`).click();
      await expect(page.getByTestId('custom-instructions-overlay')).toBeVisible();
      await page.getByTestId('custom-instructions-textarea').fill('库技能的自定义要求');
      await page.getByTestId('custom-instructions-save').click();
      await expect(page.getByTestId('custom-instructions-saved')).toBeVisible({ timeout: 10_000 });
      await page.keyboard.press('Escape');
      // Overlay badge appears on the library row (mirrors bundled rows).
      // 10s 而非默认 5s：徽章要等保存后的列表重拉落地（onSaved 的三个并发重拉之一），
      // 共享 runner 被挤占时这一拉可以超过 5s——本地延迟 6s 复现：徽章只是迟到（~7.6s），不缺席。
      try {
        // 30s 窗口只在失败路径消耗（绿跑时徽章一出现断言即通过）：CI 的 E2E 是
        // ~100 条 spec 并行共享同一 daemon，徽章依赖的列表重拉实测可拖到 10s+。
        // 三轮数据：5s ❌ / 10s ❌ / 10s ✓。CIDIAG 块在未来再红时自动采集三方状态。
        await expect(page.getByTestId(`skill-custom-badge-${skill.id}`)).toBeVisible({ timeout: 30_000 });
      } catch {
        // 临时诊断（CI 两连红，本地无法复现）：失败时把三方状态打全——
        // daemon 权威数据 / 列表接口实际返回 / 页面真实 DOM。拿到证据后本块还原。
        const detail = await page.request.get(`${DAEMON}/api/skills/${skill.id}`);
        const detailBody = await detail.json().catch(() => null);
        console.log('CIDIAG detail:', JSON.stringify(detailBody).slice(0, 600));
        const list = await page.request.get(`${DAEMON}/api/skills`);
        const listBody = await list.json().catch(() => null);
        const listRow = (listBody as { skills?: Array<{ id: string; customInstructions?: string }> })
          ?.skills?.find((s) => s.id === skill.id);
        console.log('CIDIAG listRow:', JSON.stringify(listRow).slice(0, 600));
        console.log('CIDIAG badges on page:', await page.locator('[data-testid^="skill-custom-badge-"]').count());
        console.log('CIDIAG rows on page:', await page.locator('[data-testid^="skill-row-"]').count());
        throw new Error('badge missing (CIDIAG diagnostics logged above)');
      }

      // Reopen → persisted.
      await page.getByTestId(`skill-custom-${skill.id}`).click();
      await expect(page.getByTestId('custom-instructions-textarea')).toHaveValue('库技能的自定义要求');
      await page.keyboard.press('Escape');
    } finally {
      await page.request.delete(`${DAEMON}/api/skills/${skill.id}`);
    }
  });
});
