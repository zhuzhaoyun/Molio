/**
 * molio kb import <localPath...> — 将本地文件（Markdown/PDF/图片等）导入知识库。
 * 复用 daemon POST /api/knowledge/vaults/:id/import（自动校验格式/受保护目录并即时入索引）。
 */
import { readFileSync, statSync } from 'node:fs';
import { basename } from 'node:path';
import type { ImportFileInput } from '../daemon-client.js';
import { CliError } from '../errors.js';
import { EXIT_FILE_NOT_FOUND, EXIT_OK, EXIT_USAGE } from '../exit-codes.js';
import { errLog, out, outJson } from '../output.js';
import { resolveWriteVault } from '../vault-resolver.js';
import type { CmdContext } from './types.js';

type ConflictPolicy = 'skip' | 'replace' | 'rename';

function parseConflict(raw?: string): ConflictPolicy {
  if (raw === undefined) return 'rename';
  if (raw === 'skip' || raw === 'replace' || raw === 'rename') return raw;
  throw new CliError(EXIT_USAGE, `--conflict 只能是 skip、replace 或 rename，收到: ${raw}`);
}

export async function kbImportCmd(
  ctx: CmdContext,
  opts: {
    vault?: string;
    dir?: string;
    conflict?: string;
    localPaths: string[];
  },
): Promise<number> {
  const conflict = parseConflict(opts.conflict);
  const vault = await resolveWriteVault(ctx.client, opts.vault);

  const files: ImportFileInput[] = [];
  for (const localPath of opts.localPaths) {
    let st;
    try {
      st = statSync(localPath);
    } catch {
      throw new CliError(EXIT_FILE_NOT_FOUND, `本地文件不存在: ${localPath}`);
    }
    if (st.isDirectory()) {
      throw new CliError(EXIT_USAGE, `暂不支持直接导入目录，请传入文件路径: ${localPath}`);
    }
    files.push({
      name: basename(localPath),
      content: readFileSync(localPath),
    });
  }

  const result = await ctx.client.importFiles(vault.id, files, {
    targetDir: opts.dir,
    conflict,
  });

  if (ctx.json) {
    outJson({
      vault: { id: vault.id, name: vault.name },
      targetDir: opts.dir ?? '',
      conflict,
      ...result,
    });
    return EXIT_OK;
  }

  for (const p of result.imported) {
    out(`已导入「${vault.name}」: ${p}`);
  }
  for (const r of result.renamed) {
    out(`已重命名导入「${vault.name}」: ${r.from} → ${r.to}`);
  }
  for (const s of result.skipped) {
    errLog(`已跳过（同名冲突）: ${s}`);
  }
  for (const e of result.errors) {
    errLog(`导入失败 ${e.file}: ${e.reason}`);
  }
  return EXIT_OK;
}
