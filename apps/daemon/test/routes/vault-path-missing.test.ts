import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { existsSync, mkdtempSync, rmSync, writeFileSync, renameSync } from 'node:fs';
import { Hono } from 'hono';
import { knowledgeRoutes } from '../../src/routes/knowledge.js';
import { openDatabase, closeDatabase, createVault } from '../../src/core/db.js';
import { VaultWatcher } from '../../src/core/vault-watcher.js';

/**
 * 知识库文件夹被移动/删除后的失效检测（VAULT_PATH_MISSING）。
 *
 * 产品契约（2026-12 排查结论）：库注册与磁盘实体脱钩时，Molio 此前静默呈现为
 * 「空库」（scanTree 吞 ENOENT），写操作还会在旧路径 mkdir 重建目录，把知识库
 * 劈成两半。本组测试钉住：
 *  - 列表/active-vault 暴露 pathMissing 失效标记（含「根指向普通文件」）
 *  - 树请求返回结构化 404，绝不复活旧路径目录
 *  - 一切写路由（文件/目录/挂载）被闸拦下，旧路径保持不存在
 *  - 解除挂载、删除库记录在失效态下仍然可用（用户需要清理残留注册）
 */

interface VaultRow {
  id: string;
  name: string;
  path: string;
  pathMissing?: boolean;
}

async function json(res: Response): Promise<Record<string, unknown>> {
  return res.json() as Promise<Record<string, unknown>>;
}

describe('Vault path missing — detection, tree 404, write gate', () => {
  let app: Hono;
  let tempDir: string;
  let vaultDir: string;
  let movedDir: string;
  let extDir: string;
  let vaultId: string;
  let db: ReturnType<typeof openDatabase>;

  before(async () => {
    tempDir = mkdtempSync(join(tmpdir(), 'molio-vpm-db-'));
    vaultDir = mkdtempSync(join(tmpdir(), 'molio-vpm-vault-'));
    writeFileSync(join(vaultDir, '笔记.md'), '# hello\n');
    // 外部素材根：在库还活着时注册（登记要求目标存在），供 test 5 在库失效后解除。
    extDir = mkdtempSync(join(tmpdir(), 'molio-vpm-ext-'));
    writeFileSync(join(extDir, 'mounted.md'), 'x\n');

    db = openDatabase(tempDir);
    const vault = createVault(db, 'kb-a', vaultDir);
    vaultId = vault.id;
    const root = new Hono();
    root.route('/api/knowledge', knowledgeRoutes(db, new VaultWatcher(db)));
    app = root;
    // 走 API 注册外部根（登记表 + 建链接），test 5 依赖该行存在。
    const mount = await app.request(`/api/knowledge/vaults/${vaultId}/external-roots`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ label: '素材', target: extDir }),
    });
    assert.ok(mount.status < 300, `mount external root in before() failed: ${mount.status}`);
  });

  after(() => {
    closeDatabase();
    rmSync(tempDir, { recursive: true, force: true });
    rmSync(extDir, { recursive: true, force: true });
    if (movedDir) rmSync(movedDir, { recursive: true, force: true });
  });

  it('GET /vaults marks pathMissing=true after the folder is renamed away', async () => {
    const before = (await json(await app.request('/api/knowledge/vaults'))) as unknown as {
      vaults: VaultRow[];
    };
    const rowBefore = before.vaults.find((v) => v.id === vaultId)!;
    assert.equal(rowBefore.pathMissing, false);

    movedDir = vaultDir + '-moved';
    renameSync(vaultDir, movedDir);

    const after = (await json(await app.request('/api/knowledge/vaults'))) as unknown as {
      vaults: VaultRow[];
    };
    assert.equal(after.vaults.find((v) => v.id === vaultId)!.pathMissing, true);

    // active-vault 同样暴露失效标记
    const sel = await app.request('/api/knowledge/active-vault', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: vaultId }),
    });
    assert.equal(sel.status, 200);
    const active = (await json(await app.request('/api/knowledge/active-vault'))) as unknown as {
      vault: VaultRow | null;
    };
    assert.equal(active.vault?.pathMissing, true);
  });

  it('a vault root pointing at a regular file counts as missing', async () => {
    const filePath = join(tempDir, 'not-a-dir.md');
    writeFileSync(filePath, 'plain file');
    createVault(db, 'kb-file-vault', filePath);
    const body = (await json(await app.request('/api/knowledge/vaults'))) as unknown as {
      vaults: VaultRow[];
    };
    assert.equal(body.vaults.find((v) => v.name === 'kb-file-vault')!.pathMissing, true);
  });

  it('GET tree returns 404 VAULT_PATH_MISSING and does not resurrect the old path', async () => {
    const res = await app.request(`/api/knowledge/vaults/${vaultId}/tree`);
    assert.equal(res.status, 404);
    const body = await json(res);
    const error = body['error'] as { code: string; message: string };
    assert.equal(error.code, 'VAULT_PATH_MISSING');
    assert.ok(error.message.includes(vaultDir), `message should mention the registered (old) path, got: ${error.message}`);
    assert.equal(existsSync(vaultDir), false, 'old path must not be recreated');
  });

  it('write routes are gated and never recreate the missing root', async () => {
    const fileRes = await app.request(`/api/knowledge/vaults/${vaultId}/files/${encodeURIComponent('新.md')}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ content: 'x' }),
    });
    assert.equal(fileRes.status, 409);
    assert.equal(((await json(fileRes))['error'] as { code: string }).code, 'VAULT_PATH_MISSING');
    assert.equal(existsSync(vaultDir), false);

    const dirRes = await app.request(`/api/knowledge/vaults/${vaultId}/dirs/${encodeURIComponent('新文件夹')}`, {
      method: 'POST',
    });
    assert.equal(dirRes.status, 409);
    assert.equal(((await json(dirRes))['error'] as { code: string }).code, 'VAULT_PATH_MISSING');
    assert.equal(existsSync(vaultDir), false);

    const mountTarget = mkdtempSync(join(tmpdir(), 'molio-vpm-ext2-'));
    try {
      const mountRes = await app.request(`/api/knowledge/vaults/${vaultId}/external-roots`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ target: mountTarget }),
      });
      assert.equal(mountRes.status, 409);
      assert.equal(((await json(mountRes))['error'] as { code: string }).code, 'VAULT_PATH_MISSING');
    } finally {
      rmSync(mountTarget, { recursive: true, force: true });
    }
    assert.equal(existsSync(vaultDir), false, 'old path must stay gone after gated writes');
  });

  it('unmounting an external root still works while the vault is missing', async () => {
    const list = (await json(await app.request(`/api/knowledge/vaults/${vaultId}/external-roots`))) as unknown as {
      roots: Array<{ id: string; label: string }>;
    };
    const root = list.roots.find((r) => r.label === '素材');
    assert.ok(root, 'registered external root row must survive the vault going missing');
    const res = await app.request(`/api/knowledge/vaults/${vaultId}/external-roots/${root.id}`, {
      method: 'DELETE',
    });
    assert.ok(res.status >= 200 && res.status < 300, `unmount should work while missing, got ${res.status}`);
  });

  it('delete vault record still works while missing', async () => {
    const res = await app.request(`/api/knowledge/vaults/${vaultId}`, { method: 'DELETE' });
    assert.equal(res.status, 204);
    const body = (await json(await app.request('/api/knowledge/vaults'))) as unknown as {
      vaults: VaultRow[];
    };
    assert.ok(!body.vaults.some((v) => v.id === vaultId));
  });
});
