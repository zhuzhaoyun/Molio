#!/usr/bin/env node
/**
 * 向量体积 tripwire（切片④）：扫打包产物的资源根，报告向量路新增体积
 * （onnxruntime-node 原生 / onnxruntime-common / wasm 三项），未压缩总和
 * 超 130MiB 退出 1——抓「全平台 293MB 误进包」「darwin 双 dylib」「win 带
 * DML 三件套」这类白名单失效。精确安装包增量（≤80MB 压缩闸）由本地 zip
 * 对照＋beta tag 实测记入 LEDGER，本脚本只做文件级粗闸。
 *
 * 用法：node scripts/vec-size-report.mjs <unpackedAppResourcesDir>
 *   win:  apps/desktop/dist/win-unpacked/resources
 *   mac:  apps/desktop/dist/mac-arm64/Molio.app/Contents/Resources
 */

import { readdirSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { classifyVecPath, overTripwire, TRIPWIRE_BYTES } from './lib/vec-size-lib.mjs';

const root = process.argv[2];
if (!root) {
  console.error('用法：node scripts/vec-size-report.mjs <unpackedAppResourcesDir>');
  process.exit(2);
}

/** 递归收集文件 [relPath, size] */
function walk(dir, prefix = '') {
  const out = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) out.push(...walk(join(dir, entry.name), rel));
    else out.push([rel, statSync(join(dir, entry.name)).size]);
  }
  return out;
}

const totals = { 'ort-native': 0, 'ort-common': 0, wasm: 0, sharp: 0 };
const biggest = [];
for (const [rel, size] of walk(root)) {
  const kind = classifyVecPath(rel);
  if (!kind) continue;
  totals[kind] += size;
  biggest.push([rel, size, kind]);
}
const total = totals['ort-native'] + totals['ort-common'] + totals.wasm + totals.sharp;
const mib = (n) => (n / 1024 / 1024).toFixed(1);

console.log(`向量路体积（未压缩，资源根 ${root}）：`);
console.log(`  onnxruntime-node 原生 : ${mib(totals['ort-native'])} MiB`);
console.log(`  onnxruntime-common    : ${mib(totals['ort-common'])} MiB`);
console.log(`  onnxruntime-web wasm  : ${mib(totals.wasm)} MiB`);
console.log(`  sharp 子树            : ${mib(totals.sharp)} MiB`);
console.log(`  合计                  : ${mib(total)} MiB（tripwire ${mib(TRIPWIRE_BYTES)} MiB）`);
biggest.sort((a, b) => b[1] - a[1]);
for (const [rel, size] of biggest.slice(0, 5)) {
  console.log(`  · ${mib(size).padStart(6)} MiB  ${rel}`);
}

if (overTripwire(total)) {
  console.error(
    `❌ 向量路未压缩体积 ${mib(total)} MiB 超 tripwire ${mib(TRIPWIRE_BYTES)} MiB——疑似白名单失效（全平台 bin / 双 dylib / DML 三件套误进包），查 prepare-resources.mjs`
  );
  process.exit(1);
}
console.log('✅ 体积 tripwire 通过');
