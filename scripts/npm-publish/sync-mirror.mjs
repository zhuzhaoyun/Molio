// 让 npmmirror（国内用户默认的 registry）同步刚发布的 dsh-plugin-molio，并等它真的可装。
//
// npmmirror 靠变更流自动同步，偶尔会漏掉某次发布（2026-12-11 的 v0.2.6 落库后 1.5 小时仍停在旧版）。
// 触发入口是 PUT /<包名>/sync——包名在前、方法必须是 PUT，写反或用 GET 都是 404。
//
// 用法（在仓库根目录）：node scripts/npm-publish/sync-mirror.mjs
// 这是锦上添花的一步：失败时退出码 1 并打印手动触发命令，由工作流决定是否放行。
import { isEntryPoint, readManifest } from './cli.mjs';
import { SyncTriggerError, describeDuration, realSleep, syncMirror } from './registry.mjs';

const DEFAULTS = {
  mirror: 'https://registry.npmmirror.com',
  packageDir: 'packages/dsh-plugin-molio',
  waitTimeoutMs: 10 * 60_000,
  pollIntervalMs: 15_000,
};

export async function main({
  env = process.env,
  fetch = globalThis.fetch,
  sleep = realSleep,
  now = Date.now,
  out = (line) => console.log(line),
} = {}) {
  const { name, version } = readManifest(env.NPM_PACKAGE_DIR ?? DEFAULTS.packageDir);
  const mirror = (env.NPM_MIRROR ?? DEFAULTS.mirror).replace(/\/+$/, '');
  const trigger = `${mirror}/${name}/sync?sync_upstream=true&nodeps=true`;

  let result;
  try {
    result = await syncMirror({
      fetch,
      mirror,
      name,
      version,
      timeoutMs: Number(env.NPM_WAIT_TIMEOUT_MS ?? DEFAULTS.waitTimeoutMs),
      intervalMs: Number(env.NPM_POLL_INTERVAL_MS ?? DEFAULTS.pollIntervalMs),
      sleep,
      now,
      log: out,
    });
  } catch (error) {
    if (!(error instanceof SyncTriggerError)) throw error;
    result = { ok: false, triggerFailure: error.detail };
  }

  if (result.ok) {
    const note = result.triggered ? `，同步用时 ${describeDuration(result.waitedMs)}` : '，无需触发';
    out(`✅ 镜像已有 ${name}@${version}${note}`);
    return 0;
  }
  const why = result.triggerFailure ? `请求同步失败（${result.triggerFailure}）。` : '';
  out(
    `::warning::镜像上还没有 ${name}@${version}——国内用户默认从镜像安装，会装不到这个版本。${why}手动触发：curl -X PUT '${trigger}'`,
  );
  return 1;
}

if (isEntryPoint(import.meta.url)) {
  main().then(
    (code) => {
      process.exitCode = code;
    },
    (error) => {
      console.error(error);
      process.exitCode = 1;
    },
  );
}
