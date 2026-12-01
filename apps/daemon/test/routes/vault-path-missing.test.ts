import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync, renameSync } from 'node:fs';
import { Hono } from 'hono';
import { knowledgeRoutes } from '../../src/routes/knowledge.js';
import { openDatabase, closeDatabase, createVault } from '../../src/core/db.js';
import { VaultWatcher } from '../../src/core/vault-watcher.js';
import { seedBuiltinSkills } from '../../src/core/skills/builtin.js';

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
  let watcher: VaultWatcher;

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
    watcher = new VaultWatcher(db);
    root.route('/api/knowledge', knowledgeRoutes(db, watcher));
    app = root;
    // 走 API 注册外部根（登记表 + 建链接），test 5 依赖该行存在。
    const mount = await app.request(`/api/knowledge/vaults/${vaultId}/external-roots`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ label: '素材', target: extDir }),
    });
    assert.ok(mount.status < 300, `mount external root in before() failed: ${mount.status}`);
  });

  after(async () => {
    // 路由级 watch() 会留下活的 fs.watch 句柄；不显式关掉，node --test 的
    // 进程在用例全部通过后也挂住不退（事件循环被句柄拽住）。
    await watcher.stop();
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

interface TreeNodeRow {
  name: string;
  path: string;
  type: string;
}

describe('PATCH /vaults/:id — relocate a missing vault to its new folder', () => {
  let app: Hono;
  let tempDir: string;
  let vaultDir: string;
  let vaultBDir: string;
  let newDir: string;
  let vaultAId: string;
  let vaultBId: string;
  let db: ReturnType<typeof openDatabase>;
  let watcher: VaultWatcher;

  before(async () => {
    tempDir = mkdtempSync(join(tmpdir(), 'molio-vpm-reloc-db-'));
    vaultDir = mkdtempSync(join(tmpdir(), 'molio-vpm-reloc-a-'));
    writeFileSync(join(vaultDir, '笔记.md'), '# hello\n');
    vaultBDir = mkdtempSync(join(tmpdir(), 'molio-vpm-reloc-b-'));
    writeFileSync(join(vaultBDir, 'b.md'), 'b\n');

    db = openDatabase(tempDir);
    // daemon 启动时会把 bundled 技能种进 skills 表（再由 fan-out 铺到各库）——
    // 进程内测试没有启动序列，补 seed 让「重定位后重铺技能」可被断言。
    seedBuiltinSkills(db);
    vaultAId = createVault(db, 'reloc-a', vaultDir).id;
    vaultBId = createVault(db, 'reloc-b', vaultBDir).id;
    const root = new Hono();
    watcher = new VaultWatcher(db);
    root.route('/api/knowledge', knowledgeRoutes(db, watcher));
    app = root;
    // 模拟用户已把 A 文件夹搬走（此刻 A 处于失效态）
    renameSync(vaultDir, vaultDir + '-moved');
  });

  after(async () => {
    await watcher.stop();
    closeDatabase();
    rmSync(tempDir, { recursive: true, force: true });
    rmSync(vaultDir + '-moved', { recursive: true, force: true });
    rmSync(vaultBDir, { recursive: true, force: true });
    if (newDir) rmSync(newDir, { recursive: true, force: true });
  });

  const patch = (id: string, body: Record<string, unknown>): Promise<Response> =>
    Promise.resolve(app.request(`/api/knowledge/vaults/${id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    }));

  const errorCode = async (res: Response): Promise<string> =>
    ((await json(res))['error'] as { code: string }).code;

  it('relocates to an existing folder and the tree follows', async () => {
    newDir = join(tempDir, 'reloc-a-new-home');
    mkdirSync(newDir, { recursive: true });
    writeFileSync(join(newDir, 'moved.md'), 'moved\n');

    const res = await patch(vaultAId, { path: newDir });
    assert.equal(res.status, 200);
    const updated = await json(res);
    assert.equal(updated['path'], newDir);
    assert.equal(updated['pathMissing'], false);

    const list = (await json(await app.request('/api/knowledge/vaults'))) as unknown as {
      vaults: VaultRow[];
    };
    const row = list.vaults.find((v) => v.id === vaultAId)!;
    assert.equal(row.path, newDir);
    assert.equal(row.pathMissing, false);

    // 缓存不得串库：树必须反映新路径的真实内容
    const treeRes = await app.request(`/api/knowledge/vaults/${vaultAId}/tree`);
    assert.equal(treeRes.status, 200);
    const tree = (await json(treeRes))['tree'] as TreeNodeRow[];
    assert.ok(tree.some((n) => n.path === 'moved.md'), `tree should contain moved.md, got: ${JSON.stringify(tree)}`);

    // 技能副本跟上：新目录可能没有 .claude（比如同步工具跳过点目录做的副本），
    // 重定位必须当场重铺，而不是等下一次 daemon 重启（review Important #2）
    assert.ok(
      existsSync(join(newDir, '.claude', 'skills')),
      'relocate must re-provision skills into the new folder',
    );

    assert.equal(existsSync(vaultDir), false, 'old path must not be resurrected by relocation');
  });

  it('rejects invalid targets without touching the registration', async () => {
    // 注册路径快照：前面的用例已把 A 迁到 newDir，这里只断言「不被本组用例改动」
    const listBefore = (await json(await app.request('/api/knowledge/vaults'))) as unknown as {
      vaults: VaultRow[];
    };
    const registeredBefore = listBefore.vaults.find((v) => v.id === vaultAId)!.path;

    // 不存在的路径
    assert.equal(await errorCode(await patch(vaultAId, { path: join(tempDir, 'no-such-dir') })), 'VAULT_PATH_NOT_FOUND');
    // 存在但是普通文件
    const filePath = join(tempDir, 'plain.md');
    writeFileSync(filePath, 'x');
    assert.equal(await errorCode(await patch(vaultAId, { path: filePath })), 'VAULT_PATH_NOT_FOUND');
    // 与另一库重复
    assert.equal(await errorCode(await patch(vaultAId, { path: vaultBDir })), 'VAULT_PATH_EXISTS');
    // 嵌进另一库内部（两个方向都要拒，这里测 vaultA → vaultB 子目录）
    const nested = join(vaultBDir, 'sub');
    mkdirSync(nested, { recursive: true });
    assert.equal(await errorCode(await patch(vaultAId, { path: nested })), 'VAULT_PATH_NESTED');
    // 点目录
    const dotDir = join(vaultBDir, '.claude');
    mkdirSync(dotDir, { recursive: true });
    assert.equal(await errorCode(await patch(vaultAId, { path: dotDir })), 'VAULT_PATH_DOT_DIR');
    // 空 path
    assert.equal(await errorCode(await patch(vaultAId, {})), 'BAD_REQUEST');

    // 全部被拒后注册不得被改动
    const list = (await json(await app.request('/api/knowledge/vaults'))) as unknown as {
      vaults: VaultRow[];
    };
    assert.equal(list.vaults.find((v) => v.id === vaultAId)!.path, registeredBefore);
  });

  it('PATCH on unknown vault id → 404', async () => {
    const res = await patch('no-such-vault', { path: vaultBDir });
    assert.equal(res.status, 404);
  });
});
