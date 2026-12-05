/**
 * Vault 解析与多库路由：
 *
 * 读取操作（resolveVault）：
 *   1. 显式 --vault <id|名称>
 *   2. 环境变量 MOLIO_VAULT
 *   3. 当前目录及祖先目录的 .molio.json（vault / defaultVault）
 *   4. 当前工作目录 cwd 位于某个已注册 vault 路径内
 *   5. daemon 的 active-vault
 *
 * 写入操作（resolveWriteVault）：
 *   1~4 同上；
 *   5. 全机仅有 1 个知识库时自动选中；
 *   6. 多库且无显式指定/绑定时，**绝不隐式回退 active-vault**——抛出
 *      EXIT_VAULT_NOT_FOUND 并在错误消息中列出全部候选库画像（id/名称/描述/一级目录），
 *      倒逼外部 agent（如 Codex）做显式选库或询问用户。
 *
 * ⚠️ 返回的 Vault.path 用作 POST /api/runs 的 cwd —— daemon 的
 * getVaultByPath 是 SQL 精确匹配，绝不能用用户手输的路径替代。
 */
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import type { Vault } from '@molio/contracts';
import type { DaemonClient } from './daemon-client.js';
import { CliError } from './errors.js';
import { EXIT_USAGE, EXIT_VAULT_NOT_FOUND } from './exit-codes.js';

export interface VaultProfile extends Vault {
  topDirs: string[];
  /** 该库是否已构建分层 Wiki（存在 wiki/INDEX.md 或顶级 wiki 目录）。 */
  hasWiki: boolean;
  /** 本机可直接读取的内置 Wiki 技能目录（.agents/skills 优先，其次 .claude/skills；远程库为 null）。 */
  skillsDir: string | null;
}

export interface ProjectVaultBinding {
  vault: string;
  source: string;
}

/** 向上查找 .molio.json 中的默认库绑定（vault 或 defaultVault）。 */
export function findProjectVaultConfig(cwd: string = process.cwd()): ProjectVaultBinding | null {
  let dir = resolve(cwd);
  for (;;) {
    const candidate = join(dir, '.molio.json');
    if (existsSync(candidate)) {
      try {
        const raw = JSON.parse(readFileSync(candidate, 'utf-8')) as {
          vault?: unknown;
          defaultVault?: unknown;
        };
        const value =
          typeof raw.vault === 'string' && raw.vault.trim()
            ? raw.vault.trim()
            : typeof raw.defaultVault === 'string' && raw.defaultVault.trim()
              ? raw.defaultVault.trim()
              : null;
        if (value) return { vault: value, source: candidate };
      } catch {
        // 配置文件格式错误时静默跳过，避免阻断正常 CLI 调用
      }
    }
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return null;
}

function normalizePathForMatch(p: string): string {
  const resolved = resolve(p).replace(/\\/g, '/').replace(/\/+$/, '');
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

/** 如果 cwd 在某个已注册 vault 的目录树内，返回最深匹配的 vault。 */
export function matchVaultByCwd(vaults: Vault[], cwd: string = process.cwd()): Vault | null {
  const normCwd = normalizePathForMatch(cwd);
  let best: Vault | null = null;
  let bestLen = -1;
  for (const v of vaults) {
    if (!v.path) continue;
    const normVault = normalizePathForMatch(v.path);
    if (normCwd === normVault || normCwd.startsWith(`${normVault}/`)) {
      if (normVault.length > bestLen) {
        best = v;
        bestLen = normVault.length;
      }
    }
  }
  return best;
}

function matchVaultArg(vaults: Vault[], arg: string, sourceHint?: string): Vault {
  const trimmed = arg.trim();
  const byId = vaults.filter((v) => v.id === trimmed);
  if (byId.length === 1) return byId[0]!;

  const lower = trimmed.toLowerCase();
  const byName = vaults.filter((v) => v.name.toLowerCase() === lower);
  if (byName.length === 1) return byName[0]!;
  if (byName.length > 1) {
    const list = byName.map((v) => `  ${v.id}  ${v.name}`).join('\n');
    throw new CliError(
      EXIT_VAULT_NOT_FOUND,
      `知识库名称「${trimmed}」有多个匹配，请用 --vault <id> 指定：\n${list}`,
    );
  }
  const available = vaults.length
    ? vaults.map((v) => `  ${v.id}  ${v.name}`).join('\n')
    : '  （当前没有任何知识库）';
  const from = sourceHint ? `（来自 ${sourceHint}）` : '';
  throw new CliError(
    EXIT_VAULT_NOT_FOUND,
    `未找到知识库「${trimmed}」${from}。可用知识库：\n${available}`,
  );
}

/** 拉取知识库一级目录（尽力而为，老版本 daemon 或单库异常时不阻断）。 */
export async function fetchVaultTopDirsSafe(client: DaemonClient, vaultId: string): Promise<string[]> {
  try {
    return await client.getTopDirs(vaultId);
  } catch {
    return [];
  }
}

function detectLocalVaultWiki(
  vaultPath: string,
  topDirs: string[],
): { hasWiki: boolean; skillsDir: string | null } {
  if (!vaultPath) {
    return { hasWiki: topDirs.includes('wiki'), skillsDir: null };
  }
  const hasLocalIndex = existsSync(join(vaultPath, 'wiki', 'INDEX.md'));
  const agentsSkills = join(vaultPath, '.agents', 'skills');
  const claudeSkills = join(vaultPath, '.claude', 'skills');
  const skillsDir = existsSync(join(agentsSkills, 'wiki-query', 'SKILL.md'))
    ? agentsSkills
    : existsSync(join(claudeSkills, 'wiki-query', 'SKILL.md'))
      ? claudeSkills
      : null;
  return {
    hasWiki: hasLocalIndex || topDirs.includes('wiki'),
    skillsDir,
  };
}

/** 为全部知识库补齐一级目录与本地 Wiki 技能目录画像，供 kb vaults 与路由选库共用。 */
export async function enrichVaultProfiles(
  client: DaemonClient,
  vaults: Vault[],
): Promise<VaultProfile[]> {
  return Promise.all(
    vaults.map(async (v) => {
      const topDirs = await fetchVaultTopDirsSafe(client, v.id);
      const { hasWiki, skillsDir } = detectLocalVaultWiki(v.path, topDirs);
      return {
        ...v,
        topDirs,
        hasWiki,
        skillsDir,
      };
    }),
  );
}

function resolveImplicitBinding(cwd?: string): ProjectVaultBinding | null {
  const envVault = process.env['MOLIO_VAULT']?.trim();
  if (envVault) return { vault: envVault, source: 'MOLIO_VAULT' };
  return findProjectVaultConfig(cwd);
}

/** 读取类命令的 vault 解析（允许回退到 daemon active-vault）。 */
export async function resolveVault(
  client: DaemonClient,
  vaultArg?: string,
  opts?: { cwd?: string },
): Promise<Vault> {
  if (vaultArg !== undefined && vaultArg.trim() !== '') {
    const vaults = await client.listVaults({ minimal: true });
    return matchVaultArg(vaults, vaultArg);
  }

  const binding = resolveImplicitBinding(opts?.cwd);
  if (binding) {
    const vaults = await client.listVaults({ minimal: true });
    return matchVaultArg(vaults, binding.vault, binding.source);
  }

  const cwd = opts?.cwd ?? process.cwd();
  const vaults = await client.listVaults({ minimal: true });
  const byCwd = matchVaultByCwd(vaults, cwd);
  if (byCwd) return byCwd;

  const { vault } = await client.getActiveVault({ minimal: true });
  if (!vault) {
    throw new CliError(
      EXIT_VAULT_NOT_FOUND,
      '未指定知识库，且 Molio 当前没有打开的知识库。请在 Molio 中选择一个知识库，或用 --vault <id|名称> 指定',
    );
  }
  return vault;
}

/**
 * 写入类命令的严格 vault 解析：
 * 禁止隐式回退 active-vault，避免多库时误把内容写入上次随手点开的库。
 */
export async function resolveWriteVault(
  client: DaemonClient,
  vaultArg?: string,
  opts?: { cwd?: string },
): Promise<Vault> {
  const vaults = await client.listVaults({ minimal: true });

  if (vaultArg !== undefined && vaultArg.trim() !== '') {
    return matchVaultArg(vaults, vaultArg);
  }

  const binding = resolveImplicitBinding(opts?.cwd);
  if (binding) {
    return matchVaultArg(vaults, binding.vault, binding.source);
  }

  const byCwd = matchVaultByCwd(vaults, opts?.cwd ?? process.cwd());
  if (byCwd) return byCwd;

  if (vaults.length === 1) return vaults[0]!;

  if (vaults.length === 0) {
    throw new CliError(
      EXIT_VAULT_NOT_FOUND,
      '当前没有任何知识库，请先在 Molio 中创建知识库后再写入',
    );
  }

  const profiles = await enrichVaultProfiles(client, vaults);
  const lines = profiles.map((v) => {
    const desc = v.description ? ` — ${v.description}` : '';
    const dirs = v.topDirs.length > 0 ? ` [目录: ${v.topDirs.slice(0, 6).join(', ')}]` : '';
    return `  ${v.id}  ${v.name}${desc}${dirs}`;
  });
  throw new CliError(
    EXIT_VAULT_NOT_FOUND,
    `存在多个知识库，写入操作必须显式指定目标库（防误写）。请通过 --vault <id|名称>、环境变量 MOLIO_VAULT 或项目 .molio.json 指定：\n${lines.join('\n')}`,
  );
}

/**
 * ask 的 agentId 选择：显式 --agent 优先（校验存在性，不校验可用性——
 * daemon 会在 run 失败时给出真因）；否则取第一个 available 的 runtime。
 */
export async function resolveAgentId(
  client: DaemonClient,
  agentArg?: string,
): Promise<string> {
  if (agentArg !== undefined && agentArg.trim() !== '') return agentArg.trim();
  const agents = await client.listAgents();
  const available = agents.find((a) => a.available);
  if (!available) {
    throw new CliError(
      EXIT_USAGE,
      '本机没有检测到可用的 AI runtime（Claude Code / Codex 等）。请在 Molio 桌面版的「运行时」页安装后重试，或用 --agent <id> 指定',
    );
  }
  return available.id;
}
