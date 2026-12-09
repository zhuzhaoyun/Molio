/**
 * molio kb append <relPath> — 向知识库文本文件末尾追加内容（不存在时默认自动创建）。
 * 相比全量覆盖，追加是 AI 沉淀碎片记录/日记/收件箱最安全的方式。
 */
import { CliError, DaemonError } from '../errors.js';
import {
  EXIT_FILE_NOT_FOUND,
  EXIT_FILE_TOO_LARGE,
  EXIT_OK,
  EXIT_USAGE,
} from '../exit-codes.js';
import { out, outJson } from '../output.js';
import { resolveWriteVault } from '../vault-resolver.js';
import { resolveTextInput } from './content-input.js';
import type { CmdContext } from './types.js';

function isBinaryContent(mimeType?: string, content?: string, size?: number): boolean {
  if (content && content.length > 0) return false;
  if (!size || size === 0) return false;
  if (!mimeType) return false;
  return !mimeType.startsWith('text/') && mimeType !== 'application/json';
}

function joinAppend(existing: string, addition: string, separator?: string): string {
  if (separator !== undefined) return `${existing}${separator}${addition}`;
  if (existing.length === 0) return addition;
  if (existing.endsWith('\n\n')) return `${existing}${addition}`;
  if (existing.endsWith('\n')) return `${existing}\n${addition}`;
  return `${existing}\n\n${addition}`;
}

export async function kbAppendCmd(
  ctx: CmdContext,
  opts: {
    vault?: string;
    relPath: string;
    content?: string;
    file?: string;
    separator?: string;
    noCreate?: boolean;
  },
): Promise<number> {
  const vault = await resolveWriteVault(ctx.client, opts.vault);
  const addition = await resolveTextInput({ content: opts.content, file: opts.file });

  let nextContent: string;
  let action: 'appended' | 'created';

  try {
    const existing = await ctx.client.readFile(vault.id, opts.relPath);
    if (existing.tooLarge) {
      throw new CliError(
        EXIT_FILE_TOO_LARGE,
        `目标文件过大，拒绝追加以免截断原文件：「${vault.name}」/${opts.relPath}`,
      );
    }
    if (existing.kind === 'mindmap') {
      throw new CliError(
        EXIT_USAGE,
        `目标是思维导图文件（.xmind 只读资产，请在 XMind 中编辑）：「${vault.name}」/${opts.relPath}`,
      );
    }
    if (isBinaryContent(existing.mimeType, existing.content, existing.size)) {
      throw new CliError(
        EXIT_USAGE,
        `目标文件是二进制文件（${existing.mimeType}），无法追加文本：「${vault.name}」/${opts.relPath}`,
      );
    }
    nextContent = joinAppend(existing.content, addition, opts.separator);
    action = 'appended';
  } catch (err) {
    if (err instanceof DaemonError && err.code === 'NOT_FOUND') {
      if (opts.noCreate) {
        throw new CliError(
          EXIT_FILE_NOT_FOUND,
          `文件不存在：「${vault.name}」/${opts.relPath}（已指定 --no-create）`,
        );
      }
      nextContent = addition;
      action = 'created';
    } else if (err instanceof DaemonError && err.code === 'FILE_TOO_LARGE') {
      throw new CliError(
        EXIT_FILE_TOO_LARGE,
        `目标文件过大，拒绝追加以免截断原文件：「${vault.name}」/${opts.relPath}`,
      );
    } else {
      throw err;
    }
  }

  await ctx.client.writeFile(vault.id, opts.relPath, nextContent);
  const appendedBytes = Buffer.byteLength(addition, 'utf-8');
  const totalBytes = Buffer.byteLength(nextContent, 'utf-8');

  if (ctx.json) {
    outJson({
      ok: true,
      action,
      vault: { id: vault.id, name: vault.name },
      path: opts.relPath,
      appendedBytes,
      totalBytes,
    });
    return EXIT_OK;
  }
  const verb = action === 'created' ? '创建并写入' : '追加到';
  out(`已${verb}「${vault.name}」: ${opts.relPath}（新增 ${appendedBytes} 字节，总计 ${totalBytes} 字节）`);
  return EXIT_OK;
}
