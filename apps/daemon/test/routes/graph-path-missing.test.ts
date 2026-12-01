import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { existsSync, mkdtempSync, rmSync, writeFileSync, renameSync } from 'node:fs';
import { Hono } from 'hono';
import { graphRoutes } from '../../src/routes/graph.js';
import { openDatabase, closeDatabase, createVault } from '../../src/core/db.js';

/**
 * 图谱路由对失效库（文件夹被移动/删除）的闸：与树路由同一契约。
 * scanTree 吞 ENOENT 曾让 GET /graph/:vaultId 以 200 返回空图——用户在图谱页
 * 看到的是「该知识库中没有 Markdown 文件」这个假陈述（2026-12 whole-branch
 * review 的 Important #1）。契约：404 VAULT_PATH_MISSING + 不复活旧路径。
 */

describe('graph routes × vault folder missing', () => {
  let app: Hono;
  let tempDir: string;
  let vaultDir: string;
  let vaultId: string;

  before(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'molio-gpm-db-'));
    vaultDir = mkdtempSync(join(tmpdir(), 'molio-gpm-vault-'));
    writeFileSync(join(vaultDir, 'a.md'), '# a\n\n[[b]]\n');
    writeFileSync(join(vaultDir, 'b.md'), '# b\n');
    const db = openDatabase(tempDir);
    vaultId = createVault(db, 'gpm', vaultDir).id;
    const root = new Hono();
    root.route('/api/graph', graphRoutes(db));
    app = root;
    // 模拟用户搬走文件夹
    renameSync(vaultDir, vaultDir + '-moved');
  });

  after(() => {
    closeDatabase();
    rmSync(tempDir, { recursive: true, force: true });
    rmSync(vaultDir + '-moved', { recursive: true, force: true });
  });

  it('GET /graph/:vaultId returns 404 VAULT_PATH_MISSING and does not resurrect', async () => {
    const res = await app.request(`/api/graph/${vaultId}`);
    assert.equal(res.status, 404);
    const body = (await res.json()) as { error: { code: string; message: string } };
    assert.equal(body.error.code, 'VAULT_PATH_MISSING');
    assert.ok(body.error.message.includes(vaultDir));
    assert.equal(existsSync(vaultDir), false);
  });

  it('GET /graph/:vaultId/local gets the same gate', async () => {
    const res = await app.request(`/api/graph/${vaultId}/local?scope=file&path=a.md`);
    assert.equal(res.status, 404);
    const body = (await res.json()) as { error: { code: string } };
    assert.equal(body.error.code, 'VAULT_PATH_MISSING');
  });
});
