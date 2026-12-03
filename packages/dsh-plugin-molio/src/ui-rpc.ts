import type { Context } from '@deepseek-ai/cordis';
import type { Vault } from '@molio/contracts';
import { realpathSync } from 'node:fs';
import { isAbsolute, join, relative, sep } from 'node:path';
import { DaemonClient } from './daemon-client.js';

/** 尽力而为的 realpath：路径不存在（如 #447 的失效库）时原样返回，不抛错。 */
export function safeRealpath(p: string): string {
  try {
    return realpathSync(p);
  } catch {
    return p;
  }
}

/** cwd 命中的 vault 及两侧 realpath 归一后的路径（供后续 relative 计算复用）。 */
export interface ContainedLocation {
  vault: Vault;
  /** 归一后的 vault.path */
  realVaultPath: string;
  /** 归一后的 cwd */
  realCwd: string;
}

/**
 * 按 cwd 推断所属 vault。比较前两侧都做 safeRealpath 归一：
 * macOS 的 /var 是 /private/var 的符号链接——目录选择器注册的 vault.path 保留
 * as-given 形式（daemon 约定不 realpath），而 DSH 资源系统给预览的 absolutePath
 * 是 realpath 形式，裸字符串前缀比对会把库内文件误判为「不在任何库」，
 * 双链跳转报「请先在文件入库菜单中选择知识库」；location 的 file 计算同理会
 * 产出 ..%2F.. 连环相对路径让 daemon resolve 404（2026-12-03 DSH 真机回归实锤）。
 * 嵌套库取 path 最长者；归一失败（realpath 抛错）按原样字符串比对兜底。
 */
export function resolveContainingVault(
  vaults: Vault[],
  cwd: string,
  realpath: (p: string) => string = safeRealpath,
): ContainedLocation | undefined {
  if (!cwd) return undefined;
  const normalize = (p: string): string => {
    try {
      return realpath(p);
    } catch {
      return p;
    }
  };
  const realCwd = normalize(cwd);
  const hit = vaults
    .map(v => ({ vault: v, realVaultPath: normalize(v.path) }))
    .filter(({ realVaultPath }) => {
      const rel = relative(realVaultPath, realCwd);
      return rel !== '..' && !rel.startsWith('..' + sep) && !isAbsolute(rel);
    })
    .sort((a, b) => b.vault.path.length - a.vault.path.length)[0];
  return hit && { ...hit, realCwd };
}

interface ConnectionRoutes {
  fetch: { register(route: {
    path: string; methods: string[]; requestBody: 'buffered';
    fetch(request: Request): Promise<Response>;
  }): void };
}

export function registerInterface(ctx: Context, endpoint: () => Promise<string>) {
  ctx.inject(['connection' as never, 'webServer' as never], scope => {
    const connection = scope.get('connection' as never) as unknown as ConnectionRoutes;
    connection.fetch.register({ path: '/api/molio', methods: ['POST'], requestBody: 'buffered', async fetch(request) {
      try {
        const { method, payload = {} } = await request.json() as { method?: string; payload?: Record<string, unknown> };
        const signal = request.signal;
        const origin = await endpoint();
        if (method === 'endpoint') return Response.json({ value: origin });
        const client = new DaemonClient(origin);
        const vaults = await client.listVaults(signal, { minimal: true });
        const cwd = typeof payload.cwd === 'string' ? payload.cwd : '';
        const containing = resolveContainingVault(vaults, cwd);
        if (method === 'targets') return Response.json({ value: { vaults, inferred: containing?.vault.id ?? false } });
        if (method === 'location') {
          const value = containing
            ? { vault: containing.vault.id, file: relative(containing.realVaultPath, containing.realCwd).split(sep).join('/') }
            : null;
          return Response.json({ value });
        }
        if (method !== 'resolve') throw new Error('未知操作');
        const vault = typeof payload.vaultId === 'string' ? vaults.find(v => v.id === payload.vaultId) : containing?.vault;
        if (!vault) throw new Error('请先在文件入库菜单中选择知识库');
        if (typeof payload.page !== 'string' || !payload.page.trim()) throw new Error('缺少笔记名称');
        const page = payload.page.split('/').map(encodeURIComponent).join('/');
        const res = await fetch(origin + '/api/knowledge/vaults/' + encodeURIComponent(vault.id) + '/resolve/' + page, { signal });
        if (!res.ok) throw new Error('找不到笔记：' + payload.page);
        const { path } = await res.json() as { path: string };
        return Response.json({ value: join(vault.path, path) });
      } catch (error) {
        return Response.json({ error: error instanceof Error ? error.message : String(error) }, { status: 400 });
      }
    } });
  });
}
