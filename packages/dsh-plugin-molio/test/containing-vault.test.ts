/**
 * resolveContainingVault 单元测试 — DSH 真机回归实锤的场景：
 * macOS 目录选择器注册 /var/... 而 DSH 资源系统给预览的 absolutePath 是
 * /private/var/...（符号链接 realpath 形式），裸字符串前缀比对误判库外。
 * 修复 = 比较前两侧 safeRealpath 归一；本文件用注入 realpath 模拟符号链接。
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { Vault } from '@molio/contracts';
import { resolveContainingVault, safeRealpath } from '../src/ui-rpc.js';
import { relative } from 'node:path';

function vault(id: string, path: string): Vault {
  return { id, name: id, path, createdAt: 1 };
}

/** 模拟 macOS /var → /private/var 符号链接的 realpath 实现。 */
const macSymlinkRealpath = (p: string): string =>
  p.startsWith('/var/') ? '/private/var/' + p.slice('/var/'.length) : p;

describe('resolveContainingVault', () => {
  it('同形式路径直接命中', () => {
    const vaults = [vault('v1', '/Users/me/vault')];
    assert.equal(resolveContainingVault(vaults, '/Users/me/vault/notes/a.md')?.vault.id, 'v1');
  });

  it('符号链接两侧形式不同也命中（回归主场景）', () => {
    const vaults = [vault('v1', '/var/folders/x/molio-dsh-wiki-abc')];
    const cwd = '/private/var/folders/x/molio-dsh-wiki-abc/早期销售.md';
    const hit = resolveContainingVault(vaults, cwd, macSymlinkRealpath);
    assert.equal(hit?.vault.id, 'v1');
    // location 语义：归一后算 file 相对路径，不再产出 ..%2F.. 连环（open-in-kb 404 回归）
    assert.equal(relative(hit!.realVaultPath, hit!.realCwd), '早期销售.md');
  });

  it('库外路径不误判', () => {
    const vaults = [vault('v1', '/var/folders/x/molio-dsh-wiki-abc')];
    const cwd = '/private/var/folders/x/other/曼行.md';
    assert.equal(resolveContainingVault(vaults, cwd, macSymlinkRealpath), undefined);
  });

  it('前缀字符串相似但非同目录不误判（sibling 目录）', () => {
    const vaults = [vault('v1', '/Users/me/vault')];
    assert.equal(resolveContainingVault(vaults, '/Users/me/vault-backup/a.md'), undefined);
  });

  it('嵌套库取 path 最长者', () => {
    const vaults = [vault('outer', '/Users/me'), vault('inner', '/Users/me/vault')];
    assert.equal(resolveContainingVault(vaults, '/Users/me/vault/a.md')?.vault.id, 'inner');
  });

  it('realpath 抛错（库目录已被移动/删除）按原样字符串兜底', () => {
    const vaults = [vault('gone', '/gone/vault')];
    const throwing = (): string => {
      throw new Error('ENOENT');
    };
    // cwd 归一也抛错 → 两侧原样比对，同形式仍可命中
    assert.equal(resolveContainingVault(vaults, '/gone/vault/a.md', throwing)?.vault.id, 'gone');
    // 形式不同则不再命中（不再比修复前更差）
    assert.equal(resolveContainingVault(vaults, '/private/gone/vault/a.md', throwing), undefined);
  });

  it('空 cwd 返回 undefined', () => {
    assert.equal(resolveContainingVault([vault('v1', '/x')], ''), undefined);
  });

  it('safeRealpath：存在路径归一、不存在路径原样返回', () => {
    assert.equal(typeof safeRealpath(import.meta.dirname), 'string');
    assert.equal(safeRealpath('/definitely/not/existing/molio-test-path'), '/definitely/not/existing/molio-test-path');
  });
});
