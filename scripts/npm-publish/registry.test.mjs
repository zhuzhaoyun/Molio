import assert from 'node:assert/strict';
import test from 'node:test';
import {
  AvailabilityTimeoutError,
  PublishRejectedError,
  SyncTriggerError,
  publishAndConfirm,
  syncMirror,
  waitForVersion,
} from './registry.mjs';
import { virtualClock } from './test-utils/clock.mjs';
import { PKG, startFakeRegistry } from './test-utils/fake-registry.mjs';

const VERSION = '0.2.6';
// 每 10 秒查一次、最多等 60 秒。下面所有期望值都按「第 0/10/…/60 秒各查一次」手算。
const INTERVAL = 10_000;
const TIMEOUT = 60_000;

async function setup(t) {
  const clock = virtualClock();
  const registry = await startFakeRegistry();
  t.after(registry.close);
  return {
    registry,
    clock,
    timing: { ...clock, timeoutMs: TIMEOUT, intervalMs: INTERVAL },
    versionGets: () => registry.state.requests.filter((r) => r.method === 'GET' && r.path === `/${PKG}/${VERSION}`),
  };
}

// ── waitForVersion ──────────────────────────────────────────────────────────

test('waitForVersion: resolves once the version and its tarball are both available', async (t) => {
  const { registry, clock, timing, versionGets } = await setup(t);
  registry.state.isVersionVisible = () => clock.now() >= 30_000;

  const result = await waitForVersion({
    ...timing,
    fetch,
    url: `${registry.url}/${PKG}/${VERSION}`,
    version: VERSION,
  });

  assert.deepEqual(result, { ok: true, waitedMs: 30_000, polls: 4 });
  assert.equal(versionGets().length, 4);
});

test('waitForVersion: keeps polling while the metadata is visible but the tarball is not', async (t) => {
  const { registry, clock, timing } = await setup(t);
  registry.state.isVersionVisible = () => true;
  registry.state.isTarballAvailable = () => clock.now() >= 25_000;

  const result = await waitForVersion({
    ...timing,
    fetch,
    url: `${registry.url}/${PKG}/${VERSION}`,
    version: VERSION,
  });

  assert.deepEqual(result, { ok: true, waitedMs: 30_000, polls: 4 });
});

test('waitForVersion: gives up after the timeout and stops hitting the registry', async (t) => {
  const { registry, timing, versionGets } = await setup(t);
  registry.state.isVersionVisible = () => false;

  const result = await waitForVersion({
    ...timing,
    fetch,
    url: `${registry.url}/${PKG}/${VERSION}`,
    version: VERSION,
  });

  assert.deepEqual(result, { ok: false, waitedMs: 60_000, polls: 7, lastStatus: 404 });
  assert.equal(versionGets().length, 7);
});

test('waitForVersion: does not accept a document that describes a different version', async (t) => {
  const { registry, timing } = await setup(t);
  registry.state.isVersionVisible = () => true;
  registry.state.servedVersion = '0.2.5';

  const result = await waitForVersion({
    ...timing,
    fetch,
    url: `${registry.url}/${PKG}/${VERSION}`,
    version: VERSION,
  });

  assert.equal(result.ok, false);
});

test(
  'waitForVersion: abandons a request that never answers instead of hanging on it',
  { timeout: 8_000 },
  async (t) => {
    const { registry, timing } = await setup(t);
    const hanging = `${registry.url}/_hang/${PKG}/${VERSION}`;

    const result = await waitForVersion({ ...timing, requestTimeoutMs: 300, fetch, url: hanging, version: VERSION });

    assert.equal(result.ok, false);
    assert.equal(result.polls, 7);
    assert.match(String(result.lastError?.name), /TimeoutError/);
  },
);

test('waitForVersion: a dropped connection counts as "not yet" and polling continues', async (t) => {
  const { registry, clock, timing } = await setup(t);
  registry.state.isVersionVisible = () => clock.now() >= 20_000;
  let attempts = 0;
  const flakyFetch = async (url, init) => {
    attempts += 1;
    if (attempts === 1) throw new TypeError('fetch failed');
    return fetch(url, init);
  };

  const result = await waitForVersion({
    ...timing,
    fetch: flakyFetch,
    url: `${registry.url}/${PKG}/${VERSION}`,
    version: VERSION,
  });

  assert.deepEqual(result, { ok: true, waitedMs: 20_000, polls: 3 });
});

// ── publishAndConfirm ───────────────────────────────────────────────────────

test('publishAndConfirm: publishes once, then confirms the version is available', async (t) => {
  const { registry, clock, timing } = await setup(t);
  registry.state.isVersionVisible = () => clock.now() >= 20_000;
  const publishTimes = [];

  const result = await publishAndConfirm({
    ...timing,
    fetch,
    registry: registry.url,
    name: PKG,
    version: VERSION,
    runPublish: async () => {
      publishTimes.push(clock.now());
      return { status: 0, output: '✅ Published package dsh-plugin-molio@0.2.6' };
    },
  });

  assert.deepEqual(result, { ok: true, outcome: 'published', waitedMs: 20_000 });
  // 上传发生在任何等待之前
  assert.deepEqual(publishTimes, [0]);
});

// 第 1、2 条是真实日志的逐字输出：2026-12-11 run 48732895649 第二次尝试的 409（npm 在扫描
// 期间把版本「暂存」，重复上传被拒），以及 2026-12-03 run 47102920196 第二次尝试里 pnpm 发现
// 版本已在 registry 上时的跳过提示（退出码 0）。
const PUBLISH_OUTCOMES = [
  [
    'npm still scanning the earlier upload (409 staged)',
    1,
    '[E409] 409 Conflict - PUT https://registry.npmjs.org/dsh-plugin-molio - Cannot publish over previously staged version "0.2.6".',
    'already-uploaded',
  ],
  [
    'the version is already published (403)',
    1,
    '[E403] 403 Forbidden - PUT https://registry.npmjs.org/dsh-plugin-molio - You cannot publish over the previously published versions.',
    'already-uploaded',
  ],
  ['pnpm finds the version already on the registry and skips', 0, 'There are no new packages that should be published', 'already-uploaded'],
  [
    'the token lacks access (403 without that wording)',
    1,
    '[E403] 403 Forbidden - PUT https://registry.npmjs.org/dsh-plugin-molio - token does not have access',
    'rejected',
  ],
  [
    'the token is invalid (401)',
    1,
    '[E401] 401 Unauthorized - PUT https://registry.npmjs.org/dsh-plugin-molio - Unauthorized',
    'rejected',
  ],
];

for (const [label, status, output, expected] of PUBLISH_OUTCOMES) {
  test(`publishAndConfirm: when ${label}, the run is ${expected}`, async (t) => {
    const { registry, clock, timing, versionGets } = await setup(t);
    registry.state.isVersionVisible = () => clock.now() >= 10_000;

    const run = () =>
      publishAndConfirm({
        ...timing,
        fetch,
        registry: registry.url,
        name: PKG,
        version: VERSION,
        runPublish: async () => ({ status, output }),
      });

    if (expected === 'rejected') {
      await assert.rejects(run, PublishRejectedError);
      // 真正的发布失败要立刻失败，不去等一个不存在的版本
      assert.equal(versionGets().length, 0);
    } else {
      const result = await run();
      assert.deepEqual(result, { ok: true, outcome: 'already-uploaded', waitedMs: 10_000 });
    }
  });
}

test('publishAndConfirm: never uploads again when the version does not become available in time', async (t) => {
  const { registry, timing } = await setup(t);
  registry.state.isVersionVisible = () => false;
  let uploads = 0;

  await assert.rejects(
    () =>
      publishAndConfirm({
        ...timing,
        fetch,
        registry: registry.url,
        name: PKG,
        version: VERSION,
        runPublish: async () => {
          uploads += 1;
          return { status: 0, output: '✅ Published package dsh-plugin-molio@0.2.6' };
        },
      }),
    AvailabilityTimeoutError,
  );

  // npm 会 409 拒绝重复上传，重发只会把「还没可见」变成「步骤失败」
  assert.equal(uploads, 1);
});

// ── syncMirror ──────────────────────────────────────────────────────────────

test('syncMirror: does not trigger a sync when the mirror already has the version', async (t) => {
  const { registry, timing } = await setup(t);
  registry.state.isVersionVisible = () => true;

  const result = await syncMirror({ ...timing, fetch, mirror: registry.url, name: PKG, version: VERSION });

  assert.deepEqual(result, { ok: true, triggered: false, waitedMs: 0, polls: 1 });
  assert.equal(registry.state.requests.some((r) => r.method === 'PUT'), false);
});

test('syncMirror: asks the mirror to sync, then waits for the version to appear', async (t) => {
  const { registry, clock, timing } = await setup(t);
  let syncAt = null;
  registry.state.onSync = () => {
    syncAt = clock.now();
  };
  registry.state.isVersionVisible = () => syncAt !== null && clock.now() >= syncAt + 20_000;

  const result = await syncMirror({ ...timing, fetch, mirror: registry.url, name: PKG, version: VERSION });

  assert.deepEqual(registry.state.requests[1], {
    method: 'PUT',
    path: `/${PKG}/sync`,
    search: '?sync_upstream=true&nodeps=true',
  });
  assert.deepEqual(result, { ok: true, triggered: true, waitedMs: 20_000, polls: 3 });
});

test('syncMirror: a rejected sync request fails instead of waiting for nothing', async (t) => {
  const { registry, timing, versionGets } = await setup(t);
  registry.state.syncStatus = 500;

  await assert.rejects(
    () => syncMirror({ ...timing, fetch, mirror: registry.url, name: PKG, version: VERSION }),
    SyncTriggerError,
  );
  assert.equal(versionGets().length, 1);
});

test('syncMirror: a trigger request that cannot be delivered is reported like a rejected one', async (t) => {
  const { registry, timing } = await setup(t);
  const undeliverableFetch = async (url, init) => {
    if (init?.method === 'PUT') throw new TypeError('fetch failed');
    return fetch(url, init);
  };

  await assert.rejects(
    () => syncMirror({ ...timing, fetch: undeliverableFetch, mirror: registry.url, name: PKG, version: VERSION }),
    SyncTriggerError,
  );
});

test('syncMirror: reports failure when the mirror never picks up the version', async (t) => {
  const { registry, timing } = await setup(t);
  registry.state.isVersionVisible = () => false;

  const result = await syncMirror({ ...timing, fetch, mirror: registry.url, name: PKG, version: VERSION });

  assert.deepEqual(result, { ok: false, triggered: true, waitedMs: 60_000, polls: 7 });
  // 触发一次就够了，不反复打扰镜像
  assert.equal(registry.state.requests.filter((r) => r.method === 'PUT').length, 1);
});
