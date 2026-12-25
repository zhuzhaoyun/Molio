#!/usr/bin/env node
/**
 * 清理 E2E 在系统临时目录里留下的 `molio-e2e-*` 目录（含 Playwright
 * `molio-e2e-daemon-<port>-XXXXXX` 数据目录及各 web/desktop spec 创建的
 * 临时 vault/fixture 目录）。
 *
 * 背景：apps/web/playwright.config.ts 与多个 E2E spec 通过 mkdtempSync /
 * 固定路径等方式在系统临时目录建 `molio-e2e-*` 目录（例如固定名复用目录
 * `molio-e2e-fixture-vault`），但没有自动清理步骤——跑一次多一个，只增不减。
 * 目录里全是一次性测试数据，删掉不影响真实知识库（真实数据在 ~/.molio）。
 *
 * 用法：
 *   pnpm clean:e2e                 保留最近 7 天，更早的删掉
 *   pnpm clean:e2e -- --days=0     全删（想跑完立刻清空时用，请先确认无 E2E 进程在跑）
 *   pnpm clean:e2e -- --dry-run    只列清单，不删
 *
 * 设计取舍：
 * - 只匹配 `molio-e2e-` 前缀，不碰临时目录里别人的东西。
 * - 使用 lstatSync 跳过符号链接 / NTFS Junction，不跟随链接目标。
 * - 过期判定取目录顶层与其直接子项 `mtimeMs` 的最大值：Windows NTFS 与
 *   POSIX 的目录 `mtimeMs` 均只反映直接子项增删/重命名，不反映子文件原地修改；
 *   检查直接子项可降低误删活跃目录的风险，但更深层子目录变化仍无法覆盖，
 *   使用 `--days=0` 或极小值前请确认无运行中的 E2E 进程（尤其是固定名复用目录
 *   `molio-e2e-fixture-vault`）。
 * - 跳过占用或无权限目录时不改变退出码，仍以 0 退出；非法参数或无法读取临时目录时以 1 退出。
 * - 不做 Playwright globalTeardown：跑挂那次的目录要留给人排查（trace、debug
 *   日志），清理时机交给使用者；Windows 上 daemon 句柄未释放时删除会 EPERM，
 *   放进 teardown 反而会把「跑完了」变成「报错了」。
 */
import { lstatSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const PREFIX = 'molio-e2e-';
const DEFAULT_KEEP_DAYS = 7;
const DAY_MS = 24 * 60 * 60 * 1000;

function parseArgs(argv) {
  const opts = { keepDays: DEFAULT_KEEP_DAYS, dryRun: false, help: false };
  let daysSeen = false;
  for (const arg of argv) {
    // pnpm run 会把 `--` 原样透传给脚本（`pnpm clean:e2e -- --dry-run` 收到
    // ["--", "--dry-run"]），当分隔符忽略即可。
    if (arg === '--') continue;
    if (arg === '--dry-run') opts.dryRun = true;
    else if (arg === '--help' || arg === '-h') opts.help = true;
    else if (arg.startsWith('--days=')) {
      if (daysSeen) {
        throw new Error(`--days 不能重复指定，收到 ${arg}`);
      }
      daysSeen = true;
      const raw = arg.slice('--days='.length);
      if (!/^\d+(\.\d+)?$/.test(raw)) {
        throw new Error(`--days 需要一个 ≥0 的数字，收到 ${arg}`);
      }
      const n = Number(raw);
      if (!Number.isFinite(n) || n < 0) {
        throw new Error(`--days 需要一个 ≥0 的数字，收到 ${arg}`);
      }
      opts.keepDays = n;
    } else {
      throw new Error(`未知参数 ${arg}（支持 --days=N / --dry-run / --help）`);
    }
  }
  return opts;
}

function usage() {
  return [
    '用法：pnpm clean:e2e [-- --days=N] [-- --dry-run]',
    '',
    `  默认保留最近 ${DEFAULT_KEEP_DAYS} 天的 molio-e2e-* 临时目录，更早的删除。`,
    '  --days=0   全删（请先确认无正在运行的 E2E 进程；未来时间戳目录仍会保留）',
    '  --dry-run  只列清单，不删除',
  ].join('\n');
}

/** 取目录自身及直接子项的最新 mtimeMs；不跟随符号链接。 */
function latestMtimeMs(dir, rootMtimeMs) {
  let latest = rootMtimeMs;
  let entries;
  try {
    entries = readdirSync(dir);
  } catch {
    return latest;
  }
  for (const name of entries) {
    try {
      const st = lstatSync(join(dir, name));
      if (st.mtimeMs > latest) latest = st.mtimeMs;
    } catch {
      /* 子项刚被删掉或无权限，跳过 */
    }
  }
  return latest;
}

/** 递归统计目录字节数；读不到的部分按 0 计，不影响删除。 */
function dirSize(dir) {
  let total = 0;
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return 0;
  }
  for (const entry of entries) {
    const p = join(dir, entry.name);
    try {
      if (entry.isDirectory()) total += dirSize(p);
      else if (entry.isFile()) total += lstatSync(p).size;
    } catch {
      /* 文件刚被删掉或没权限，跳过 */
    }
  }
  return total;
}

function formatSkipReason(e) {
  if (e?.code === 'EBUSY' || e?.code === 'EPERM') {
    return `${e.code}（可能占用或只读，且可能已部分删除）`;
  }
  if (e?.code === 'EACCES') {
    return `${e.code}（权限不足）`;
  }
  return `${e?.code ?? e?.message ?? e}（未能完整删除，可能已部分删除）`;
}

function mb(bytes) {
  return (bytes / 1048576).toFixed(1);
}

function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    console.log(usage());
    return;
  }

  const root = tmpdir();
  const now = Date.now();
  let deleted = 0;
  let freed = 0;
  let skipped = 0;
  let kept = 0;

  let names;
  try {
    names = readdirSync(root);
  } catch (e) {
    console.error(`读不到临时目录 ${root}：${e.message}`);
    process.exitCode = 1;
    return;
  }

  for (const name of names) {
    if (!name.startsWith(PREFIX)) continue;
    const full = join(root, name);
    let st;
    try {
      st = lstatSync(full);
    } catch (e) {
      skipped++;
      console.log(`跳过 ${name}：${e?.code ?? e?.message ?? e}`);
      continue;
    }
    if (st.isSymbolicLink()) {
      console.log(`跳过链接 ${name}（符号链接 / Junction）`);
      continue;
    }
    if (!st.isDirectory()) continue;

    const latest = latestMtimeMs(full, st.mtimeMs);
    const ageDays = (now - latest) / DAY_MS;
    if (ageDays < opts.keepDays) {
      kept++;
      continue;
    }

    const size = dirSize(full);

    if (opts.dryRun) {
      deleted++;
      freed += size;
      console.log(`[dry-run] ${name}  ${ageDays.toFixed(1)} 天  ${mb(size)} MB`);
      continue;
    }

    try {
      rmSync(full, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 });
      deleted++;
      freed += size;
      console.log(`已删 ${name}  ${ageDays.toFixed(1)} 天  ${mb(size)} MB`);
    } catch (e) {
      skipped++;
      console.log(`跳过 ${name}：${formatSkipReason(e)}`);
    }
  }

  const action = opts.dryRun ? '待删' : '已删';
  console.log(
    `\n${action} ${deleted} 个（${mb(freed)} MB），跳过 ${skipped} 个（未删完或无权限），保留 ${kept} 个（未到期）。临时目录：${root}`,
  );
}

try {
  main();
} catch (e) {
  console.error(`清理失败：${e.message}`);
  process.exitCode = 1;
}
