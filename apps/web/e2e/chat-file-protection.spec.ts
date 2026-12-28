/**
 * @area chat
 * @priority P0
 */
import { test, expect } from '@playwright/test';
import { gotoHome, sendMessage } from './helpers/navigation';
import { mockChatRun, unmockAll } from './helpers/mock-sse';

test('a file proposal never applies on render, requires selection and supports recovery', async ({
  page,
}) => {
  await page.addInitScript(() => {
    (window as any).__electron__ = {
      fileReview: {
        preview: async () => ({
          id: 'p',
          root: 'D:/Test',
          groups: [
            {
              op: 'remove',
              path: 'merged',
              files: ['merged/1.md', 'merged/2.md'],
              bytes: 300,
              directory: true,
              directories: ['merged', 'merged/empty'],
            },
            { op: 'remove', path: 'manifest.json', files: ['manifest.json'], bytes: 100 },
          ],
        }),
        decide: async (id: string, indexes: number[]) => {
          (window as any).decision = [id, indexes];
          return { id: 'b', count: 2 };
        },
        restore: async () => ({ id: 'r', count: 2 }),
      },
    };
  });
  await mockChatRun(page, {
    script: [
      {
        type: 'text_delta',
        delta:
          '```molio-files\n[{"op":"remove","path":"merged"},{"op":"remove","path":"manifest.json"}]\n```',
      },
      { type: 'turn_end', stopReason: 'end_turn' },
    ],
  });
  await gotoHome(page);
  await sendMessage(page, '整理');
  const card = page.getByTestId('file-review');
  await expect(card).toContainText('AI 文件草稿');
  await expect(card).toContainText('完全权限下，AI 仍可直接修改或删除文件');
  await page.getByTestId('file-preview').click();
  await expect(card).toContainText('应用内可恢复 30 天');
  const apply = page.getByTestId('file-apply');
  await expect(apply).toBeDisabled();
  await expect(page.getByTestId('file-group').first()).not.toBeChecked();
  await page.getByTestId('file-review').locator('.file-review-group summary').first().click();
  await expect(page.getByTestId('file-review')).toContainText('merged/empty/');
  await expect(page.getByTestId('file-review')).toContainText('2 个文件夹');
  await page.getByTestId('file-group').first().check();
  await expect(apply).toBeDisabled();
  await page.getByTestId('file-ack').check();
  expect(await page.evaluate(() => (window as any).decision)).toBeUndefined();
  await apply.click();
  await page.getByTestId('file-restore').click();
  await expect(page.getByTestId('file-restored')).toBeVisible();
  expect(await page.evaluate(() => (window as any).decision)).toEqual(['p', [0]]);
});
test.afterEach(async ({ page }) => {
  await unmockAll(page);
});
