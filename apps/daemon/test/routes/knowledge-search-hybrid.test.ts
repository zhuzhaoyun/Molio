/**
 * 检索三期切片②：搜索路由的 vecFactory 依赖注入。
 * routes 保持纯 DI（组合根在 server.ts，MOLIO_VEC_DISABLED 闸门也在那里）——
 * 这里用 fake factory 钉三个形状：注入 ⇒ 响应带 source；factory 返回 undefined
 * ⇒ legacy 形状；不传第 5 参 ⇒ legacy 形状（现有调用零破坏）。
 */
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Hono } from 'hono';
import { openDatabase, createVault, closeDatabase } from '../../src/core/db.js';
import { VaultWatcher } from '../../src/core/vault-watcher.js';
import { knowledgeRoutes } from '../../src/routes/knowledge.js';
import type { VecSide } from '../../src/core/vault-search.js';

describe('Knowledge routes — search × vecFactory', () => {
  let vaultDir: string;
  let tempDir: string;
  let vaultId: string;

  function makeApp(vecFactory?: (vaultId: string, vaultPath: string) => VecSide | undefined): Hono {
    const db = openDatabase(mkdtempSync(join(tmpdir(), 'molio-search-hy-')));
    const root = new Hono();
    root.route(
      '/api/knowledge',
      knowledgeRoutes(db, new VaultWatcher(db), undefined, undefined, undefined, vecFactory),
    );
    const vault = createVault(db, 'hy', vaultDir, '');
    vaultId = vault.id;
    return root;
  }

  function write(rel: string, content: string): void {
    writeFileSync(join(vaultDir, rel), content, 'utf-8');
  }

  before(() => {
    vaultDir = join(mkdtempSync(join(tmpdir(), 'molio-search-hy-v-')), 'vault');
    mkdirSync(vaultDir, { recursive: true });
  });

  after(() => {
    closeDatabase();
  });

  it('注入 fake vecFactory → 响应带 source 且 vec-only 条目进结果', async () => {
    write('d0.md', '防卫限度甲篇');
    write('d1.md', '防卫限度乙篇');
    write('sem1.md', '语义邻居页头部，无查询短语');
    const side: VecSide = {
      async search() {
        return { available: true, results: [{ filePath: 'sem1.md', score: 0 }] };
      },
    };
    const app = makeApp(() => side);
    const res = await app.request(`/api/knowledge/vaults/${vaultId}/search?q=${encodeURIComponent('防卫限度')}`);
    assert.equal(res.status, 200);
    const body = await res.json() as { results: Array<{ filePath: string; source?: string; snippet: string }>; truncated: boolean };
    assert.ok(body.results.some((r) => r.filePath === 'sem1.md' && r.source === 'vec'));
    assert.ok(body.results.every((r) => ['fts', 'vec', 'hybrid'].includes(r.source!)));
    const sem = body.results.find((r) => r.filePath === 'sem1.md')!;
    assert.ok(sem.snippet.startsWith('语义邻居页头部'));
  });

  it('factory 返回 undefined → legacy 形状（无 source）', async () => {
    const app = makeApp(() => undefined);
    const res = await app.request(`/api/knowledge/vaults/${vaultId}/search?q=${encodeURIComponent('防卫限度')}`);
    assert.equal(res.status, 200);
    const body = await res.json() as { results: Array<Record<string, unknown>> };
    assert.ok(body.results.length > 0);
    assert.ok(body.results.every((r) => !('source' in r)));
  });

  it('不传第 5 参（现有调用形状）→ legacy 形状（向后兼容钉）', async () => {
    const db = openDatabase(mkdtempSync(join(tmpdir(), 'molio-search-hy-legacy-')));
    const root = new Hono();
    root.route('/api/knowledge', knowledgeRoutes(db, new VaultWatcher(db)));
    const legacyVaultDir = join(mkdtempSync(join(tmpdir(), 'molio-search-hy-lv-')), 'vault');
    mkdirSync(legacyVaultDir, { recursive: true });
    writeFileSync(join(legacyVaultDir, 'a.md'), '防卫限度正文', 'utf-8');
    const vault = createVault(db, 'legacy', legacyVaultDir, '');
    const res = await root.request(`/api/knowledge/vaults/${vault.id}/search?q=${encodeURIComponent('防卫限度')}`);
    assert.equal(res.status, 200);
    const body = await res.json() as { results: Array<Record<string, unknown>> };
    assert.ok(body.results.length === 1);
    assert.ok(!('source' in body.results[0]!));
  });
});
