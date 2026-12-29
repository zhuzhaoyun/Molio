import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { configRoutes } from '../../src/routes/config.js';
import { getAiPermissionMode } from '../../src/core/config.js';
import { resolvePermission } from '../../src/core/runtimes/permission.js';

test('desktop permission notice reads only the launch mode and never changes it', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'molio-mode-'));
  const old = process.env.MOLIO_DATA_DIR;
  t.after(() => {
    if (old === undefined) delete process.env.MOLIO_DATA_DIR;
    else process.env.MOLIO_DATA_DIR = old;
    rmSync(dir, { recursive: true, force: true });
  });
  process.env.MOLIO_DATA_DIR = dir;
  const app = configRoutes();
  const config = join(dir, 'config.json');
  for (const value of [undefined, 'readonly', 'ask', 'full', 'invalid']) {
    const contents = JSON.stringify({ aiPermissionMode: value, agents: { codex: { env: { KEY: 'private' } } } });
    writeFileSync(config, contents);
    const res = await app.request('/ai-permission-mode');
    assert.equal(res.status, 200);
    const mode = getAiPermissionMode();
    assert.deepEqual(await res.json(), { mode });
    assert.equal(mode, value === 'readonly' || value === 'ask' ? value : 'full');
    assert.deepEqual(resolvePermission(mode, 'codex', true), { effective: mode === 'full' ? 'full' : 'readonly' });
    assert.equal(readFileSync(config, 'utf8'), contents);
  }
});
