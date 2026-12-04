/**
 * molio kb search <关键词> — 知识库全文搜索（daemon 侧 snippet ±30 字符）。
 * 支持 --all 跨全部知识库联合检索，结果携带所属库信息，便于多库按需查资料。
 */
import { CliError } from '../errors.js';
import { EXIT_OK, EXIT_USAGE } from '../exit-codes.js';
import { errLog, out, outJson } from '../output.js';
import { resolveVault } from '../vault-resolver.js';
import type { CmdContext } from './types.js';

export interface CrossVaultSearchHit {
  vaultId: string;
  vaultName: string;
  filePath: string;
  fileName: string;
  snippet: string;
}

export async function kbSearchCmd(
  ctx: CmdContext,
  opts: { vault?: string; all?: boolean; limit?: number; query: string },
): Promise<number> {
  if (opts.all && opts.vault) {
    throw new CliError(EXIT_USAGE, '--all 与 --vault 不能同时使用');
  }

  if (opts.all) {
    const vaults = await ctx.client.listVaults({ minimal: true });
    if (vaults.length === 0) {
      if (ctx.json) {
        outJson({
          scope: 'all',
          query: opts.query,
          vaultsSearched: [],
          results: [],
          truncated: false,
        });
      } else {
        errLog('当前没有任何知识库');
      }
      return EXIT_OK;
    }

    const perVaultLimit = opts.limit ?? 20;
    const perVault = await Promise.all(
      vaults.map(async (v) => {
        const res = await ctx.client.search(v.id, opts.query, perVaultLimit);
        return { vault: v, res };
      }),
    );

    const allHits: CrossVaultSearchHit[] = [];
    let truncated = false;
    for (const { vault, res } of perVault) {
      if (res.truncated) truncated = true;
      for (const r of res.results) {
        allHits.push({
          vaultId: vault.id,
          vaultName: vault.name,
          filePath: r.filePath,
          fileName: r.fileName,
          snippet: r.snippet,
        });
      }
    }

    const finalLimit = opts.limit ?? 50;
    const results = allHits.slice(0, finalLimit);
    if (allHits.length > finalLimit) truncated = true;

    if (ctx.json) {
      outJson({
        scope: 'all',
        query: opts.query,
        vaultsSearched: vaults.map((v) => ({ id: v.id, name: v.name })),
        results,
        truncated,
      });
      return EXIT_OK;
    }
    if (results.length === 0) {
      errLog(`全部 ${vaults.length} 个知识库中均未找到「${opts.query}」`);
      return EXIT_OK;
    }
    for (const r of results) {
      out(`[${r.vaultName}] ${r.filePath}: ${r.snippet}`);
    }
    if (truncated) {
      errLog('（结果已截断，可加 --limit 调整或用 --vault 缩小范围）');
    }
    return EXIT_OK;
  }

  const vault = await resolveVault(ctx.client, opts.vault);
  const { results, truncated } = await ctx.client.search(vault.id, opts.query, opts.limit);
  if (ctx.json) {
    outJson({ vault: { id: vault.id, name: vault.name }, query: opts.query, results, truncated });
    return EXIT_OK;
  }
  if (results.length === 0) {
    errLog(`知识库「${vault.name}」中未找到「${opts.query}」`);
    return EXIT_OK;
  }
  for (const r of results) {
    out(`${r.filePath}: ${r.snippet}`);
  }
  if (truncated) {
    errLog('（结果已截断，可加 --limit 调整，最大 100）');
  }
  return EXIT_OK;
}
