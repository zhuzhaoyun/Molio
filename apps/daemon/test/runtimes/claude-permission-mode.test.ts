import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { FILE_PROPOSAL_HINT, protectedCodexArgs } from '../../src/core/runtimes/file-policy.js';

import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { claudeAgentDef } from '../../src/core/runtimes/claude.js';
import { codexAgentDef } from '../../src/core/runtimes/codex.js';
import { RunManager } from '../../src/core/RunManager.js';

// ─── 档位化后的启动参数（设计稿 §5.3 / §6.1）───
// full 的参数必须与 #478 之前（v0.4.11）逐项一致；readonly 与 #478 现状一致。

describe('Launch args per permission mode', () => {
  describe('Claude Code', () => {
    it('full（缺省）：--dangerously-skip-permissions，不带任何只读参数', () => {
      const contexts: Array<Record<string, never> | { permissionMode: 'full' }> = [
        {},
        { permissionMode: 'full' },
      ];
      for (const ctx of contexts) {
        const args = claudeAgentDef.buildArgs('test', { model: 'large' }, ctx);
        assert.ok(args.includes('--dangerously-skip-permissions'), JSON.stringify(ctx));
        for (const flag of ['--restricted', '--strict-mcp-config', '--disable-slash-commands', '--tools']) {
          assert.ok(!args.includes(flag), `${flag} must be absent in full`);
        }
      }
      // permissionMode 缺省（undefined，RunManager 之外的老调用形态）也按 full。
      const args = claudeAgentDef.buildArgs('test', { model: 'large' });
      assert.ok(args.includes('--dangerously-skip-permissions'));
    });

    it('readonly：只暴露内置只读工具，不吃继承的 MCP 与命令执行（#478 现状）', () => {
      const args = claudeAgentDef.buildArgs('test', { model: 'large' }, { permissionMode: 'readonly' });
      for (const flag of ['--restricted', '--strict-mcp-config', '--disable-slash-commands']) {
        assert.ok(args.includes(flag), flag);
      }
      assert.equal(args[args.indexOf('--tools') + 1], 'Read,Glob,Grep');
      assert.equal(args[args.indexOf('--permission-mode') + 1], 'dontAsk');
      assert.ok(!args.includes('--dangerously-skip-permissions'));
    });
  });

  describe('Codex', () => {
    it('full（缺省）：workspace-write（Windows/WSL 为 danger-full-access），不含 --ignore-user-config（#478 之前）', () => {
      const args = codexAgentDef.buildArgs('test', {}, {});
      // 沙箱随平台（与实现同一条平台判定，#478 之前即如此）：Windows/WSL 无
      // read-only 沙箱可用 → danger-full-access；其余平台 workspace-write。
      // 本用例在 mac 与 Windows 两种 runner 上都会跑，期望值必须跟着平台走。
      const expectedSandbox = process.platform === 'win32' || !!process.env['WSL_DISTRO_NAME']
        ? 'danger-full-access'
        : 'workspace-write';
      assert.equal(args[args.indexOf('--sandbox') + 1], expectedSandbox);
      assert.ok(!args.includes('--ignore-user-config'));
      assert.ok(!args.includes('approval_policy'));
      assert.deepEqual(
        args.slice(0, 5),
        ['exec', '--json', '--skip-git-repo-check', '--sandbox', expectedSandbox],
      );
    });

    it('full + WSL：danger-full-access（#478 之前）', (t) => {
      const old = process.env['WSL_DISTRO_NAME'];
      t.after(() => {
        if (old === undefined) delete process.env['WSL_DISTRO_NAME'];
        else process.env['WSL_DISTRO_NAME'] = old;
      });
      process.env['WSL_DISTRO_NAME'] = 'Ubuntu';
      const args = codexAgentDef.buildArgs('test', {}, { cwd: '/vault' });
      assert.equal(args[args.indexOf('--sandbox') + 1], 'danger-full-access');
      assert.equal(args[args.indexOf('-C') + 1], '/vault');
    });

    it('readonly：read-only 沙箱 + 忽略用户可执行配置（#478 现状）', (t) => {
      const codexHome = mkdtempSync(join(tmpdir(), 'molio-wsl-'));
      t.after(() => rmSync(codexHome, { recursive: true, force: true }));
      const args = codexAgentDef.buildArgs('test', {}, { cwd: '/vault', codexHome, permissionMode: 'readonly' });
      assert.equal(args[args.indexOf('--sandbox') + 1], 'read-only');
      assert.equal(args[args.indexOf('-C') + 1], '/vault');
      assert.ok(args.includes('--ignore-user-config'));
    });
  });
});

// ─── RunManager 闸门（createRun 入口）───

describe('RunManager permission gate', () => {
  const TMP = mkdtempSync(join(tmpdir(), 'molio-claude-perm-'));
  const prevDataDir = process.env['MOLIO_DATA_DIR'];
  beforeEach(() => { process.env['MOLIO_DATA_DIR'] = TMP; });
  afterEach(() => {
    if (prevDataDir === undefined) delete process.env['MOLIO_DATA_DIR'];
    else process.env['MOLIO_DATA_DIR'] = prevDataDir;
  });
  (function cleanup() { process.on('exit', () => { try { rmSync(TMP, { recursive: true, force: true }); } catch { /* best effort */ } }); })();

  function writeMode(mode: string): void {
    writeFileSync(join(TMP, 'config.json'), JSON.stringify({ agents: {}, aiPermissionMode: mode }), 'utf8');
  }

  it('readonly 下：不支持只读档的助手在启动前被拒，结构化错误（#478 现状）', async () => {
    writeMode('readonly');
    const rm = new RunManager({
      resolve: async () => {
        throw new Error('unexpected launch');
      },
    });
    for (const agentId of ['gemini', 'qwen', 'hermes', 'dsh']) {
      await assert.rejects(rm.createRun({ agentId, message: 'test' }), (err: unknown) => {
        const e = err as Error & { name?: string; agentId?: string };
        return e.name === 'PermissionUnsupportedError' && e.agentId === agentId;
      });
    }
    assert.equal(rm.listRuns().length, 0);
  });

  // 「默认（无配置）闸门放行、不再无条件拒绝」的路由级验证在
  // test/routes/message-ordering.test.ts（POST /api/runs + mock createRun，
  // 不 spawn 真实 CLI——二进制候选会落到 PATH 上的真实 claude）。
});

// ─── protectedCodexArgs 纯函数（#478 保留逻辑）───

it('ignores inherited MCP servers and hooks while preserving the selected custom Codex endpoint', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'molio-codex-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(
    join(dir, 'config.toml'),
    [
      'model = "my-model"',
      'model_provider = "custom"',
      '[model_providers.custom]',
      'name = "Test"',
      'base_url = "https://example.invalid/v1"',
      'wire_api = "responses"',
      'requires_openai_auth = true',
      '[mcp_servers.editor]',
      'command = "private-command"',
    ].join('\n'),
  );
  const args = protectedCodexArgs(dir);
  assert.ok(args.includes('--ignore-user-config'));
  assert.ok(args.includes('model_provider="custom"'));
  assert.ok(args.includes('model="my-model"'));
  assert.deepEqual(protectedCodexArgs(dir, undefined, null), args);
  assert.ok(!protectedCodexArgs(dir, undefined, 'explicit').includes('model="my-model"'));
  assert.ok(args.includes('model_providers.custom.base_url="https://example.invalid/v1"'));
  assert.ok(!args.join(' ').includes('private-command'));
  writeFileSync(join(dir, 'config.toml'), 'model_provider="unknown"');
  assert.throws(() => protectedCodexArgs(dir), /供应商/);
  writeFileSync(join(dir, 'config.toml'), '');
  assert.throws(() => protectedCodexArgs(dir, 'molio'), /供应商/);
});

it('refuses shell metacharacters in Windows shim arguments', async () => {
  const { checkShimArgs } = await import('../../src/core/runtimes/file-policy.js');
  assert.doesNotThrow(() => checkShimArgs(['--model', 'demo-1', '-c', 'approval_policy="never"']));
  for (const value of ['demo&more', 'line\nbreak', '%PATH%', 'demo|other']) {
    assert.throws(() => checkShimArgs(['--model', value]), /文件保护/);
  }
});

it('只读挂库允许 Codex 在现有沙箱内查教材和技能，同时禁止任何写入', () => {
  assert.match(FILE_PROPOSAL_HINT, /只读检索/);
  assert.match(FILE_PROPOSAL_HINT, /SKILL\.md/);
  assert.doesNotMatch(FILE_PROPOSAL_HINT, /禁止尝试执行命令/);
  assert.match(FILE_PROPOSAL_HINT, /禁止.*写入/);
  assert.match(FILE_PROPOSAL_HINT, /molio-files/);
});
