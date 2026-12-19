import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';

// resolvePermission 只依赖 defs 与入参，可静态导入；
// 档位读取（getAiPermissionMode / assertPermissionSupported）走 MOLIO_DATA_DIR
// 重定向到临时目录，绝不读写真实 ~/.molio。
import {
  resolvePermission,
  assertPermissionSupported,
  permissionUnsupportedError,
  AI_PERMISSION_MODE_LABELS,
} from '../../src/core/runtimes/permission.js';
import { getAiPermissionMode } from '../../src/core/config.js';
import type { AiPermissionMode } from '@molio/contracts';

const ALL_AGENTS = ['claude', 'codex', 'gemini', 'qwen', 'hermes', 'dsh'] as const;
const READONLY_CAPABLE = new Set(['claude', 'codex']);

describe('resolvePermission（设计稿 §5.4：只向安全侧回退）', () => {
  it('full：任何助手都生效 full（默认档零行为变化）', () => {
    for (const agentId of ALL_AGENTS) {
      assert.deepEqual(resolvePermission('full', agentId, false), { effective: 'full' });
      assert.deepEqual(resolvePermission('full', agentId, true), { effective: 'full' });
    }
  });

  it('readonly：Claude/Codex 生效 readonly，其余四种拒绝', () => {
    for (const agentId of ALL_AGENTS) {
      const r = resolvePermission('readonly', agentId, false);
      if (READONLY_CAPABLE.has(agentId)) {
        assert.deepEqual(r, { effective: 'readonly' }, agentId);
      } else {
        assert.ok('error' in r, agentId);
      }
    }
  });

  it('ask：阶段 1 无人支持——Claude/Codex 回退 readonly，其余拒绝（绝不落到 full）', () => {
    for (const agentId of ALL_AGENTS) {
      const r = resolvePermission('ask', agentId, false);
      if (READONLY_CAPABLE.has(agentId)) {
        assert.deepEqual(r, { effective: 'readonly' }, agentId);
      } else {
        assert.ok('error' in r, agentId);
        assert.notEqual((r as { error: { requestedMode: string } }).error.requestedMode, 'full');
      }
    }
  });

  it('kbBound 阶段 1 不影响结果（阶段 2 预留参数）', () => {
    for (const agentId of ALL_AGENTS) {
      for (const mode of ['full', 'ask', 'readonly'] as const) {
        assert.deepEqual(
          resolvePermission(mode, agentId, true),
          resolvePermission(mode, agentId, false),
          `${agentId}/${mode}`,
        );
      }
    }
  });

  it('未知助手按仅支持 full 处理：full 通过，ask/readonly 拒绝', () => {
    assert.deepEqual(resolvePermission('full', 'no-such-agent', false), { effective: 'full' });
    assert.ok('error' in resolvePermission('ask', 'no-such-agent', false));
    assert.ok('error' in resolvePermission('readonly', 'no-such-agent', false));
  });

  it('拒绝错误体带 agentId / requestedMode / supportedModes，message 说明三件事', () => {
    const r = resolvePermission('readonly', 'gemini', false);
    assert.ok('error' in r);
    const { error } = r;
    assert.equal(error.agentId, 'gemini');
    assert.equal(error.requestedMode, 'readonly');
    assert.deepEqual(error.supportedModes, ['full']);
    assert.ok(error.message.includes(AI_PERMISSION_MODE_LABELS.readonly), '含当前模式名');
    assert.ok(error.message.includes('gemini'), '点名助手');
    assert.ok(error.message.includes('完全权限'), '给出改回完全权限的出路');
  });

  it('permissionUnsupportedError 保留结构化字段，可被路由捕获序列化', () => {
    const r = resolvePermission('ask', 'dsh', false);
    assert.ok('error' in r);
    const err = permissionUnsupportedError(r.error);
    assert.equal(err.name, 'PermissionUnsupportedError');
    assert.equal(err.agentId, 'dsh');
    assert.equal(err.requestedMode, 'ask');
    assert.deepEqual(err.supportedModes, ['full']);
    assert.ok(err.message.length > 0);
  });
});

describe('getAiPermissionMode（配置读取与容错）', () => {
  const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'molio-perm-policy-'));
  const CONFIG = path.join(TMP, 'config.json');
  const prev = process.env['MOLIO_DATA_DIR'];
  const capturedWarns: string[] = [];
  const origWarn = console.warn;

  beforeEach(() => {
    process.env['MOLIO_DATA_DIR'] = TMP;
    capturedWarns.length = 0;
    console.warn = (msg: unknown) => { capturedWarns.push(String(msg)); };
  });
  afterEach(() => {
    console.warn = origWarn;
  });
  (function cleanup() { process.on('exit', () => { try { fs.rmSync(TMP, { recursive: true, force: true }); } catch { /* best effort */ } }); })();

  function writeMode(value: unknown): void {
    fs.writeFileSync(CONFIG, JSON.stringify({ agents: {}, aiPermissionMode: value }), 'utf8');
  }

  it('无配置文件 → full，不告警', () => {
    fs.rmSync(CONFIG, { force: true });
    assert.equal(getAiPermissionMode(), 'full');
    assert.equal(capturedWarns.length, 0);
  });

  it('缺省（键不存在）→ full，不告警', () => {
    fs.writeFileSync(CONFIG, JSON.stringify({ agents: {} }), 'utf8');
    assert.equal(getAiPermissionMode(), 'full');
    assert.equal(capturedWarns.length, 0);
  });

  it('合法值透传；改动即时生效（无缓存）', () => {
    for (const mode of ['readonly', 'ask', 'full'] as AiPermissionMode[]) {
      writeMode(mode);
      assert.equal(getAiPermissionMode(), mode);
    }
  });

  it('非法值 → full 并记一条 warn', () => {
    writeMode('yolo');
    assert.equal(getAiPermissionMode(), 'full');
    assert.equal(capturedWarns.length, 1);
    assert.ok(capturedWarns[0]!.includes('yolo'));
  });

  it('assertPermissionSupported：readonly + gemini 抛结构化错误；full + gemini 放行', () => {
    writeMode('readonly');
    assert.throws(() => assertPermissionSupported('gemini'), (err: unknown) => {
      const e = err as Error & { agentId?: string; requestedMode?: string };
      return e.name === 'PermissionUnsupportedError' && e.agentId === 'gemini' && e.requestedMode === 'readonly';
    });
    writeMode('full');
    assert.doesNotThrow(() => assertPermissionSupported('gemini'));
  });
});
