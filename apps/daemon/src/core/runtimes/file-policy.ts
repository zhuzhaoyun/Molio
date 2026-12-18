import type { RuntimeBuildOptions, RuntimeContext } from '@molio/contracts';
import { readConfigTable } from './codex-config.js';
import { runtimeHome } from '../data-dir.js';

/**
 * @deprecated #478 的无条件门卫，仅供尚未接入 aiPermissionMode 的调用方过渡；
 * 权限模式切换 PR 的第二个 commit 移除（调用方改走 permission.ts 的
 * assertPermissionSupported / resolvePermission——不放本文件是因为那需要
 * 反向 import registry，会与 claude/codex → file-policy 成环）。
 */
export function requireProtectedRuntime(id: string): void {
  if (id !== 'claude' && id !== 'codex') {
    throw new Error(
      `文件保护：${id} 尚未接入受限执行，已暂停运行。请选择支持受限模式的 Claude Code 或 Codex。原设置已保留。`,
    );
  }
}

// --restricted (Claude Code >=2.1.248) also ignores project settings/hooks.
// Limit built-ins separately: restricted alone still exposes Write and Edit.
export const CLAUDE_READ_ONLY = [
  '--restricted',
  '--strict-mcp-config',
  '--disable-slash-commands',
  '--tools',
  'Read,Glob,Grep',
  '--permission-mode',
  'dontAsk',
];

// A CLI table override mcp_servers={} merges with existing entries. Do not
// load executable configuration at all. Pass only the selected provider's
// public connection fields, never tokens, shell commands, plugins or hooks.
export function protectedCodexArgs(
  dir = process.env['CODEX_HOME'] || runtimeHome('codex'),
  selectedProvider?: RuntimeContext['codexProvider'],
  selectedModel?: RuntimeBuildOptions['model'],
): string[] {
  const args = [
    'exec',
    '--json',
    '--skip-git-repo-check',
    '--sandbox',
    'read-only',
    '--ignore-user-config',
    '--ignore-rules',
    '-c',
    'approval_policy="never"',
    '--disable',
    'hooks',
    '--disable',
    'apps',
    '--disable',
    'plugins',
  ];
  const table = readConfigTable(dir);
  const add = (key: string, value: unknown) => {
    if (typeof value === 'boolean' || typeof value === 'string') {
      args.push('-c', key + '=' + JSON.stringify(value));
    }
  };
  const id = table['model_provider'];
  // An explicit OpenAI login may share a home with an unrelated third-party
  // provider. Never forward that endpoint or its model to the selected login.
  if (selectedProvider === 'openai' && id !== undefined && id !== 'openai') return args;
  if (selectedProvider === 'molio' && id !== 'molio') {
    throw new Error('文件保护：指定的 Codex 供应商配置不可用。');
  }
  if (!selectedModel || selectedModel === 'default') add('model', table['model']);
  if (id === undefined || id === 'openai') return args;
  const providers = table['model_providers'] as Record<string, Record<string, unknown>> | undefined;
  const provider = typeof id === 'string' && /^[a-zA-Z0-9_-]+$/.test(id) && providers?.[id];
  if (
    !provider ||
    typeof provider['base_url'] !== 'string' ||
    typeof provider['name'] !== 'string' ||
    Object.keys(provider).some(
      (k) => !['base_url', 'name', 'wire_api', 'requires_openai_auth', 'env_key'].includes(k),
    )
  ) {
    throw new Error('文件保护：无法安全加载指定的 Codex 供应商配置，请检查运行时设置。');
  }
  const url = new URL(provider['base_url']);
  if (url.username || url.password || url.search || url.hash || !['https:', 'http:'].includes(url.protocol)) {
    throw new Error('文件保护：请使用不含凭据和查询参数的供应商地址。');
  }
  add('model_provider', id);
  for (const [field, value] of Object.entries(provider)) add(`model_providers.${id}.${field}`, value);
  return args;
}

// The model can propose data, never an executable command or an approval.
// Only enabled for interactive knowledge-base runs.
export const FILE_PROPOSAL_HINT = [
  '<system-hint>Molio 文件保护已开启。工具只能读取资料，禁止尝试执行命令或通过其他接口写入。',
  '如用户明确请求写入、整理或删除文件，请把变更作为草稿放在最终答案末尾一个 molio-files 代码围栏中。',
  '围栏内是严格 JSON 数组，使用当前知识库相对路径。示例：',
  '[{"op":"write","path":"笔记.md","content":"完整新内容"},{"op":"move","path":"旧.md","to":"新.md"},{"op":"remove","path":"待清理目录"}]。',
  '仅提出用户明确要求的操作。不得声称变更已执行。不要清理临时文件、清单或孤立文件。一次性列完变更，等待用户在桌面端核对。</system-hint>',
  '',
  '',
].join('\n');

// cmd.exe shims interpolate special characters even in some quoted arguments.
// Reject ambiguous inputs before registering a run or spawning a shell.
export function checkShimArgs(args: string[]): void {
  if (args.some((arg) => /[&|<>^%!\x00-\x1f]/u.test(arg))) {
    throw new Error('文件保护：Windows 启动脚本无法安全传递这些参数，请使用原生运行时。');
  }
}
