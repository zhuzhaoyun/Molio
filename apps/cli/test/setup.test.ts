/**
 * molio setup 命令测试：安装到自定义目录、--json 输出、daemon 离线不阻断、非法 target 报错。
 */
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { runCliCaptured, startHarness, type Harness } from './helpers.js';

describe('molio setup', () => {
  let tmpDir: string;

  before(() => {
    tmpDir = mkdtempSync(join(tmpdir(), 'molio-setup-test-'));
  });

  after(() => {
    rmSync(tmpDir, { recursive: true, force: true });
  });

  it('--help 输出用法并退出 0', async () => {
    const r = await runCliCaptured(['setup', '--help']);
    assert.equal(r.code, 0);
    assert.match(r.stdout, /molio setup — 一键为外部 AI Agent 安装 molio-kb 技能/);
  });

  it('非法 target → 退出码 5', async () => {
    const r = await runCliCaptured(['setup', 'unknown-agent', '--dir', tmpDir]);
    assert.equal(r.code, 5);
    assert.match(r.stderr, /不支持的 setup 目标/);
  });

  it('daemon 未启动时依然成功写入 SKILL.md，并在 stderr 友好提示', async () => {
    const prev = process.env['MOLIO_DAEMON_URL'];
    process.env['MOLIO_DAEMON_URL'] = 'http://127.0.0.1:1';
    try {
      const targetRoot = join(tmpDir, 'offline-skills');
      const r = await runCliCaptured(['setup', 'codex', '--dir', targetRoot]);
      assert.equal(r.code, 0);
      const dest = join(targetRoot, 'molio-kb', 'SKILL.md');
      assert.ok(existsSync(dest), 'SKILL.md 应已写入');
      const content = readFileSync(dest, 'utf-8');
      assert.match(content, /^---\r?\nname: molio-kb/m);
      assert.match(r.stdout, /已安装 molio-kb 技能/);
      assert.match(r.stderr, /首次使用请先在 Molio 桌面版中创建一个知识库/);
    } finally {
      if (prev === undefined) delete process.env['MOLIO_DAEMON_URL'];
      else process.env['MOLIO_DAEMON_URL'] = prev;
    }
  });

  it('daemon 在线 + --json：返回结构化安装结果与 daemonVersion', async () => {
    const h: Harness = await startHarness();
    try {
      const targetRoot = join(tmpDir, 'online-skills');
      const r = await runCliCaptured(['setup', 'codex', '--dir', targetRoot, '--json']);
      assert.equal(r.code, 0);
      const data = JSON.parse(r.stdout.trim()) as {
        ok: boolean;
        target: string;
        installed: string[];
        daemonOnline: boolean;
        daemonVersion?: string;
      };
      assert.equal(data.ok, true);
      assert.equal(data.target, 'codex');
      assert.equal(data.installed.length, 1);
      assert.ok(existsSync(data.installed[0]!));
      assert.equal(data.daemonOnline, true);
      assert.equal(data.daemonVersion, '0.0.0-fake');
    } finally {
      await h.teardown();
    }
  });
});
