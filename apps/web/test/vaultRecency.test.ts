import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
const eq = assert.deepStrictEqual;

const core = await import('../src/stores/vaultRecency.ts');

describe('createVaultRecency（存储与时钟注入）', () => {
  it('最近在前；重复 touch 覆盖并提前', () => {
    let now = 1000;
    const rec = core.createVaultRecency({ now: () => now });
    rec.touch('a'); now += 1; rec.touch('b'); now += 1; rec.touch('a');
    eq(rec.list(), [{ id: 'a', lastUsed: 1002 }, { id: 'b', lastUsed: 1001 }]);
  });
  it('超过上限淘汰最旧的', () => {
    let now = 0;
    const rec = core.createVaultRecency({ now: () => (now += 1), limit: 2 });
    rec.touch('a'); rec.touch('b'); rec.touch('c');
    eq(rec.list().map((e) => e.id), ['c', 'b']);
  });
  it('读入时忽略垃圾；读抛错当空；写抛错不冒泡', () => {
    eq(core.createVaultRecency({ read: () => [{ id: 'ok', lastUsed: 5 }, { id: 1 }, null, 'x'] }).list(), [{ id: 'ok', lastUsed: 5 }]);
    eq(core.createVaultRecency({ read: () => { throw new Error('denied'); } }).list(), []);
    const badWrite = core.createVaultRecency({ write: () => { throw new Error('quota'); } });
    assert.doesNotThrow(() => badWrite.touch('a'));
  });
  it('写入纯数组，格式与桌面端一致', () => {
    let written: unknown;
    core.createVaultRecency({ write: (e) => { written = e; }, now: () => 42 }).touch('a');
    eq(written, [{ id: 'a', lastUsed: 42 }]);
  });
});

// —— 应用单例。stub 先就位，再用带查询串的动态 import 拿全新实例（Node 把查询串不同的当作不同模块）。——
const backing = new Map<string, string>();
let writes = 0; // 只数「最近使用」这个 key 的写入，活动库自己的持久化不算
(globalThis as Record<string, unknown>).localStorage = {
  getItem: (k: string) => backing.get(k) ?? null,
  setItem: (k: string, val: string) => { if (k === core.VAULT_RECENCY_STORAGE_KEY) writes += 1; backing.set(k, val); },
  removeItem: (k: string) => { backing.delete(k); },
};
const win = new EventTarget();
(globalThis as Record<string, unknown>).window = win;
const { vaultStore, __setActiveVaultSyncer } = await import('../src/stores/vaultStore.ts');
__setActiveVaultSyncer(async () => {});

describe('应用单例与 installVaultRecency', () => {
  it('活动库每变一次记一次；重复 install 不重复记；清空不记', async () => {
    const mod = await import('../src/stores/vaultRecency.ts?install');
    mod.installVaultRecency();
    mod.installVaultRecency();
    const before = writes;
    vaultStore.setActiveVaultId('v1');
    assert.strictEqual(writes, before + 1);
    vaultStore.setActiveVaultId('v1');
    assert.strictEqual(writes, before + 1);
    vaultStore.setActiveVaultId('v2');
    vaultStore.setActiveVaultId(null);
    eq(mod.recentVaultIds(), ['v2', 'v1']);
  });

  it('install 时把当前活动库记进去', async () => {
    vaultStore.setActiveVaultId(null);
    const mod = await import('../src/stores/vaultRecency.ts?initial');
    vaultStore.setActiveVaultId('v4');
    mod.installVaultRecency();
    assert.strictEqual(mod.recentVaultIds()[0], 'v4');
  });

  it('订阅者收到通知；别的窗口写入后读到新值', async () => {
    const mod = await import('../src/stores/vaultRecency.ts?sub');
    let notified = 0;
    const off = mod.subscribeVaultRecency(() => { notified += 1; });
    mod.touchVaultRecency('mine');
    assert.strictEqual(mod.recentVaultIds()[0], 'mine');
    assert.strictEqual(notified, 1);
    backing.set(core.VAULT_RECENCY_STORAGE_KEY, JSON.stringify([{ id: 'other', lastUsed: 9 }]));
    const ev = new Event('storage') as Event & { key: string };
    ev.key = core.VAULT_RECENCY_STORAGE_KEY;
    win.dispatchEvent(ev);
    eq(mod.recentVaultIds(), ['other']);
    assert.strictEqual(notified, 2);
    off();
  });
});
