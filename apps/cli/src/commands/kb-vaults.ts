/** molio kb vaults — 列出全部知识库及画像（描述 + 一级目录）。 */
import { EXIT_OK } from '../exit-codes.js';
import { formatTable, out, outJson } from '../output.js';
import { enrichVaultProfiles } from '../vault-resolver.js';
import type { CmdContext } from './types.js';

export async function kbVaultsCmd(ctx: CmdContext): Promise<number> {
  const [vaults, { vault: active }] = await Promise.all([
    ctx.client.listVaults(),
    ctx.client.getActiveVault({ minimal: true }).catch(() => ({ vault: null })),
  ]);
  const profiles = await enrichVaultProfiles(ctx.client, vaults);

  if (ctx.json) {
    outJson({ activeVaultId: active?.id ?? null, vaults: profiles });
    return EXIT_OK;
  }
  if (profiles.length === 0) {
    out('（没有知识库 — 请先在 Molio 中创建）');
    return EXIT_OK;
  }
  out(
    formatTable(
      ['ID', '名称', 'Wiki', '描述', '一级目录', '文件数', ''],
      profiles.map((v) => [
        v.id,
        v.name,
        v.hasWiki ? '✓' : '-',
        v.description ?? '',
        v.topDirs.slice(0, 5).join(', '),
        String(v.fileCount ?? 0),
        v.id === active?.id ? '(当前)' : '',
      ]),
    ),
  );
  return EXIT_OK;
}
