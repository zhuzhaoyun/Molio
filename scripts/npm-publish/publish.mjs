// 发布 dsh-plugin-molio 到 npm，并等到这个版本真的可安装才算成功。只上传一次。
//
// 用法（在仓库根目录）：node scripts/npm-publish/publish.mjs
// 令牌走 NODE_AUTH_TOKEN，由 pnpm 自己读；本脚本不打印它。
import { spawnSync } from 'node:child_process';
import { isEntryPoint, readManifest } from './cli.mjs';
import {
  AvailabilityTimeoutError,
  PublishRejectedError,
  describeDuration,
  messageOf,
  publishAndConfirm,
  realSleep,
} from './registry.mjs';

const DEFAULTS = {
  registry: 'https://registry.npmjs.org',
  packageDir: 'packages/dsh-plugin-molio',
  // npm 说扫描通常约 5 分钟、高峰 15 分钟以上；这里留足余量。
  waitTimeoutMs: 25 * 60_000,
  pollIntervalMs: 15_000,
};

// --no-git-checks：CI 的 checkout 不在发布分支上；--registry 必须走 CLI 参数，
// 根 .npmrc 指向只读镜像，靠 npm_config_registry 环境变量覆盖不掉。
function runPnpm(args, { env, out }) {
  const result = spawnSync('pnpm', args, {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    env,
    maxBuffer: 64 * 1024 * 1024,
  });
  const output = `${result.stdout ?? ''}${result.stderr ?? ''}`;
  if (output.trim()) out(output.trimEnd());
  if (result.error) throw result.error;
  return { status: result.status ?? 1, output };
}

export async function main({
  env = process.env,
  fetch = globalThis.fetch,
  spawnPublish = (args) => runPnpm(args, { env, out }),
  sleep = realSleep,
  now = Date.now,
  out = (line) => console.log(line),
} = {}) {
  const { name, version } = readManifest(env.NPM_PACKAGE_DIR ?? DEFAULTS.packageDir);
  const registry = env.NPM_REGISTRY ?? DEFAULTS.registry;
  const args = ['--filter', name, 'publish', '--no-git-checks', `--registry=${registry}`];
  // 预发布版本（版本号带 -）打 beta 标签，latest 只留给正式版
  if (version.includes('-')) args.push('--tag', 'beta');

  const result = await publishAndConfirm({
    runPublish: () => spawnPublish(args),
    fetch,
    registry,
    name,
    version,
    timeoutMs: Number(env.NPM_WAIT_TIMEOUT_MS ?? DEFAULTS.waitTimeoutMs),
    intervalMs: Number(env.NPM_POLL_INTERVAL_MS ?? DEFAULTS.pollIntervalMs),
    sleep,
    now,
    log: out,
  });
  const note = result.outcome === 'already-uploaded' ? '（此前已上传过，这次只等待）' : '';
  out(`✅ ${name}@${version} 已发布并可安装${note}，等待 ${describeDuration(result.waitedMs)}`);
  return result;
}

// 把两类可预期的失败说成人能照着做的话；其余错误原样抛出，带着堆栈失败。
function report(error, out) {
  if (error instanceof PublishRejectedError) {
    out('::error::npm 拒绝了上传，原因见上方 pnpm 的输出。');
    return 1;
  }
  if (error instanceof AvailabilityTimeoutError) {
    const waited = describeDuration(error.timeoutMs);
    const last = error.lastError
      ? `最后一次请求出错：${messageOf(error.lastError)}`
      : `最后一次查询返回 HTTP ${error.lastStatus}`;
    out(
      [
        `::error::${error.packageName}@${error.version} 的上传已被 npm 接受，但等了 ${waited} 仍不可安装（${last}）。`,
        'npm 发布时会先扫描新版本（通常约 5 分钟，高峰期 15 分钟以上），也可能转入人工审核。',
        '不要重新发布这个版本——会得到 409 Conflict（Cannot publish over previously staged version）。',
        '稍后重新运行本工作流即可，它会认出已上传的版本并继续等待。',
      ].join(' '),
    );
    return 1;
  }
  throw error;
}

if (isEntryPoint(import.meta.url)) {
  main().then(
    () => {
      process.exitCode = 0;
    },
    (error) => {
      process.exitCode = report(error, console.log);
    },
  );
}
