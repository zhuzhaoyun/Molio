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
        '以 vault.path 为基准，按需读 <skillsDir>/<技能名>/SKILL.md。查资料 wiki-query，入库 wiki-ingest，' +
        '归档 wiki-save，整库构建 wiki-build，检查 wiki-lint。Office 优先用 DSH 内置技能。Molio 用法见 molio-doc。',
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
