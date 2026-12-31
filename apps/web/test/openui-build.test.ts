import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { build } from 'vite';

// Exercise Vite's actual tree shaking and copy plugin on the smallest entry
// that uses our chat renderer. No running daemon or model credentials needed.
test('the default build includes lazy OpenUI with licenses, an explicit opt-out omits the SDK', async t => {
  const before = process.env.VITE_MOLIO_OPENUI;
  const dir = mkdtempSync(join(tmpdir(), 'molio-openui-build-'));
  t.after(() => {
    if (before === undefined) delete process.env.VITE_MOLIO_OPENUI;
    else process.env.VITE_MOLIO_OPENUI = before;
    rmSync(dir, { recursive: true, force: true });
  });
  for (const scenario of ['default', 'off', 'env-off', 'on']) {
    const enabled = scenario === 'default' || scenario === 'on';
    if (scenario === 'env-off') writeFileSync(join(dir, '.env.production'), 'VITE_MOLIO_OPENUI=0\n');
    if (scenario === 'default' || scenario === 'env-off') delete process.env.VITE_MOLIO_OPENUI;
    else process.env.VITE_MOLIO_OPENUI = enabled ? '1' : '0';
    const outDir = join(dir, scenario);
    const entry = 'virtual:openui-smoke';
    await build({
      logLevel: 'silent', publicDir: false, envDir: dir,
      plugins: [{
        name: 'openui-smoke-entry',
        resolveId(id) { if (id === entry) return '\0' + entry; },
        load(id) {
          if (id === '\0' + entry) return 'import { OpenUIBlock } from "/src/components/openui/OpenUIBlock.tsx"; window.renderBlock = OpenUIBlock;';
        },
      }],
      build: { outDir, minify: false, rollupOptions: { input: entry } },
    });
    const assets = readdirSync(join(outDir, 'assets'));
    assert.equal(assets.some(file => /^OpenUICard-.*\.js$/.test(file)), enabled);
    if (enabled) assert.ok(assets.some(file => file.startsWith('KaTeX_')));
    if (!enabled) {
      assert.ok(!assets.some(file => file.startsWith('KaTeX_')));
      assert.ok(!readdirSync(outDir).includes('licenses'));
      continue;
    }
    // Avoid a separate chunk for each of the 1,600+ unused icon definitions.
    assert.ok(assets.filter(file => file.endsWith('.js')).length < 100);
    for (const [name, pkg] of [['OpenUI', '@openuidev/intelligent-ui-library'], ['Zod', 'zod']] as const) {
      assert.equal(readFileSync(join(outDir, 'licenses', name + '.txt'), 'utf8'),
        readFileSync(join('node_modules', pkg, 'LICENSE'), 'utf8'));
    }
  }
});
