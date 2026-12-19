import type { AiPermissionMode } from '@molio/contracts';
import { getAgentDef } from './registry.js';
import { getAiPermissionMode } from '../config.js';

// 独立模块（不放在 file-policy.ts）：resolvePermission 需要查 registry 的
// permissionModes，而 registry → claude/codex → file-policy 已经是一条边——
// file-policy 反向 import registry 会成环，claude.ts 先加载时 registry.js
// 顶层 AGENT_DEFS 直接 TDZ 崩溃（实测 launch-detection.test）。本模块只被
// RunManager / routes 消费，无人反向依赖，环不存在。

/** 档位的展示名（错误提示 / 后续设置界面共用）。 */
export const AI_PERMISSION_MODE_LABELS: Record<AiPermissionMode, string> = {
  full: '完全权限',
  ask: '询问',
  readonly: '只读（改动需确认）',
};

export interface PermissionUnsupported {
  agentId: string;
  requestedMode: AiPermissionMode;
  supportedModes: AiPermissionMode[];
  message: string;
}

export type PermissionResolution =
  | { effective: AiPermissionMode }
  | { error: PermissionUnsupported };

/**
 * 把用户选的权限档位解析成该助手实际生效的档位（设计稿 §5.4）。
 * 只向更安全的一档回退，绝不落到「完全权限」：
 *   full     → full（任何助手）
 *   ask      → 支持 ask？ask ：支持 readonly？readonly ：拒绝
 *   readonly → 支持 readonly？readonly ：拒绝
 * `kbBound`（挂库会话）为阶段 2 预留（只读档下普通会话改走询问），现阶段不影响结果。
 */
export function resolvePermission(
  mode: AiPermissionMode,
  agentId: string,
  _kbBound: boolean,
): PermissionResolution {
  const supported = getAgentDef(agentId)?.permissionModes ?? ['full'];
  if (mode === 'full') return { effective: 'full' };
  if (supported.includes(mode)) return { effective: mode };
  if (mode === 'ask' && supported.includes('readonly')) return { effective: 'readonly' };
  return {
    error: {
      agentId,
      requestedMode: mode,
      supportedModes: supported,
      message:
        `当前 AI 权限模式为「${AI_PERMISSION_MODE_LABELS[mode]}」，${agentId} 暂不支持该模式，已暂停运行。`
        + '可以换用 Claude Code，或在设置中把 AI 修改文件的权限改回「完全权限」。原选择已保留。',
    },
  };
}

/**
 * 供路由 / RunManager.checkRuntime 使用的抛错形态：在写入用户消息之前拒绝，
 * 错误体带 agentId / requestedMode / supportedModes，供前端给出可操作的提示。
 */
export function permissionUnsupportedError(err: PermissionUnsupported): Error & PermissionUnsupported {
  const e = new Error(err.message) as Error & PermissionUnsupported;
  e.agentId = err.agentId;
  e.requestedMode = err.requestedMode;
  e.supportedModes = err.supportedModes;
  e.name = 'PermissionUnsupportedError';
  return e;
}

/** resolvePermission 的抛错快捷方式（读取当前全局配置档位）。 */
export function assertPermissionSupported(agentId: string): void {
  const resolution = resolvePermission(getAiPermissionMode(), agentId, false);
  if ('error' in resolution) throw permissionUnsupportedError(resolution.error);
}
