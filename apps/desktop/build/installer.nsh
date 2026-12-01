; Molio 安装期前置检查（electron-builder nsis.include 注入）
;
; 背景（2026-11-26 客户装机报障结案）：客户机系统 Null 内核驱动被「系统清理/优化」
; 软件禁用（HKLM\SYSTEM\CurrentControlSet\Services\Null 的 Start=0x4），nul 设备
; 消失 → Electron/Node 进程初始化第一步（stdio 需打开 nul）即 FATAL abort → 安装
; 成功但双击无反应、无窗口、无日志。此类「装上才发现起不来」的故障必须在安装期
; 拦截——安装器是独立 exe，不依赖 Electron，是唯一能在 Molio 启动之前工作的检查点。
;
; 两个检查（与 docs/2026-11-25-customer-install-troubleshooting-plan.md 的判定总表一致）：
;   1. Windows build 号 ≥ 17763（Win10 1809）——Molio（Electron 40，要求 Win10+）
;      与一键安装的 Claude Code/Codex（Bun，要求 17763+）共同红线；
;   2. Null 驱动启用（Start != 4 且注册表键存在）——Start=4（SERVICE_DISABLED）
;      或键被删都意味着 nul 设备缺失。
;
; 结构守卫测试：apps/desktop/test/installer-nsh-structure.test.js
; 修改本文件后必须同步维护该测试（阈值、指令、文案关键词均有断言）。

!macro customInit
  ; x64 安装器以 32 位 NSIS 进程运行在 64 位系统上：读 HKLM\SOFTWARE 前
  ; 必须切 64 位注册表视图，否则被 WOW64 重定向到 WOW6432Node 读不到真值。
  ; （SYSTEM\Services 树不受 WOW64 重定向影响，但统一在读取前设置无副作用。）
  SetRegView 64

  ; ── 检查 1：Windows build 号 ──────────────────────────────────────────
  ReadRegStr $R0 HKLM "SOFTWARE\Microsoft\Windows NT\CurrentVersion" "CurrentBuildNumber"
  IntOp $R0 $R0 + 0 ; 字符串 → 数字
  IntCmp $R0 17763 buildTooOld 0 0 ; < 17763 → 拦截；=/> → 通过

  ; ── 检查 2：Null 驱动（nul 设备的提供者）──────────────────────────────
  ClearErrors
  ReadRegDWORD $R1 HKLM "SYSTEM\CurrentControlSet\Services\Null" "Start"
  IfErrors nullMissing 0 ; 键/值读不到 = 驱动被删，同样拦截
  IntCmp $R1 4 nullBanned 0 0 ; Start=4（SERVICE_DISABLED）→ 拦截
  Goto checksDone

  buildTooOld:
    MessageBox MB_OK|MB_ICONSTOP \
      "安装已中止：您的 Windows 版本过低（内部版本 $R0）。$\n$\nMolio 需要 Windows 10（内部版本 17763）或更高版本才能运行。$\n$\n请先升级 Windows，再重新安装 Molio。" \
      /SD IDOK
    Abort

  nullBanned:
    MessageBox MB_OK|MB_ICONSTOP \
      "安装已中止：检测到您的系统缺少关键组件（Null 驱动已被禁用）。$\n$\n这会导致 Molio 安装后无法启动——通常是系统清理/优化软件造成的。$\n$\n修复方法：以管理员身份打开命令提示符，运行$\n    sc config Null start= boot$\n并重启电脑，然后重新安装 Molio。$\n$\n也可以联系您的 IT 管理员或 Molio 支持人员协助。" \
      /SD IDOK
    Abort

  nullMissing:
    MessageBox MB_OK|MB_ICONSTOP \
      "安装已中止：检测到您的系统缺少关键组件（Null 驱动已被删除）。$\n$\n这会导致 Molio 安装后无法启动——通常是系统清理/优化软件造成的。$\n$\n请联系您的 IT 管理员修复系统，或联系 Molio 支持人员协助。" \
      /SD IDOK
    Abort

  checksDone:
    SetRegView lastused
!macroend
