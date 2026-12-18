// npm 发布的收尾：等版本真正可安装、确认只上传一次、把国内镜像同步上。
//
// 背景：npm 自 2026-07 起在发布时先扫描新版本——上传被接受后，通常约 5 分钟、
// 高峰期 15 分钟以上才可安装（实测本包两次都是 6~7 分钟）：
// https://github.blog/changelog/2026-07-28-npm-publish-time-malware-scanning-and-dual-use-metadata/
// 上传已成功后再传同一个版本会被 409 拒绝（"Cannot publish over previously staged version"），
// 所以这里只等、不重发。

export class PublishRejectedError extends Error {
  constructor(output) {
    super('npm rejected the upload');
    this.name = 'PublishRejectedError';
    this.output = output;
  }
}

export class AvailabilityTimeoutError extends Error {
  constructor({ name, version, timeoutMs, lastStatus, lastError }) {
    super(`${name}@${version} is still not available after ${describeDuration(timeoutMs)}`);
    this.name = 'AvailabilityTimeoutError';
    this.packageName = name;
    this.version = version;
    this.timeoutMs = timeoutMs;
    this.lastStatus = lastStatus;
    this.lastError = lastError;
  }
}

// 没能请镜像同步：请求被拒绝，或者根本没送到。
export class SyncTriggerError extends Error {
  constructor(detail) {
    super(`could not ask the mirror to sync (${detail})`);
    this.name = 'SyncTriggerError';
    this.detail = detail;
  }
}

export function describeDuration(ms) {
  const seconds = Math.round(ms / 1000);
  return seconds < 60 ? `${seconds} 秒` : `${Math.round(seconds / 60)} 分钟`;
}

export function messageOf(error) {
  return error instanceof Error ? error.message : String(error);
}

// 单次请求的时限。等的是「对方暂时还没放出这个版本」，不是「对方不回话」——
// 不回话的请求要自己放弃，才不会卡住后面的轮询。
export const REQUEST_TIMEOUT_MS = 30_000;

// 上传已成功、只是重复提交时 npm 的两种拒绝；其余失败（401、无权限的 403…）都是真失败。
const STATUS_IN_OUTPUT = /\b(409|403)\b/;
const ALREADY_UPLOADED_WORDING = /previously staged version|previously published versions/i;
// pnpm 发现这个版本已经在 registry 上时不会上传，打印这句并以 0 退出。
const SKIPPED_BY_PNPM = /no new packages that should be published/i;

function isAlreadyUploaded({ status, output }) {
  const text = String(output ?? '');
  if (status === 0) return SKIPPED_BY_PNPM.test(text);
  return STATUS_IN_OUTPUT.test(text) && ALREADY_UPLOADED_WORDING.test(text);
}

function trimSlash(url) {
  return String(url).replace(/\/+$/, '');
}

// 一个版本「可安装」= 版本文档可读、版本号对得上、且 tarball 能取到。
// 查不到、取不到、网络抖动，统统算「还没好」，交给调用方继续轮询。
async function checkVersion(fetch, url, version, requestTimeoutMs) {
  const timed = (init = {}) => ({ ...init, signal: AbortSignal.timeout(requestTimeoutMs) });
  try {
    const res = await fetch(url, timed());
    if (!res.ok) return { ok: false, status: res.status };
    const doc = await res.json();
    if (doc.version !== version || !doc.dist?.tarball) return { ok: false, status: res.status };
    const tarball = await fetch(doc.dist.tarball, timed({ method: 'HEAD' }));
    if (!tarball.ok) return { ok: false, status: tarball.status };
    return { ok: true };
  } catch (error) {
    return { ok: false, error };
  }
}

const seconds = (ms) => Math.round(ms / 1000);

export const realSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// 等待可能长达二十多分钟，每次没查到都说一声，免得在 CI 里看着像卡死。
function describeNotYet(seen) {
  return seen.error ? `网络错误：${messageOf(seen.error)}` : `HTTP ${seen.status}`;
}

export async function waitForVersion({
  fetch,
  url,
  version,
  timeoutMs,
  intervalMs,
  sleep,
  now,
  log = () => {},
  requestTimeoutMs = REQUEST_TIMEOUT_MS,
}) {
  const startedAt = now();
  let polls = 0;
  let lastStatus;
  let lastError;
  for (;;) {
    polls += 1;
    const seen = await checkVersion(fetch, url, version, requestTimeoutMs);
    if (seen.ok) return { ok: true, waitedMs: now() - startedAt, polls };
    lastStatus = seen.status;
    lastError = seen.error;
    const elapsed = now() - startedAt;
    if (elapsed >= timeoutMs) break;
    log(`  ${version} 还不可安装（${describeNotYet(seen)}），已等 ${seconds(elapsed)} 秒，${seconds(intervalMs)} 秒后再查`);
    await sleep(intervalMs);
  }
  const notSeen = { ok: false, waitedMs: now() - startedAt, polls, lastStatus };
  if (lastError !== undefined) notSeen.lastError = lastError;
  return notSeen;
}

export async function publishAndConfirm({
  runPublish,
  fetch,
  registry,
  name,
  version,
  timeoutMs,
  intervalMs,
  sleep,
  now,
  log = () => {},
  requestTimeoutMs = REQUEST_TIMEOUT_MS,
}) {
  const upload = await runPublish();
  let outcome = 'published';
  if (isAlreadyUploaded(upload)) {
    outcome = 'already-uploaded';
    log('  npm 说这个版本已经上传过（扫描中或已发布），不重发，只等它可安装');
  } else if (upload.status !== 0) {
    throw new PublishRejectedError(upload.output);
  }
  const wait = await waitForVersion({
    fetch,
    url: `${trimSlash(registry)}/${name}/${version}`,
    version,
    timeoutMs,
    intervalMs,
    sleep,
    now,
    log,
    requestTimeoutMs,
  });
  if (!wait.ok) throw new AvailabilityTimeoutError({ name, version, timeoutMs, ...wait });
  return { ok: true, outcome, waitedMs: wait.waitedMs };
}

export async function syncMirror({
  fetch,
  mirror,
  name,
  version,
  timeoutMs,
  intervalMs,
  sleep,
  now,
  log = () => {},
  requestTimeoutMs = REQUEST_TIMEOUT_MS,
}) {
  const base = trimSlash(mirror);
  const versionUrl = `${base}/${name}/${version}`;
  const startedAt = now();
  let polls = 1;
  if ((await checkVersion(fetch, versionUrl, version, requestTimeoutMs)).ok) {
    return { ok: true, triggered: false, waitedMs: now() - startedAt, polls };
  }
  log(`  镜像上还没有 ${name}@${version}，请求同步…`);
  const triggerUrl = `${base}/${name}/sync?sync_upstream=true&nodeps=true`;
  let res;
  try {
    res = await fetch(triggerUrl, { method: 'PUT', signal: AbortSignal.timeout(requestTimeoutMs) });
  } catch (error) {
    throw new SyncTriggerError(messageOf(error));
  }
  if (!res.ok) throw new SyncTriggerError(`HTTP ${res.status}`);
  for (;;) {
    const elapsed = now() - startedAt;
    if (elapsed >= timeoutMs) return { ok: false, triggered: true, waitedMs: elapsed, polls };
    log(`  镜像还没同步过来，已等 ${seconds(elapsed)} 秒，${seconds(intervalMs)} 秒后再查`);
    await sleep(intervalMs);
    polls += 1;
    if ((await checkVersion(fetch, versionUrl, version, requestTimeoutMs)).ok) {
      return { ok: true, triggered: true, waitedMs: now() - startedAt, polls };
    }
  }
}
