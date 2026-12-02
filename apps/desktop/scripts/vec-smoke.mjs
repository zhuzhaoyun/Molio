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
  const res = await fetch(url);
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
  let lastStatus;

  // ① 样例库（幂等；--vault-id 跳过创建，便于本地复用现成库）
  let vaultId = opts.vaultId;
  if (!vaultId) {
    console.log(`创建样例知识库（POST ${opts.base}/api/knowledge/sample-vault）...`);
    const res = await fetch(`${opts.base}/api/knowledge/sample-vault`, { method: 'POST' });
    if (!res.ok) fail(`sample-vault → HTTP ${res.status}`, undefined);
    const body = await res.json();
    vaultId = body?.vault?.id ?? body?.id;
    if (!vaultId) fail(`sample-vault 响应无 vault id：${JSON.stringify(body)}`, undefined);
  }
  console.log(`vaultId = ${vaultId}`);

  // ② 轮询：模型就绪 → 索引建成（processed>=1 ⇒ 嵌入真跑过）
  while (Date.now() < deadline) {
    try {
      lastStatus = await getJson(`${opts.base}/api/vec-preload/status?vaultId=${encodeURIComponent(vaultId)}`);
      const v = vecSmokeVerdict(lastStatus);
      if (v.phase === 'failed') fail(`向量模型下载失败（${v.detail ?? '未知错误'}）`, lastStatus);
      if (v.phase === 'disabled') fail('向量链被 MOLIO_VEC_DISABLED 关闸——冒烟环境配错（不应设此变量）', lastStatus);
      if (v.phase === 'dismissed') fail('向量链处于已跳过状态——冒烟环境不应有 dismiss 残留', lastStatus);
      if (v.phase === 'index-empty') fail('索引完成但 processed=0：样例库文件没进索引', lastStatus);
      if (sleepReady(lastStatus)) console.log('✅ 向量模型就绪');
      else if (v.phase === 'downloading') console.log(`向量模型下载中 ${v.detail ?? ''}...`);
      else if (v.phase === 'indexing') console.log(`向量索引建立中 ${v.detail}...`);
      if (indexDone(lastStatus)) {
        console.log(`✅ 向量索引建成（processed=${lastStatus.index.processed}）`);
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
