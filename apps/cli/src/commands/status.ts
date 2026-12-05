/**
 * molio status — daemon 健康 + 当前知识库。
 * 当本机 Molio 桌面端未启动但 `~/.molio` 已存在时，输出本地离线直连可用状态并退出 0。
 */
import { DaemonError } from '../errors.js';
import { EXIT_OK } from '../exit-codes.js';
import { out, outJson } from '../output.js';
import type { CmdContext } from './types.js';

export async function statusCmd(ctx: CmdContext): Promise<number> {
  try {
    const health = await ctx.client.health();
    const { vault } = await ctx.client.getActiveVault();
    if (ctx.json) {
      outJson({ daemon: health, mode: 'daemon', activeVault: vault });
      return EXIT_OK;
    }
    out(`daemon: ${health.status} v${health.version} (uptime ${health.uptime}s, 活跃 run ${health.activeRuns})`);
    out(
      vault
        ? `当前知识库: ${vault.name} (${vault.id})`
        : '当前知识库: （无 — 请在 Molio 中打开一个知识库）',
    );
    return EXIT_OK;
  } catch (err) {
    if (
      err instanceof DaemonError &&
      err.code === 'DAEMON_UNREACHABLE' &&
      ctx.client.canUseOfflineFallback()
    ) {
      const { vault } = await ctx.client.getActiveVault();
      if (ctx.json) {
        outJson({
          daemon: { status: 'offline', version: 'local-direct', activeRuns: 0, uptime: 0 },
          mode: 'local-direct',
          activeVault: vault,
        });
        return EXIT_OK;
      }
      out('daemon: offline（本地直连模式已就绪 — 无需启动 Molio 即可检索与维护本地知识库）');
      out(
        vault
          ? `当前知识库: ${vault.name} (${vault.id})`
          : '当前知识库: （未选中默认库 — 可用 molio kb vaults 查看全部本地库）',
      );
      return EXIT_OK;
    }
    throw err;
  }
}
