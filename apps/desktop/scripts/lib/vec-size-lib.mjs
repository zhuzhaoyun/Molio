/**
 * vec-size-report 纯逻辑（切片④）：打包产物里「向量路新增体积」的分类与
 * 未压缩 tripwire。IO 编排在 scripts/vec-size-report.mjs；判定表在此可单测
 * （test/vec-size-report.test.js）。
 *
 * 130MiB 闸的由来：安装包增量闸是 ≤80MB（压缩后）；本 tripwire 抓的是
 * 「全平台 293MB 误进包」级别的失误（拷整包、白名单失效），不是精确闸——
 * 精确数字由本地 zip 对照＋beta tag 实测 NSIS/dmg 记入 LEDGER。
 * 预期正常形态：mac ≈ 45(native)+26(wasm)+~1(common) ≈ 72MiB；
 * win ≈ 29+26+1 ≈ 56MiB。
 */

/** 未压缩 tripwire：130MiB */
export const TRIPWIRE_BYTES = 130 * 1024 * 1024;

/**
 * @param {string} relPath 相对打包资源根（extraResources 根）的路径，
 *        分隔符 / 或 \ 都认（readdirSync 递归遍历时归一为 /）。
 * @returns {'ort-native'|'ort-common'|'wasm'|'sharp'|null}
 */
export function classifyVecPath(relPath) {
  const p = relPath.replaceAll('\\', '/');
  if (p.startsWith('daemon/node_modules/onnxruntime-node/')) return 'ort-native';
  if (p.startsWith('daemon/node_modules/onnxruntime-common/')) return 'ort-common';
  // sharp 子树：本体 + @img 平台包 + JS 依赖（transformers 静态 import，切片④ 实锤必需）
  if (
    p.startsWith('daemon/node_modules/sharp/') ||
    p.startsWith('daemon/node_modules/@img/') ||
    p.startsWith('daemon/node_modules/detect-libc/') ||
    p.startsWith('daemon/node_modules/semver/')
  ) return 'sharp';
  if (p.startsWith('daemon/') && p.endsWith('.wasm')) return 'wasm';
  return null;
}

/** @param {number} totalBytes */
export function overTripwire(totalBytes) {
  return totalBytes > TRIPWIRE_BYTES;
}
