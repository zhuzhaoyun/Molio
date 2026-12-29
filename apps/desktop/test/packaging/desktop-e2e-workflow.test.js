import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import desktop from '../../package.json' with { type: 'json' };

// Run 50518766690: npx looked for apps/electron-builder/cli.js on Windows.
test('desktop-e2e builds win-unpacked with the desktop package before running Playwright', () => {
  const workflow = readFileSync(new URL('../../../../.github/workflows/e2e.yml', import.meta.url), 'utf8')
    .replaceAll('\r', '');
  const job = workflow.split(/^  desktop-e2e:$/m)[1]?.split(/^  [\w-]+:$/m)[0];
  assert.ok(job, 'missing desktop-e2e job');
  const steps = job.split(/^      - /m);
  const build = steps.findIndex(step => /^ +run: pnpm exec electron-builder --win --dir$/m.test(step));
  assert.ok(build >= 0, 'use pnpm exec electron-builder --win --dir');
  assert.match(steps[build], /^ +working-directory: apps\/desktop$/m);
  assert.ok(steps.findIndex(step => /^ +run: pnpm --filter @molio\/desktop test:e2e$/m.test(step)) > build);
});

test('desktop E2E scripts run the local Playwright CLI without npx', () => {
  for (const name of ['test:e2e', 'test:e2e:headed']) {
    assert.match(desktop.scripts[name], /^playwright test --config e2e\/playwright\.config\.ts\b/);
  }
});
