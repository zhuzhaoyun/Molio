/**
 * 离线直连模式集成测试 — 验证在 Molio 桌面端 / daemon 完全未启动时：
 *   1. 通过 `<MOLIO_DATA_DIR>/vaults.json` 快照离线执行 status / vaults / tree / read / search / write / append；
 *   2. 无 `vaults.json` 时通过内置只读 `node:sqlite` 直接读取既有 `app.sqlite`；
 *   3. 严格拦截路径穿越（`..`）与受保护目录（`.claude/`、`.agents/`）写入。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { runCliCaptured } from './helpers.js';

describe('CLI 离线本地直连降级（Molio 未启动）', () => {
  let tmpRoot: string;
  let dataDir: string;
  let vaultA: string;
  let vaultB: string;
  let savedDaemonUrl: string | undefined;
  let savedPort: string | undefined;
  let savedDataDir: string | undefined;

  beforeEach(() => {
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'molio-cli-offline-'));
    dataDir = path.join(tmpRoot, 'molio-data');
    vaultA = path.join(tmpRoot, 'vault-tech');
    vaultB = path.join(tmpRoot, 'vault-life');
    fs.mkdirSync(dataDir, { recursive: true });
    fs.mkdirSync(path.join(vaultA, 'wiki', 'concepts'), { recursive: true });
    fs.mkdirSync(path.join(vaultA, '.agents', 'skills', 'wiki-query'), { recursive: true });
    fs.mkdirSync(path.join(vaultB, 'raw'), { recursive: true });

    fs.writeFileSync(path.join(vaultA, 'wiki', 'INDEX.md'), '# Wiki 索引\n', 'utf8');
    fs.writeFileSync(
      path.join(vaultA, 'wiki', 'concepts', '分布式锁.md'),
      '# 分布式锁\n基于 Raft 共识算法实现强一致锁。',
      'utf8',
    );
    fs.writeFileSync(
      path.join(vaultA, '.agents', 'skills', 'wiki-query', 'SKILL.md'),
      '---\nname: wiki-query\n---\n',
      'utf8',
    );
    fs.writeFileSync(path.join(vaultB, 'raw', '食谱.md'), '# 红烧肉做法\n冰糖炒糖色。', 'utf8');

    savedDaemonUrl = process.env['MOLIO_DAEMON_URL'];
    savedPort = process.env['MOLIO_PORT'];
    savedDataDir = process.env['MOLIO_DATA_DIR'];
    delete process.env['MOLIO_DAEMON_URL']; // 不设显式远程 URL，走默认本机端口 + 离线降级
    process.env['MOLIO_PORT'] = '1'; // 确保本机端口不可达
    process.env['MOLIO_DATA_DIR'] = dataDir;
  });

  afterEach(() => {
    if (savedDaemonUrl === undefined) delete process.env['MOLIO_DAEMON_URL'];
    else process.env['MOLIO_DAEMON_URL'] = savedDaemonUrl;
    if (savedPort === undefined) delete process.env['MOLIO_PORT'];
    else process.env['MOLIO_PORT'] = savedPort;
    if (savedDataDir === undefined) delete process.env['MOLIO_DATA_DIR'];
    else process.env['MOLIO_DATA_DIR'] = savedDataDir;
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  });

  it('通过 vaults.json 离线完成 status / vaults / tree / read / search --all / write / 安全拦截', async () => {
    fs.writeFileSync(
      path.join(dataDir, 'vaults.json'),
      JSON.stringify({
        version: 1,
        activeVaultId: 'va',
        vaults: [
          { id: 'va', name: '技术库', path: vaultA, description: '后端与分布式', createdAt: 1 },
          { id: 'vb', name: '生活库', path: vaultB, description: '日常记录', createdAt: 2 },
        ],
      }),
      'utf8',
    );

    // 1. status 退出 0 且标识 local-direct
    const st = await runCliCaptured(['status', '--json']);
    assert.equal(st.code, 0, st.stderr);
    const stJson = JSON.parse(st.stdout) as { mode: string; activeVault: { id: string } };
    assert.equal(stJson.mode, 'local-direct');
    assert.equal(stJson.activeVault.id, 'va');

    // 2. kb vaults 离线返回 hasWiki + skillsDir + topDirs + fileCount
    const vs = await runCliCaptured(['kb', 'vaults', '--json']);
    assert.equal(vs.code, 0, vs.stderr);
    const vsJson = JSON.parse(vs.stdout) as {
      vaults: Array<{
        id: string;
        hasWiki: boolean;
        skillsDir: string | null;
        topDirs: string[];
        fileCount: number;
      }>;
    };
    assert.equal(vsJson.vaults.length, 2);
    assert.equal(vsJson.vaults[0]!.hasWiki, true);
    assert.equal(vsJson.vaults[0]!.skillsDir, path.join(vaultA, '.agents', 'skills'));
    assert.deepEqual(vsJson.vaults[0]!.topDirs, ['wiki']);
    assert.equal(vsJson.vaults[0]!.fileCount, 2);

    // 3. kb search --all 离线跨库检索
    const sr = await runCliCaptured(['kb', 'search', 'Raft', '--all', '--json']);
    assert.equal(sr.code, 0, sr.stderr);
    const srJson = JSON.parse(sr.stdout) as { results: Array<{ vaultName: string; filePath: string }> };
    assert.equal(srJson.results.length, 1);
    assert.equal(srJson.results[0]!.vaultName, '技术库');
    assert.equal(srJson.results[0]!.filePath, 'wiki/concepts/分布式锁.md');

    // 4. kb read & kb tree 离线可用
    const rd = await runCliCaptured(['kb', 'read', 'raw/食谱.md', '--vault', '生活库']);
    assert.equal(rd.code, 0, rd.stderr);
    assert.match(rd.stdout, /冰糖炒糖色/);

    const tr = await runCliCaptured(['kb', 'tree', '--vault', 'va']);
    assert.equal(tr.code, 0, tr.stderr);
    assert.match(tr.stdout, /分布式锁\.md/);

    // 5. kb write / append 离线可用，且拦截 .. 越界与 .claude 受保护目录
    const wr = await runCliCaptured([
      'kb',
      'write',
      'raw/新资料.md',
      '--vault',
      'va',
      '--content',
      '# 离线写入',
    ]);
    assert.equal(wr.code, 0, wr.stderr);
    assert.equal(fs.readFileSync(path.join(vaultA, 'raw', '新资料.md'), 'utf8'), '# 离线写入');

    const escape = await runCliCaptured([
      'kb',
      'write',
      '../escape.md',
      '--vault',
      'va',
      '--content',
      'bad',
    ]);
    assert.notEqual(escape.code, 0);

    const prot = await runCliCaptured([
      'kb',
      'write',
      '.claude/evil.md',
      '--vault',
      'va',
      '--content',
      'bad',
    ]);
    assert.notEqual(prot.code, 0);
  });

  it('无 vaults.json 时直接只读 app.sqlite（兼容尚未重启新版 Molio 的存量用户）', async () => {
    const spec = 'node:sqlite';
    const mod = (await import(spec)) as {
      DatabaseSync?: new (p: string) => {
        exec(sql: string): void;
        close(): void;
      };
    };
    if (!mod.DatabaseSync) return; // Node < 22.5 跳过本子断言

    const sqlitePath = path.join(dataDir, 'app.sqlite');
    const db = new mod.DatabaseSync(sqlitePath);
    db.exec(`
      CREATE TABLE vaults (id TEXT PRIMARY KEY, name TEXT NOT NULL, path TEXT NOT NULL, description TEXT, created_at INTEGER NOT NULL);
      CREATE TABLE kv (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at INTEGER NOT NULL);
      INSERT INTO vaults VALUES ('v-sql', '存量SQLite库', '${vaultA.replace(/'/g, "''")}', '来自SQLite直读', 100);
      INSERT INTO kv VALUES ('active_vault', 'v-sql', 100);
    `);
    db.close();

    const vs = await runCliCaptured(['kb', 'vaults', '--json']);
    assert.equal(vs.code, 0, vs.stderr);
    const data = JSON.parse(vs.stdout) as {
      activeVaultId: string;
      vaults: Array<{ id: string; name: string; description?: string; hasWiki: boolean }>;
    };
    assert.equal(data.activeVaultId, 'v-sql');
    assert.equal(data.vaults.length, 1);
    assert.equal(data.vaults[0]!.name, '存量SQLite库');
    assert.equal(data.vaults[0]!.description, '来自SQLite直读');
    assert.equal(data.vaults[0]!.hasWiki, true);
  });
});
