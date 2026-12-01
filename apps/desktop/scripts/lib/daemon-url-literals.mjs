/**
 * Canonical extractor for `new URL('<literal>', import.meta.url)` sibling-file
 * references in the bundled daemon.mjs — shared by:
 *   - apps/desktop/scripts/prepare-resources.mjs (copyVecRuntimeAssets 及后续拷贝步骤)
 *   - apps/desktop/test/trash-binaries.test.js   (打包守卫：每个引用的兄弟文件必须在
 *     resources/daemon 里，否则打包应用运行时会 ENOENT)
 *
 * 两处必须用同一份实现：prepare 拷贝什么、守卫查什么，永远不许分叉。
 * 改动扫描规则 = 同时改这两处行为，PR 里要说明对打包产物的影响。
 *
 * Skips:
 *   - literals with `/` or `\`（URL / 子目录相对路径——需要不同的拷贝手法）
 *   - literals ending in `.js`/`.mjs`/`.cjs`/`.ts`（JS 源已被 esbuild 内联，非二进制资产）
 *   - literals starting with `node:`（Node 内建模块标识符）
 */

/** 扫出 daemon.mjs 源码里全部 `new URL('<literal>', import.meta.url)` 的 literal。 */
export function findUrlLiterals(src) {
  const out = [];
  const re = /new URL\(\s*(['"])([^'"]+)\1\s*,\s*import\.meta\.url\s*\)/g;
  let m;
  while ((m = re.exec(src)) !== null) {
    out.push(m[2]);
  }
  return out;
}

/** 守卫与拷贝共用的「是否忽略此 literal」判定。 */
export function isSkipped(literal) {
  if (literal.startsWith('node:')) return true;
  if (/[\\/]/.test(literal)) return true; // path separator → not a sibling file
  if (/\.(js|mjs|cjs|ts)$/i.test(literal)) return true; // inlined source
  return false;
}
