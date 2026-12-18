import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { protectedCodexArgs } from '../../src/core/runtimes/file-policy.js';

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { claudeAgentDef } from '../../src/core/runtimes/claude.js';
import { codexAgentDef } from '../../src/core/runtimes/codex.js';
import { RunManager } from '../../src/core/RunManager.js';

describe('File protection at launch', () => {
  it('exposes only built-in read tools, without inherited MCP or command execution', () => {
    const args = claudeAgentDef.buildArgs('test', { model: 'large' }, {});
    for (const flag of ['--restricted', '--strict-mcp-config', '--disable-slash-commands']) {
      assert.ok(args.includes(flag), flag);
    }
    assert.equal(args[args.indexOf('--tools') + 1], 'Read,Glob,Grep');
    assert.equal(args[args.indexOf('--permission-mode') + 1], 'dontAsk');
    assert.ok(!args.includes('--dangerously-skip-permissions'));
  });

  it('keeps Codex read-only on WSL', (t) => {
    const codexHome = mkdtempSync(join(tmpdir(), 'molio-wsl-'));
    t.after(() => rmSync(codexHome, { recursive: true, force: true }));
    const old = process.env['WSL_DISTRO_NAME'];
    try {
      process.env['WSL_DISTRO_NAME'] = 'Ubuntu';
      const args = codexAgentDef.buildArgs('test', {}, { cwd: '/vault', codexHome });
      assert.equal(args[args.indexOf('--sandbox') + 1], 'read-only');
      assert.equal(args[args.indexOf('-C') + 1], '/vault');
    } finally {
      if (old === undefined) delete process.env['WSL_DISTRO_NAME'];
      else process.env['WSL_DISTRO_NAME'] = old;
    }
  });

  it('refuses unverified runtime capabilities before launching a task', async () => {
    const rm = new RunManager({
      resolve: async () => {
        throw new Error('unexpected launch');
      },
    });
    for (const agentId of ['gemini', 'qwen', 'hermes', 'dsh']) {
      await assert.rejects(rm.createRun({ agentId, message: 'test' }), /文件保护/);
    }
    assert.equal(rm.listRuns().length, 0);
  });
});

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
