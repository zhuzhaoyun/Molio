#!/usr/bin/env node
/**
 * 向量打包冒烟（切片④）：对一个已启动的 Molio（打包形态或 dev）验证向量链
 * 端到端可用——样例库创建 → 模型就绪（本机已有则跳过下载）→ 向量索引建成
 * （processed>=1 ⇒ 嵌入真的跑过）→ 搜索有结果（查询侧嵌入也跑过）。
 *
 * 用法（node ≥18 自带 fetch）：
 *   node scripts/vec-smoke.mjs [--base http://localhost:3100] [--timeout-ms 600000]
 *                             [--query Molio] [--vault-id <id>]
 * 退出码 0=通过；1=失败（stderr 带最后 status JSON 与排查提示）。
 *
 * 双平台共用：release.yml 的 win/mac smoke 步骤与本地真机冒烟跑同一脚本。
 * 文案红线：输出只用「向量」词族，不出现「语义」二字（续篇发布前）。
 */

import { vecSmokeVerdict, sleepReady, indexDone } from './lib/vec-smoke-lib.mjs';

function parseArgs(argv) {
  const out = { base: 'http://localhost:3100', timeoutMs: 600_000, query: 'Molio', vaultId: null };
  for (let i = 2; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--base') out.base = argv[++i];
    else if (a === '--timeout-ms') out.timeoutMs = Number(argv[++i]);
    else if (a === '--query') out.query = argv[++i];
    else if (a === '--vault-id') out.vaultId = argv[++i];
    else {
      console.error(`未知参数：${a}`);
      process.exit(2);
    }
  }
  return out;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function getJson(url) {
  // 单请求 15s 硬超时：daemon 完全挂死时轮询循环才能继续走（deadline 仍兜总时长）
  const res = await fetch(url, { signal: AbortSignal.timeout(15_000) });
  if (!res.ok) throw new Error(`GET ${url} → HTTP ${res.status}`);
  return res.json();
}

function fail(msg, lastStatus) {
  console.error(`❌ 向量冒烟失败：${msg}`);
  if (lastStatus !== undefined) console.error(`最后 status：${JSON.stringify(lastStatus)}`);
  console.error('排查：看 daemon stdout/stderr（CI 有 smoke-test-logs artifact）；本地看应用日志。');
  process.exit(1);
}

async function main() {
  const opts = parseArgs(process.argv);
  const deadline = Date.now() + opts.timeoutMs;
  const startedAt = Date.now();
  let lastStatus;

  // ① 样例库（幂等；--vault-id 跳过创建，便于本地复用现成库）
  let vaultId = opts.vaultId;
  if (!vaultId) {
    console.log(`创建样例知识库（POST ${opts.base}/api/knowledge/sample-vault）...`);
    const res = await fetch(`${opts.base}/api/knowledge/sample-vault`, { method: 'POST', signal: AbortSignal.timeout(15_000) });
    if (!res.ok) fail(`sample-vault → HTTP ${res.status}`, undefined);
    const body = await res.json();
    vaultId = body?.vault?.id ?? body?.id;
    if (!vaultId) fail(`sample-vault 响应无 vault id：${JSON.stringify(body)}`, undefined);
  }
  console.log(`vaultId = ${vaultId}`);

  // ② 轮询：模型就绪 → 索引建成（processed>=1 ⇒ 嵌入真跑过）
  //    启动后才建的库（冒烟就是这种）索引在首次搜索时 bootstrap（切片② 设计：
  //    createVecSide 懒注册）——所以模型就绪但 index 一直 pending 超过 15s 时，
  //    先打一次搜索把构建踢起来，再继续等。
  let bootstrapped = false;
  let lastPhase = '';
  while (Date.now() < deadline) {
    try {
      lastStatus = await getJson(`${opts.base}/api/vec-preload/status?vaultId=${encodeURIComponent(vaultId)}`);
      const v = vecSmokeVerdict(lastStatus);
      if (v.phase === 'failed') fail(`向量模型下载失败（${v.detail ?? '未知错误'}）`, lastStatus);
      if (v.phase === 'disabled') fail('向量链被 MOLIO_VEC_DISABLED 关闸——冒烟环境配错（不应设此变量）', lastStatus);
      if (v.phase === 'dismissed') fail('向量链处于已跳过状态——冒烟环境不应有 dismiss 残留', lastStatus);
      if (v.phase !== lastPhase) {
        // 只打状态变化，避免每 2s 刷屏
        lastPhase = v.phase;
        if (v.phase === 'downloading') console.log(`向量模型下载中 ${v.detail ?? ''}...`);
        else if (v.phase === 'indexing') console.log(`向量索引建立中 ${v.detail}...`);
        else if (v.phase === 'ready') console.log('✅ 向量模型就绪');
        else console.log(`状态：${v.phase}${v.detail ? `（${v.detail}）` : ''}`);
      }
      if (sleepReady(lastStatus) && v.phase === 'index-pending' && !bootstrapped && Date.now() > startedAt + 15000) {
        // 模型就绪但索引迟迟不启动：首次搜索触发 bootstrap
        console.log('索引未自动启动——用一次搜索触发向量索引 bootstrap...');
        bootstrapped = true;
        await getJson(`${opts.base}/api/knowledge/vaults/${vaultId}/search?q=${encodeURIComponent(opts.query)}&limit=5`);
      }
      if (indexDone(lastStatus)) {
        console.log('✅ 向量索引建成（向量表有行＝嵌入跑过）');
        break;
      }
    } catch (err) {
      console.log(`daemon 暂不可达（${err.message}），继续轮询...`);
    }
    await sleep(2000);
  }
  if (!indexDone(lastStatus)) fail(`超时（${opts.timeoutMs}ms）未达成「模型就绪＋索引建成」`, lastStatus);

  // ③ 搜索（查询侧嵌入同场验证）
  const q = encodeURIComponent(opts.query);
  const search = await getJson(`${opts.base}/api/knowledge/vaults/${vaultId}/search?q=${q}&limit=5`);
  if (!Array.isArray(search.results) || search.results.length < 1) {
    fail(`搜索「${opts.query}」零结果`, lastStatus);
  }
  console.log(`✅ 搜索「${opts.query}」命中 ${search.results.length} 条`);
  console.log('✅ 向量冒烟通过：模型就绪 → 索引建成（嵌入成功）→ 搜索有结果');
}

main().catch((err) => fail(err.message, undefined));
