/**
 * molio kb write <relPath> — 向知识库写入/新建文本文件（经 daemon 即时更新索引）。
 * 安全护栏：
 *   1. 多库时严禁隐式回退 active-vault（resolveWriteVault）；
 *   2. 目标文件已存在且未传 --overwrite → 退出码 EXIT_FILE_EXISTS(8)，防误覆盖。
 */
import { CliError, DaemonError } from '../errors.js';
import { EXIT_FILE_EXISTS, EXIT_OK } from '../exit-codes.js';
import { out, outJson } from '../output.js';
import { resolveWriteVault } from '../vault-resolver.js';
import { resolveTextInput } from './content-input.js';
import type { CmdContext } from './types.js';

export async function kbWriteCmd(
  ctx: CmdContext,
  opts: {
    vault?: string;
    relPath: string;
    content?: string;
    file?: string;
    overwrite?: boolean;
  },
): Promise<number> {
  const vault = await resolveWriteVault(ctx.client, opts.vault);
  const text = await resolveTextInput({ content: opts.content, file: opts.file });

  let action: 'created' | 'overwritten' = 'created';
  if (!opts.overwrite) {
    let exists = false;
    try {
      await ctx.client.readFile(vault.id, opts.relPath);
      exists = true;
    } catch (err) {
      if (err instanceof DaemonError && err.code === 'NOT_FOUND') {
        exists = false;
      } else if (err instanceof DaemonError && err.code === 'FILE_TOO_LARGE') {
        exists = true;
      } else {
        throw err;
      }
    }
    if (exists) {
      throw new CliError(
        EXIT_FILE_EXISTS,
        `文件已存在：「${vault.name}」/${opts.relPath}。如需覆盖请加 --overwrite，或改用 molio kb append 追加`,
      );
    }
  } else {
    action = 'overwritten';
  }

  await ctx.client.writeFile(vault.id, opts.relPath, text);
  const bytes = Buffer.byteLength(text, 'utf-8');

  if (ctx.json) {
    outJson({
      ok: true,
      action,
      vault: { id: vault.id, name: vault.name },
      path: opts.relPath,
      bytes,
    });
    return EXIT_OK;
  }
  out(`已写入「${vault.name}」: ${opts.relPath}（${bytes} 字节）`);
  return EXIT_OK;
}
