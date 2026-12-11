/**
 * 最近使用的知识库（recency）——localStorage 偏好 + 轻量外部 store。
 *
 * 记录格式 [{ id, lastUsed }] 是纯数组（与桌面端同一格式）；新旧序只看位置
 * （最前 = 最近），lastUsed 只是记录值、不参与排序。存储与时钟全部走
 * createVaultRecency 的可注入
 * 依赖，应用单例把 read/write 接到 localStorage（不可用时退化为纯内存，本窗口内
 * 仍生效）。多窗口共享同一 localStorage，靠 `storage` 事件失效本模块缓存并通知
 * 订阅者——先例：vaultSwitchWindow.ts。
 *
 * useSyncExternalStore 要求 getSnapshot 在内容不变时返回同一个引用，所以
 * recentVaultIds() 返回模块级缓存数组，只在内容真正变化时才换引用。
 */

import { useSyncExternalStore } from 'react';
import { vaultStore } from './vaultStore.ts';

export const VAULT_RECENCY_STORAGE_KEY = 'molio.vaultRecency';

/** 上限淘汰最旧的，防止 localStorage 无限膨胀。 */
export const VAULT_RECENCY_LIMIT = 50;

export interface VaultRecencyEntry {
  id: string;
  lastUsed: number;
}

export interface VaultRecency {
  touch(id: string): void;
  /** 最近在前。 */
  list(): VaultRecencyEntry[];
}

export interface VaultRecencyDeps {
  read?: () => unknown;
  write?: (entries: VaultRecencyEntry[]) => void;
  now?: () => number;
  limit?: number;
}

/** 只保留「id 是字符串、lastUsed 是有限数」的元素；其余（垃圾 / 旧版本格式）丢弃。 */
function sanitizeEntries(raw: unknown): VaultRecencyEntry[] {
  if (!Array.isArray(raw)) return [];
  const out: VaultRecencyEntry[] = [];
  for (const e of raw) {
    if (
      e !== null && typeof e === 'object'
      && typeof (e as VaultRecencyEntry).id === 'string'
      && typeof (e as VaultRecencyEntry).lastUsed === 'number'
      && Number.isFinite((e as VaultRecencyEntry).lastUsed)
    ) {
      out.push({ id: (e as VaultRecencyEntry).id, lastUsed: (e as VaultRecencyEntry).lastUsed });
    }
  }
  return out;
}

/**
 * Map<id, lastUsed>，Map 插入序 = 从旧到新（重插即挪到末尾 = 最新）。
 * touch 覆盖时间戳、淘汰超出 limit 的最旧项（Map 首个 key），然后 write(list())。
 * list() 反转成「最近在前」。read 抛错当空、垃圾元素逐条忽略；write 抛错吞掉
 * （配额满等不该打断切换库的主流程）。
 */
export function createVaultRecency(deps: VaultRecencyDeps = {}): VaultRecency {
  const now = deps.now ?? (() => Date.now());
  const limit = deps.limit ?? VAULT_RECENCY_LIMIT;
  const read = deps.read;
  const write = deps.write;

  const entries = new Map<string, number>();

  let initial: VaultRecencyEntry[] = [];
  if (read) {
    try {
      initial = sanitizeEntries(read());
    } catch {
      initial = [];
    }
  }
  // 读入的数组是「最近在前」，倒序插入让 Map 内部保持从旧到新，
  // round-trip（写出的 JSON 再读回）不反转新旧序。
  for (let i = initial.length - 1; i >= 0; i--) {
    const e = initial[i];
    if (e) entries.set(e.id, e.lastUsed);
  }

  function list(): VaultRecencyEntry[] {
    return [...entries].reverse().map(([id, lastUsed]) => ({ id, lastUsed }));
  }

  return {
    touch(id: string): void {
      entries.delete(id); // 重新插入 = 挪到最新
      entries.set(id, now());
      while (entries.size > limit) {
        const oldest = entries.keys().next().value;
        if (oldest === undefined) break;
        entries.delete(oldest);
      }
      if (write) {
        try {
          write(list());
        } catch { /* 写失败：内存态保底 */ }
      }
    },
    list,
  };
}

// —— 应用单例 ——

function makeSingleton(): VaultRecency {
  return createVaultRecency({
    read: () => {
      const raw = localStorage.getItem(VAULT_RECENCY_STORAGE_KEY);
      return raw ? JSON.parse(raw) : [];
    },
    write: (entries) => {
      localStorage.setItem(VAULT_RECENCY_STORAGE_KEY, JSON.stringify(entries));
    },
  });
}
let singleton = makeSingleton();
// read/write 本体抛错由 createVaultRecency 兜住（localStorage 不可用 / JSON 坏 /
// 配额满）→ 退化为只在内存里记。

const listeners = new Set<() => void>();
let cachedIds: string[] = [];

function idsEqual(a: string[], b: string[]): boolean {
  return a.length === b.length && a.every((v, i) => v === b[i]);
}

/** 从单例重建缓存；内容不变时保留旧数组引用（useSyncExternalStore 的要求）。 */
function refreshCache(): void {
  const ids = singleton.list().map((e) => e.id);
  if (!idsEqual(ids, cachedIds)) cachedIds = ids;
}
refreshCache();

function notify(): void {
  for (const l of listeners) l();
}

/** 记一次「最近使用」。 */
export function touchVaultRecency(id: string): void {
  singleton.touch(id);
  refreshCache();
  notify();
}

/** 最近使用的 vault id（最近在前）。缓存引用稳定，可直接喂 useSyncExternalStore。 */
export function recentVaultIds(): string[] {
  return cachedIds;
}

export function subscribeVaultRecency(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

/** 另一个窗口写了「最近使用」→ 重新读存储并通知订阅者（只认自己的 key）。
 *  单例的内存态只在构造时读一次存储，这里重建实例才能读到别的窗口的写入；
 *  平时 touch 不重建——写失败时内存态保底（只在内存里记）不丢。 */
function onStorageEvent(ev: Event): void {
  if ((ev as Event & { key?: string | null }).key !== VAULT_RECENCY_STORAGE_KEY) return;
  singleton = makeSingleton();
  refreshCache();
  notify();
}

if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
  try {
    window.addEventListener('storage', onStorageEvent);
  } catch { /* 非 DOM 环境（node:test stub 等）忽略 */ }
}

let installed = false;

/** 幂等安装：先记当前活动库，再跟随后续变化（活动库清空不记）。 */
export function installVaultRecency(): void {
  if (installed) return;
  installed = true;
  const current = vaultStore.getActiveVaultId();
  if (current) touchVaultRecency(current);
  vaultStore.subscribe(() => {
    const id = vaultStore.getActiveVaultId();
    if (id) touchVaultRecency(id);
  });
}

/** Subscribe to 最近使用的 vault id 列表（内容不变不重渲染）。 */
export function useRecentVaultIds(): string[] {
  return useSyncExternalStore(
    subscribeVaultRecency,
    recentVaultIds,
    recentVaultIds,
  );
}
