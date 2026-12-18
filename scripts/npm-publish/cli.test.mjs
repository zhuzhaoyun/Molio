import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { AvailabilityTimeoutError } from './registry.mjs';
import { main as publishMain } from './publish.mjs';
import { main as syncMirrorMain } from './sync-mirror.mjs';
import { virtualClock } from './test-utils/clock.mjs';
import { PKG, startFakeRegistry } from './test-utils/fake-registry.mjs';

const SCRIPTS = fileURLToPath(new URL('.', import.meta.url));
// publishMain 在 env 为空时读仓库里真实的 packages/dsh-plugin-molio/package.json——
// 期望值必须跟着它推导，钉死版本号会在下一次 bump 后把 CI 弄红（0.2.7 已踩）。
const REPO_ROOT = join(SCRIPTS, '..', '..');
const PLUGIN_VERSION = JSON.parse(
  await readFile(join(REPO_ROOT, 'packages', 'dsh-plugin-molio', 'package.json'), 'utf8'),
).version;
const TOKEN = 'npm_secret_token_value';
// 端到端用例靠 PATH 上一个 shell 脚本冒充 pnpm，只在 POSIX 上跑（发布工作流也只在 ubuntu 上跑）。
const POSIX_ONLY = process.platform === 'win32' ? 'needs a fake pnpm shell script on PATH' : false;

// 冒充 pnpm：记下收到的参数，然后按 FAKE_PNPM_MODE 表演。默认「上传成功，并通知假 registry：
// FAKE_SCAN_MS 毫秒后这个版本才可见」——也就是 npm 扫描期间的样子。
const FAKE_PNPM_JS = `
import { appendFileSync } from 'node:fs';
appendFileSync(process.env.PNPM_ARGS_LOG, JSON.stringify(process.argv.slice(2)) + '\\n');
const mode = process.env.FAKE_PNPM_MODE ?? 'ok';
if (mode === 'conflict') {
  console.log('[E409] 409 Conflict - PUT https://registry.npmjs.org/dsh-plugin-molio - Cannot publish over previously staged version "0.2.6".');
  process.exit(1);
}
if (mode === 'unauthorized') {
  console.log('[E401] 401 Unauthorized - PUT https://registry.npmjs.org/dsh-plugin-molio - Unauthorized');
  process.exit(1);
}
console.log('✅ Published package dsh-plugin-molio');
if (process.env.FAKE_SCAN_MS !== undefined) {
  await fetch(process.env.NPM_REGISTRY + '/_ctl/publish', { method: 'POST' });
}
`;

async function makePackageDir(t, version) {
  const dir = await mkdtemp(join(tmpdir(), 'npm-publish-cli-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await writeFile(join(dir, 'package.json'), JSON.stringify({ name: PKG, version }));
  return dir;
}

// 把脚本当真正的命令行程序跑起来。during 会在它运行期间执行（用来在中途改变 registry 的状态）。
async function runCli(t, script, { version = '0.2.6', mode = 'ok', scanMs, during } = {}) {
  const dir = await makePackageDir(t, version);
  const registry = await startFakeRegistry();
  t.after(registry.close);
  registry.state.version = version;
  if (scanMs !== undefined) registry.state.scanMs = scanMs;
  await writeFile(join(dir, 'fake-pnpm.mjs'), FAKE_PNPM_JS);
  await mkdir(join(dir, 'bin'));
  await writeFile(join(dir, 'bin', 'pnpm'), '#!/bin/sh\nexec node "$FAKE_PNPM_JS" "$@"\n');
  await chmod(join(dir, 'bin', 'pnpm'), 0o755);
  const argsLog = join(dir, 'args.log');
  const child = spawn(process.execPath, [join(SCRIPTS, script)], {
    env: {
      PATH: `${join(dir, 'bin')}:${process.env.PATH ?? ''}`,
      NPM_REGISTRY: registry.url,
      NPM_MIRROR: registry.url,
      NPM_PACKAGE_DIR: dir,
      NPM_POLL_INTERVAL_MS: '200',
      NPM_WAIT_TIMEOUT_MS: '1500',
      FAKE_PNPM_JS: join(dir, 'fake-pnpm.mjs'),
      FAKE_PNPM_MODE: mode,
      ...(scanMs !== undefined ? { FAKE_SCAN_MS: String(scanMs) } : {}),
      PNPM_ARGS_LOG: argsLog,
      NODE_AUTH_TOKEN: TOKEN,
    },
  });
  let all = '';
  child.stdout.setEncoding('utf8');
  child.stderr.setEncoding('utf8');
  child.stdout.on('data', (chunk) => {
    all += chunk;
  });
  child.stderr.on('data', (chunk) => {
    all += chunk;
  });
  const closed = new Promise((resolve) => child.on('close', resolve));
  await during?.(registry);
  const code = await closed;
  const uploads = existsSync(argsLog)
    ? (await readFile(argsLog, 'utf8')).trim().split('\n').filter(Boolean).map((line) => JSON.parse(line))
    : [];
  const versionGets = () =>
    registry.state.requests.filter((r) => r.method === 'GET' && r.path === `/${PKG}/${version}`).length;
  const syncPuts = () => registry.state.requests.filter((r) => r.method === 'PUT').length;
  return { code, all, uploads, registry, versionGets, syncPuts };
}

// ── publish.mjs，端到端 ─────────────────────────────────────────────────────

test(
  'publish.mjs: uploads once with the registry flag, then waits until npm makes the version available',
  { skip: POSIX_ONLY },
  async (t) => {
    const r = await runCli(t, 'publish.mjs', { scanMs: 700 });

    assert.equal(r.code, 0, r.all);
    assert.deepEqual(r.uploads, [['--filter', PKG, 'publish', '--no-git-checks', `--registry=${r.registry.url}`]]);
    // npm 在 700ms 后才放出这个版本，脚本至少经历了几次「还查不到」
    assert.ok(r.versionGets() >= 3, `polled ${r.versionGets()} times`);
    // 令牌只传给 pnpm，不出现在输出里
    assert.equal(r.all.includes(TOKEN), false);
  },
);

test(
  'publish.mjs: publishes a prerelease version under the beta dist-tag',
  { skip: POSIX_ONLY },
  async (t) => {
    const r = await runCli(t, 'publish.mjs', { version: '0.3.0-beta.1', scanMs: 0 });

    assert.equal(r.code, 0, r.all);
    assert.deepEqual(r.uploads, [
      ['--filter', PKG, 'publish', '--no-git-checks', `--registry=${r.registry.url}`, '--tag', 'beta'],
    ]);
  },
);

test(
  'publish.mjs: gives up with the reason after the wait, without uploading again',
  { skip: POSIX_ONLY },
  async (t) => {
    const r = await runCli(t, 'publish.mjs', {}); // 版本永远不会可见

    assert.equal(r.code, 1);
    assert.equal(r.uploads.length, 1);
    // 要把「为什么不能重发」说清楚
    assert.match(r.all, /409/);
  },
);

test(
  'publish.mjs: a re-run while npm is still scanning the earlier upload succeeds by waiting',
  { skip: POSIX_ONLY },
  async (t) => {
    const r = await runCli(t, 'publish.mjs', {
      mode: 'conflict',
      during: async (registry) => {
        await new Promise((resolve) => setTimeout(resolve, 500));
        await fetch(`${registry.url}/_ctl/publish`, { method: 'POST' });
      },
    });

    assert.equal(r.code, 0, r.all);
    assert.equal(r.uploads.length, 1);
  },
);

test(
  'publish.mjs: a real upload failure fails immediately, without polling the registry',
  { skip: POSIX_ONLY },
  async (t) => {
    const r = await runCli(t, 'publish.mjs', { mode: 'unauthorized' });

    assert.equal(r.code, 1);
    assert.equal(r.uploads.length, 1);
    assert.equal(r.versionGets(), 0);
  },
);

// ── sync-mirror.mjs，端到端 ─────────────────────────────────────────────────

test(
  'sync-mirror.mjs: asks the mirror to sync and exits 0 once the version appears there',
  { skip: POSIX_ONLY },
  async (t) => {
    const during = (registry) => {
      registry.state.onSync = () => {
        const visibleAt = Date.now() + 500;
        registry.state.isVersionVisible = () => Date.now() >= visibleAt;
      };
    };
    const r = await runCli(t, 'sync-mirror.mjs', { during });

    assert.equal(r.code, 0, r.all);
    assert.equal(r.syncPuts(), 1);
  },
);

test(
  'sync-mirror.mjs: exits 1 and prints a ready-to-run manual trigger when the mirror never syncs',
  { skip: POSIX_ONLY },
  async (t) => {
    const r = await runCli(t, 'sync-mirror.mjs', {}); // 镜像永远不同步

    assert.equal(r.code, 1);
    assert.equal(r.syncPuts(), 1);
    assert.ok(r.all.includes(`${r.registry.url}/${PKG}/sync?sync_upstream=true&nodeps=true`), r.all);
  },
);

// ── package.json 不完整时 ──────────────────────────────────────────────────

test('publish.mjs: refuses to run when package.json has no version', async (t) => {
  const dir = await makePackageDir(t, undefined);

  await assert.rejects(
    () =>
      publishMain({
        env: { NPM_PACKAGE_DIR: dir },
        spawnPublish: () => {
          throw new Error('must not upload');
        },
        out: () => {},
      }),
    /version/,
  );
});

test('sync-mirror.mjs: refuses to run when package.json has no version', async (t) => {
  const dir = await makePackageDir(t, undefined);

  await assert.rejects(
    () =>
      syncMirrorMain({
        env: { NPM_PACKAGE_DIR: dir },
        fetch: async () => new Response(null, { status: 404 }),
        out: () => {},
      }),
    /version/,
  );
});

// ── 仅指定临时包，验证默认仓库与等待策略 ───────────────────────────────────────────────────

test("publish.mjs: defaults to the public npm registry and waits past npm's documented worst case", async (t) => {
  const dir = await makePackageDir(t, '0.2.6');
  const clock = virtualClock();
  const uploads = [];
  const requests = [];

  await assert.rejects(
    () =>
      publishMain({
        env: { NPM_PACKAGE_DIR: dir },
        spawnPublish: async (args) => {
          uploads.push(args);
          return { status: 0, output: '' };
        },
        fetch: async (url, init) => {
          requests.push([init?.method ?? 'GET', url]);
          return new Response(null, { status: 404 });
        },
        sleep: clock.sleep,
        now: clock.now,
        out: () => {},
      }),
    AvailabilityTimeoutError,
  );

  assert.deepEqual(uploads, [
    ['--filter', PKG, 'publish', '--no-git-checks', '--registry=https://registry.npmjs.org'],
  ]);
  assert.deepEqual(requests[0], ['GET', `https://registry.npmjs.org/${PKG}/${PLUGIN_VERSION}`]);
  // npm 的说法是「通常 5 分钟，高峰 15 分钟以上」——15 分钟就放弃等于没等
  assert.ok(clock.now() > 15 * 60_000, `gave up after ${clock.now()} ms`);
});

test('sync-mirror.mjs: asks npmmirror to sync the package by default', async (t) => {
  const dir = await makePackageDir(t, '0.2.6');
  const clock = virtualClock();
  const requests = [];
  const lines = [];

  const code = await syncMirrorMain({
    env: { NPM_PACKAGE_DIR: dir },
    fetch: async (url, init) => {
      requests.push([init?.method ?? 'GET', url]);
      return new Response(null, { status: init?.method === 'PUT' ? 201 : 404 });
    },
    sleep: clock.sleep,
    now: clock.now,
    out: (line) => lines.push(line),
  });

  assert.equal(code, 1);
  assert.deepEqual(requests[0], ['GET', `https://registry.npmmirror.com/${PKG}/0.2.6`]);
  assert.deepEqual(requests[1], ['PUT', `https://registry.npmmirror.com/${PKG}/sync?sync_upstream=true&nodeps=true`]);
  assert.ok(lines.some((line) => line.includes(`https://registry.npmmirror.com/${PKG}/sync?sync_upstream=true&nodeps=true`)));
});
