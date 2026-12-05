/**
 * 多库路由、库画像、跨库搜索与写入命令（write / append / import）集成测试。
 */
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { resolveVault, resolveWriteVault } from '../src/vault-resolver.js';
import { expectCliError, runCliCaptured, startHarness, type Harness } from './helpers.js';

function parseStdoutJson(stdout: string): Record<string, unknown> {
  return JSON.parse(stdout.trim()) as Record<string, unknown>;
}

describe('多库写入路由与 CLI 写能力', () => {
  let h: Harness;
  let tmpRoot: string;

  before(async () => {
    h = await startHarness();
    h.daemon.vaults[0]!.description = '研发架构与排障记录';
    h.daemon.vaults[1]!.description = '读书摘录与随笔';
    tmpRoot = mkdtempSync(join(tmpdir(), 'molio-cli-test-'));
  });

  after(async () => {
    delete process.env['MOLIO_VAULT'];
    rmSync(tmpRoot, { recursive: true, force: true });
    await h.teardown();
  });

  it('resolveWriteVault：多库未指定时拒绝回退 active-vault，并列出候选库画像', async () => {
    const msg = await expectCliError(() => resolveWriteVault(h.client, undefined, { cwd: tmpRoot }), 2);
    assert.match(msg, /必须显式指定目标库/);
    assert.match(msg, /研发架构与排障记录/);
    assert.match(msg, /Inbox, 架构, 排障/);
    assert.match(msg, /读书摘录与随笔/);
  });

  it('resolveWriteVault：单库时自动选中；支持 MOLIO_VAULT / .molio.json / cwd 命中', async () => {
    // 1. MOLIO_VAULT 环境变量
    process.env['MOLIO_VAULT'] = 'Notes';
    try {
      const byEnv = await resolveWriteVault(h.client, undefined, { cwd: tmpRoot });
      assert.equal(byEnv.id, 'v2');
      // 显式 --vault 优先级高于 MOLIO_VAULT
      const explicit = await resolveWriteVault(h.client, '工作库', { cwd: tmpRoot });
      assert.equal(explicit.id, 'v1');
    } finally {
      delete process.env['MOLIO_VAULT'];
    }

    // 2. 项目 .molio.json 向上查找
    const projDir = join(tmpRoot, 'repo');
    const nestedDir = join(projDir, 'src', 'deep');
    mkdirSync(nestedDir, { recursive: true });
    writeFileSync(join(projDir, '.molio.json'), JSON.stringify({ defaultVault: 'Notes' }), 'utf-8');
    const byConfig = await resolveWriteVault(h.client, undefined, { cwd: nestedDir });
    assert.equal(byConfig.id, 'v2');
    const readByConfig = await resolveVault(h.client, undefined, { cwd: nestedDir });
    assert.equal(readByConfig.id, 'v2');

    // 3. cwd 位于某个 vault 路径内
    const vaultDir = join(tmpRoot, 'vault-local');
    const subVaultDir = join(vaultDir, 'Inbox');
    mkdirSync(subVaultDir, { recursive: true });
    const prevPath = h.daemon.vaults[0]!.path;
    h.daemon.vaults[0]!.path = vaultDir;
    try {
      const byCwd = await resolveWriteVault(h.client, undefined, { cwd: subVaultDir });
      assert.equal(byCwd.id, 'v1');
    } finally {
      h.daemon.vaults[0]!.path = prevPath;
    }

    // 4. 全机仅 1 个库时自动选中
    const saved = [...h.daemon.vaults];
    h.daemon.vaults = [saved[0]!];
    try {
      const sole = await resolveWriteVault(h.client, undefined, { cwd: tmpRoot });
      assert.equal(sole.id, 'v1');
    } finally {
      h.daemon.vaults = saved;
    }
  });

  it('kb vaults --json：输出包含 description、topDirs、hasWiki、skillsDir 与 activeVaultId', async () => {
    const localVault = join(tmpRoot, 'wiki-vault');
    mkdirSync(join(localVault, 'wiki'), { recursive: true });
    mkdirSync(join(localVault, '.claude', 'skills', 'wiki-query'), { recursive: true });
    writeFileSync(join(localVault, 'wiki', 'INDEX.md'), '# Wiki Index\n', 'utf-8');
    writeFileSync(
      join(localVault, '.claude', 'skills', 'wiki-query', 'SKILL.md'),
      '---\nname: wiki-query\n---\n',
      'utf-8',
    );
    const prevPath = h.daemon.vaults[0]!.path;
    h.daemon.vaults[0]!.path = localVault;
    try {
      const r = await runCliCaptured(['kb', 'vaults', '--json']);
      assert.equal(r.code, 0);
      const data = parseStdoutJson(r.stdout);
      assert.equal(data['activeVaultId'], 'v1');
      const vaults = data['vaults'] as Array<{
        id: string;
        description?: string;
        topDirs: string[];
        hasWiki: boolean;
        skillsDir: string | null;
      }>;
      assert.equal(vaults.length, 2);
      assert.equal(vaults[0]!.description, '研发架构与排障记录');
      assert.deepEqual(vaults[0]!.topDirs, ['Inbox', '架构', '排障']);
      assert.equal(vaults[0]!.hasWiki, true);
      assert.equal(vaults[0]!.skillsDir, join(localVault, '.claude', 'skills'));
      assert.equal(vaults[1]!.hasWiki, false);
      assert.equal(vaults[1]!.skillsDir, null);
    } finally {
      h.daemon.vaults[0]!.path = prevPath;
    }
  });

  it('kb search --all：跨全部库联合检索并标注所属库；与 --vault 互斥', async () => {
    h.daemon.searchByVault.set('v1', {
      results: [{ filePath: '架构/k8s.md', fileName: 'k8s.md', snippet: '…K8s OOM…' }],
      truncated: false,
    });
    h.daemon.searchByVault.set('v2', {
      results: [{ filePath: '读书/云原生.md', fileName: '云原生.md', snippet: '…K8s 设计…' }],
      truncated: false,
    });

    try {
      const text = await runCliCaptured(['kb', 'search', 'K8s', '--all']);
      assert.equal(text.code, 0);
      assert.match(text.stdout, /\[工作库\] 架构\/k8s\.md: …K8s OOM…/);
      assert.match(text.stdout, /\[Notes\] 读书\/云原生\.md: …K8s 设计…/);

      const json = await runCliCaptured(['kb', 'search', 'K8s', '--all', '--json']);
      assert.equal(json.code, 0);
      const data = parseStdoutJson(json.stdout);
      assert.equal(data['scope'], 'all');
      const results = data['results'] as Array<{ vaultId: string; vaultName: string; filePath: string }>;
      assert.equal(results.length, 2);
      assert.equal(results[0]!.vaultId, 'v1');
      assert.equal(results[1]!.vaultId, 'v2');

      const conflict = await runCliCaptured(['kb', 'search', 'K8s', '--all', '--vault', 'v1']);
      assert.equal(conflict.code, 5);
      assert.match(conflict.stderr, /不能同时使用/);
    } finally {
      h.daemon.searchByVault.clear();
    }
  });

  it('kb write：新建 / 防误覆盖(8) / --overwrite / --file / 未指定库(2)', async () => {
    // 多库未指定 --vault → 退出码 2
    const noVault = await runCliCaptured(['kb', 'write', 'Inbox/test.md', '--content', 'hello']);
    assert.equal(noVault.code, 2);
    assert.match(noVault.stderr, /必须显式指定目标库/);

    // 新建成功
    const created = await runCliCaptured([
      'kb',
      'write',
      'Inbox/new-note.md',
      '--vault',
      '工作库',
      '--content',
      '# 新笔记\n正文',
      '--json',
    ]);
    assert.equal(created.code, 0);
    const createdJson = parseStdoutJson(created.stdout);
    assert.equal(createdJson['action'], 'created');
    assert.equal(h.daemon.files.get('v1:Inbox/new-note.md')?.content, '# 新笔记\n正文');

    // 已存在且未传 --overwrite → 退出码 8
    const blocked = await runCliCaptured([
      'kb',
      'write',
      'Inbox/new-note.md',
      '--vault',
      'v1',
      '--content',
      '覆盖内容',
    ]);
    assert.equal(blocked.code, 8);
    assert.match(blocked.stderr, /--overwrite/);
    assert.equal(h.daemon.files.get('v1:Inbox/new-note.md')?.content, '# 新笔记\n正文');

    // 显式 --overwrite + --file
    const localSrc = join(tmpRoot, 'draft.md');
    writeFileSync(localSrc, '# 覆盖后\n来自文件', 'utf-8');
    const overwritten = await runCliCaptured([
      'kb',
      'write',
      'Inbox/new-note.md',
      '--vault',
      'v1',
      '--file',
      localSrc,
      '--overwrite',
    ]);
    assert.equal(overwritten.code, 0);
    assert.match(overwritten.stdout, /已写入「工作库」/);
    assert.equal(h.daemon.files.get('v1:Inbox/new-note.md')?.content, '# 覆盖后\n来自文件');
  });

  it('kb append：自动创建 / 追加拼接 / --no-create(3) / 二进制拒绝(5)', async () => {
    // 不存在时默认创建
    const created = await runCliCaptured([
      'kb',
      'append',
      'Inbox/log.md',
      '--vault',
      'v2',
      '--content',
      '- 第一条',
      '--json',
    ]);
    assert.equal(created.code, 0);
    assert.equal(parseStdoutJson(created.stdout)['action'], 'created');
    assert.equal(h.daemon.files.get('v2:Inbox/log.md')?.content, '- 第一条');

    // 追加到已有文件
    const appended = await runCliCaptured([
      'kb',
      'append',
      'Inbox/log.md',
      '--vault',
      'v2',
      '--content',
      '- 第二条',
    ]);
    assert.equal(appended.code, 0);
    assert.match(appended.stdout, /已追加到「Notes」/);
    assert.equal(h.daemon.files.get('v2:Inbox/log.md')?.content, '- 第一条\n\n- 第二条');

    // --no-create 遇到不存在文件 → 退出码 3
    const missing = await runCliCaptured([
      'kb',
      'append',
      'Inbox/not-exist.md',
      '--vault',
      'v2',
      '--content',
      'x',
      '--no-create',
    ]);
    assert.equal(missing.code, 3);

    // 二进制文件拒绝追加 → 退出码 5
    const bin = await runCliCaptured([
      'kb',
      'append',
      'img/logo.png',
      '--vault',
      'v1',
      '--content',
      'bad',
    ]);
    assert.equal(bin.code, 5);
    assert.match(bin.stderr, /二进制文件/);
  });

  it('kb import：multipart 导入本地文件；缺文件(3) 与非法 conflict(5)', async () => {
    const localDoc = join(tmpRoot, 'report.md');
    writeFileSync(localDoc, '# 调研报告\n内容', 'utf-8');

    const ok = await runCliCaptured([
      'kb',
      'import',
      localDoc,
      '--vault',
      'v1',
      '--dir',
      'Inbox',
      '--json',
    ]);
    assert.equal(ok.code, 0);
    const data = parseStdoutJson(ok.stdout);
    assert.deepEqual(data['imported'], ['Inbox/report.md']);
    assert.equal(h.daemon.lastImport?.vaultId, 'v1');
    assert.equal(h.daemon.lastImport?.targetDir, 'Inbox');
    assert.equal(h.daemon.lastImport?.conflict, 'rename');

    const missing = await runCliCaptured([
      'kb',
      'import',
      join(tmpRoot, 'no-such.md'),
      '--vault',
      'v1',
    ]);
    assert.equal(missing.code, 3);

    const badConflict = await runCliCaptured([
      'kb',
      'import',
      localDoc,
      '--vault',
      'v1',
      '--conflict',
      'ask',
    ]);
    assert.equal(badConflict.code, 5);
  });
});
