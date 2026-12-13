/** dsh tool: molio_status — daemon 健康 + 当前激活知识库（连通性自检入口）。 */
import { readFile } from 'node:fs/promises';
import type { Context } from '@deepseek-ai/cordis';
import { defineTool } from '@deepseek-ai/dsh-tools';
import type { DaemonClient } from '../daemon-client.js';
import { guarded, json, renderJson } from './common.js';

export function registerMolioStatus(ctx: Context, client: DaemonClient): void {
  ctx.tools.register(
    defineTool({
      name: 'molio_status',
      description:
        'Molio 或 DSH 知识库插件怎么用、功能在哪、如何配置等使用问题优先用 molio-doc 技能。' +
        '技能未加载时传 help=true 读取随包指南，无需打开知识库。默认查询服务健康状态和当前库。',
      parameters: {
        help: { type: 'boolean', description: '只读取 molio-doc 使用指南，不启动知识服务。' },
      },
      timeoutMs: 10_000,
      isConcurrencySafe: () => true,
      output: {
        schema: { type: 'json' },
        render: (_args, value) => renderJson(value),
      },
      execute: async (args, exec) =>
        guarded(async () => {
          if (args.help) {
            const guide = new URL('../service/skills/molio-doc/SKILL.md', import.meta.url);
            return json({ skill: await readFile(guide, 'utf8') });
          }
          const daemon = await client.health(exec.signal);
          const { vault } = await client.getActiveVault(exec.signal);
          return json({ daemon, activeVault: vault });
        }),
    }),
  );
}
