import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { openDatabase, closeDatabase, createVault } from '../../../src/core/db.js';
import { reconcileVault, reconcileAllVaultsAsync } from '../../../src/core/skills/vault-config.js';

/**
 * 库文件夹被移动/删除后，技能 fan-out 不得在旧路径重建任何东西。
 *
 * 2026-12 排查（E2E 抓现行）：reconcileVault 的 mkdirSync(`<vault>/.claude`,
 * { recursive: true }) 会把整个旧路径连同全套 .claude 复活——用户搬走的库被
 * 劈成两半（真身在新位置、幻影残骸在旧位置），daemon 一侧还报告 pathMissing:false。
 * 契约：reconcile 对失效库是 no-op；路径恢复后下一次 fan-out 自然补上技能副本。
 */

describe('reconcileVault × vault folder missing', () => {
  let dbDir: string;
  let vaultPath: string;
  let movedPath: string;
  let db: ReturnType<typeof openDatabase>;

  beforeEach(() => {
    dbDir = fs.mkdtempSync(path.join(os.tmpdir(), 'molio-recon-missing-db-'));
    vaultPath = fs.mkdtempSync(path.join(os.tmpdir(), 'molio-recon-missing-vault-'));
    movedPath = vaultPath + '-moved';
    db = openDatabase(dbDir);
    createVault(db, 'moved-vault', vaultPath);
    // 模拟用户搬走文件夹（.claude 之类一起走）
    fs.renameSync(vaultPath, movedPath);
  });

  afterEach(() => {
    closeDatabase();
    fs.rmSync(dbDir, { recursive: true, force: true });
    fs.rmSync(vaultPath, { recursive: true, force: true });
    fs.rmSync(movedPath, { recursive: true, force: true });
  });

  it('reconcileVault leaves the missing path alone', () => {
    const row = db.prepare('SELECT id, name, path FROM vaults').get() as { id: string; name: string; path: string };
    reconcileVault(db, { ...row, createdAt: 0 });
    assert.equal(fs.existsSync(vaultPath), false, 'old path must not be resurrected by skill fan-out');
  });

  it('reconcileAllVaultsAsync skips the missing vault too', async () => {
    await reconcileAllVaultsAsync(db);
    assert.equal(fs.existsSync(vaultPath), false, 'startup fan-out must not resurrect the old path');
  });
});
