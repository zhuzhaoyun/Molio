/** dsh tool: molio_kb_vaults — 列出全部知识库 + 本地 Wiki 与内置技能路由元信息。 */
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import type { Context } from '@deepseek-ai/cordis';
import { defineTool } from '@deepseek-ai/dsh-tools';
import type { DaemonClient } from '../daemon-client.js';
import { guarded, json, renderJson } from './common.js';

function detectLocalVaultWiki(vaultPath: string): { hasWiki: boolean; skillsDir: string | null } {
  if (!vaultPath) return { hasWiki: false, skillsDir: null };
  const hasWiki = existsSync(join(vaultPath, 'wiki', 'INDEX.md'));
  const agentsSkills = join(vaultPath, '.agents', 'skills');
  const claudeSkills = join(vaultPath, '.claude', 'skills');
  const skillsDir = existsSync(join(agentsSkills, 'wiki-query', 'SKILL.md'))
    ? agentsSkills
    : existsSync(join(claudeSkills, 'wiki-query', 'SKILL.md'))
      ? claudeSkills
      : null;
  return { hasWiki, skillsDir };
}

export function registerKbVaults(ctx: Context, client: DaemonClient): void {
  ctx.tools.register(
    defineTool({
      name: 'molio_kb_vaults',
      description:
        '列出本机 Molio 的全部知识库（id、名称、路径、hasWiki、skillsDir）以及当前激活库。' +
        '当目标库的 skillsDir 非空时，严禁盲目全库 grep 或随意散写文件，请直接读取该库内的原生技能执行分层检索与 Wiki 维护：' +
        '问答/查资料读 <skillsDir>/wiki-query/SKILL.md（先读 wiki/hot.md 与 wiki/INDEX.md 分层定位）；' +
        '资料入库读 <skillsDir>/wiki-ingest/SKILL.md；对话归档读 <skillsDir>/wiki-save/SKILL.md；' +
        '整库构建读 <skillsDir>/wiki-build/SKILL.md；健康检查读 <skillsDir>/wiki-lint/SKILL.md（库内相对路径均以 vault.path 为基准）。',
      parameters: {},
      timeoutMs: 15_000,
      isConcurrencySafe: () => true,
      output: {
        schema: { type: 'json' },
        render: (_args, value) => renderJson(value),
      },
      execute: async (_args, exec) =>
        guarded(async () => {
          const rawVaults = await client.listVaults(exec.signal);
          const { vault } = await client.getActiveVault(exec.signal);
          const vaults = rawVaults.map((v) => ({
            ...v,
            ...detectLocalVaultWiki(v.path),
          }));
          return json({ vaults, activeVaultId: vault?.id ?? null });
        }),
    }),
  );
}
