import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const desktopDir = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const nshPath = path.join(desktopDir, 'build', 'installer.nsh');
const pkg = JSON.parse(readFileSync(path.join(desktopDir, 'package.json'), 'utf-8'));

/**
 * NSIS 安装期检查（build/installer.nsh）结构守卫。
 *
 * 背景（2026-11-26 客户装机报障结案）：客户机系统 Null 内核驱动被「优化软件」禁用
 * （Services\Null 的 Start=0x4），nul 设备消失 → Electron/Node 进程初始化第一步
 * （stdio 需打开 nul）即 FATAL abort → 双击无反应、无窗口、无日志。同机所有
 * Electron 应用全灭。此类「装上才发现起不来」的故障必须在安装期拦截——安装器是
 * 独立 exe，不依赖 Electron，是唯一能在 Molio 启动之前工作的检查点。
 *
 * NSIS 判定逻辑无法在 node:test 里执行，本测试以结构断言锚定关键指令与阈值，
 * 防止后续重构误删检查或悄悄改阈值（同 updater-structure.test.js 的先例）。
 */

describe('NSIS 安装期检查（build/installer.nsh）', () => {
  it('文件存在，且已挂进 electron-builder 的 nsis.include', () => {
    assert.ok(existsSync(nshPath), 'build/installer.nsh 不存在');
    assert.equal(
      pkg.build?.nsis?.include,
      'build/installer.nsh',
      'package.json 的 build.nsis.include 未指向 build/installer.nsh——检查脚本不会被打进安装器',
    );
  });

  it('Windows build 号检查：读 CurrentBuildNumber，阈值 17763（Win10 1809）', () => {
    const nsh = readFileSync(nshPath, 'utf-8');
    assert.match(nsh, /ReadRegStr\s+\$\w+\s+HKLM\s+"SOFTWARE\\Microsoft\\Windows NT\\CurrentVersion"\s+"CurrentBuildNumber"/,
      '未读取 CurrentBuildNumber');
    assert.match(nsh, /17763/, '未锚定最低 build 17763（Win10 1809，Claude Code/Electron 40 共同红线）');
  });

  it('Null 驱动检查：读 Services\\Null 的 Start，拦截禁用(4)与键缺失', () => {
    const nsh = readFileSync(nshPath, 'utf-8');
    assert.match(nsh, /ReadRegDWORD\s+\$\w+\s+HKLM\s+"SYSTEM\\CurrentControlSet\\Services\\Null"\s+"Start"/,
      '未读取 Services\\Null 的 Start 值');
    assert.match(nsh, /IfErrors/, '未处理注册表键缺失分支（键被删 = 同样被破坏，必须拦截）');
    assert.match(nsh, /\$\\?w*.*4\b.*NullBanned|Null.*IntOp.*4|IntOp.*\$.*==.*4|4\s+U\>|U\>\s+4|=4|==\s*4|IntCmp.*4/,
      '未对 Start 与 4（SERVICE_DISABLED）做比较判定');
  });

  it('拦截动作：MessageBox 中文提示后 Abort，且提示给出修复命令', () => {
    const nsh = readFileSync(nshPath, 'utf-8');
    assert.match(nsh, /MessageBox\s+MB_OK\|MB_ICONSTOP/, '拦截时未弹 MessageBox');
    assert.match(nsh, /Abort/, '弹窗后未 Abort 中止安装');
    // 文案必须可自助行动：给出 sc config 修复命令（现场验证过的修复法）
    assert.match(nsh, /sc config Null start= boot/, '提示文案缺少修复命令 sc config Null start= boot');
    assert.match(nsh, /内部版本/, 'build 提示文案缺少「内部版本」关键词');
    assert.match(nsh, /无法启动/, 'Null 驱动提示文案缺少「无法启动」后果说明');
  });

  it('x64 注册表视图：读 HKLM\\SOFTWARE 前已 SetRegView 64（防 WOW64 重定向）', () => {
    const nsh = readFileSync(nshPath, 'utf-8');
    const setView = nsh.indexOf('SetRegView 64');
    const readBuild = nsh.indexOf('CurrentBuildNumber');
    assert.notEqual(setView, -1, '未 SetRegView 64——32 位安装器进程读 HKLM\\SOFTWARE 会被重定向到 WOW6432Node');
    assert.ok(setView !== -1 && readBuild !== -1 && setView < readBuild,
      'SetRegView 64 必须先于注册表读取');
  });
});
