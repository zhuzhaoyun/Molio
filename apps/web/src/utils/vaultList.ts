/**
 * Vault 列表纯函数：排序、搜索、文件夹提示（vault switcher 用）。
 * 无 React/DOM 依赖，UI 与测试共用。
 */

/** 库数量超过该阈值才启用搜索框 */
export const VAULT_LIST_SEARCH_THRESHOLD = 12;

/** 「最近使用」一段最多展示的库数 */
export const RECENT_VAULTS_SHOWN = 5;

const collator = new Intl.Collator('zh-Hans-CN', { numeric: true, sensitivity: 'base' });

/** 拉丁字母或数字开头的名字排前面，其余（中文等）排后面 */
const LATIN_OR_DIGIT_START = /^[0-9a-z]/i;

export function sortVaultsByName<T extends { name: string }>(vaults: readonly T[]): T[] {
  return [...vaults].sort((a, b) => {
    const an = a.name ?? '';
    const bn = b.name ?? '';
    const ga = LATIN_OR_DIGIT_START.test(an) ? 0 : 1;
    const gb = LATIN_OR_DIGIT_START.test(bn) ? 0 : 1;
    if (ga !== gb) return ga - gb;
    return collator.compare(an, bn);
  });
}

export function searchVaults<T extends { name: string; path?: string }>(vaults: readonly T[], query: string): T[] {
  const q = query.trim().toLowerCase();
  if (!q) return [];
  const tiers: T[][] = [[], [], []];
  for (const item of vaults) {
    const name = (item.name ?? '').toLowerCase();
    const path = (item.path ?? '').toLowerCase();
    const tier = name.startsWith(q) ? 0 : name.includes(q) ? 1 : path.includes(q) ? 2 : -1;
    if (tier >= 0) tiers[tier].push(item);
  }
  return [...sortVaultsByName(tiers[0]), ...sortVaultsByName(tiers[1]), ...sortVaultsByName(tiers[2])];
}

/** 取路径上一级目录名（POSIX / Windows 都认），没有就返回空串 */
export function vaultFolderHint(vaultPath: string | undefined | null): string {
  if (!vaultPath) return '';
  const segments = vaultPath.split(/[\\/]/).filter((s) => s.length > 0);
  return segments.length > 1 ? segments[segments.length - 2] : '';
}

/**
 * 「最近使用」一段要展示的库：按 recentIds（最近在前）的顺序取与 vaults 的交集，
 * 最多 RECENT_VAULTS_SHOWN 个，recentIds 里已不存在的库跳过。
 * 交集不足 2 个时返回空数组——只剩一条记录时单独开一段是冗余（它就是全列表第一行）。
 */
export function pickRecentVaults<T extends { id: string }>(vaults: readonly T[], recentIds: readonly string[]): T[] {
  const byId = new Map(vaults.map((v) => [v.id, v]));
  const out: T[] = [];
  for (const id of recentIds) {
    const vault = byId.get(id);
    if (vault && !out.includes(vault)) {
      out.push(vault);
      if (out.length === RECENT_VAULTS_SHOWN) break;
    }
  }
  return out.length >= 2 ? out : [];
}
