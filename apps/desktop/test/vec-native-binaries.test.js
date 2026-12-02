/**
 * 切片④（vec-packaging）守卫：打包形态的向量路依赖 onnxruntime-node 原生二进制。
 *
 * Root cause: daemon.mjs（esbuild 单文件）里 transformers.node 入口的
 * requireFromHere("onnxruntime-node") 是顶层裸 require、无 try/catch——打包形态
 * 缺这个包则整个 transformers import 直接死（无 wasm 回退），向量路静默降级纯字面，
 * 层 1 不受影响但向量功能全灭。修法＝prepare-resources.mjs 的
 * copyOnnxRuntimeNative() 把本平台二进制拷进 resources/daemon/node_modules/
 * （daemon.mjs 的 createRequire 向上查找解析，与 better-sqlite3 同款布局）。
 *
 * 与 trash-binaries.test.js 同范式：文本断言钉实现存在，integration 断言钉产物
 * 存在（daemon.mjs 未生成时 skip——fresh checkout 未 build）。
 *
 * 体积纪律（≤80MB 安装包增量闸的文件级抓手）：
 *   - darwin 只拷 soname dylib：onnxruntime_binding.node 经 @rpath/
 *     libonnxruntime.1.dylib 链接（otool 实测），与 libonnxruntime.1.30.0.dylib
 *     字节相同（md5 b0737d45…）——拷两个＝白送 44.6MB。
 *   - 只拷 process.platform/process.arch 子目录：全平台 bin 共 293MB 不进包。
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const prepareResourcesPath = path.resolve(__dirname, '../scripts/prepare-resources.mjs');
const prepareResourcesJs = readFileSync(prepareResourcesPath, 'utf-8');
const resourcesDaemonDir = path.resolve(__dirname, '../resources/daemon');

describe('prepare-resources.mjs: copyOnnxRuntimeNative (vec-packaging)', () => {
  it('should define copyOnnxRuntimeNative and call it in the main flow', () => {
    assert.ok(
      prepareResourcesJs.includes('function copyOnnxRuntimeNative'),
      'prepare-resources.mjs must define copyOnnxRuntimeNative() to ship onnxruntime-node for the current platform'
    );
    assert.ok(
      prepareResourcesJs.includes('copyOnnxRuntimeNative()'),
      'prepare-resources.mjs must invoke copyOnnxRuntimeNative() in the main flow'
    );
  });

  it('should whitelist the binding and the darwin soname dylib by literal name', () => {
    assert.ok(
      prepareResourcesJs.includes("'onnxruntime_binding.node'") || prepareResourcesJs.includes('"onnxruntime_binding.node"'),
      'must copy onnxruntime_binding.node (the N-API binding ort-node loads)'
    );
    assert.ok(
      prepareResourcesJs.includes("'libonnxruntime.1.dylib'") || prepareResourcesJs.includes('"libonnxruntime.1.dylib"'),
      'darwin must ship libonnxruntime.1.dylib (the soname the binding links via @rpath)'
    );
  });

  it('should copy onnxruntime-common too (binding.js runtime-requires it)', () => {
    assert.ok(
      prepareResourcesJs.includes("'onnxruntime-common'") || prepareResourcesJs.includes('"onnxruntime-common"'),
      'must copy onnxruntime-common — ort-node dist/binding.js does a bare require of it at runtime'
    );
  });

  it('should whitelist win32 to binding + onnxruntime.dll (DML trio pruned)', () => {
    assert.ok(
      prepareResourcesJs.includes("'onnxruntime.dll'") || prepareResourcesJs.includes('"onnxruntime.dll"'),
      'win32 must ship onnxruntime.dll (the CPU EP implementation)'
    );
    assert.ok(
      prepareResourcesJs.includes('DirectML.dll'),
      'prepare-resources.mjs should name DirectML.dll in the prune rationale (PE import table: dynamic load only)'
    );
  });

  it('should ship sharp (transformers 顶层 import，原生平台包必须同层就位)', () => {
    assert.ok(
      prepareResourcesJs.includes("'sharp'") || prepareResourcesJs.includes('"sharp"'),
      'must copy sharp — @huggingface/transformers 静态 import sharp，缺包=整个模块 init 失败=向量静默降级'
    );
    assert.ok(
      prepareResourcesJs.includes('optionalDependencies'),
      'must derive the @img platform-package list from sharp 的 optionalDependencies 声明集（CI 实锤：硬编码 libvips 在 win32 不存在）'
    );
    assert.ok(
      prepareResourcesJs.includes("'sharp'") &&
        /external:\s*\[[^\]]*'sharp'[^\]]*\]/.test(prepareResourcesJs),
      'esbuild 必须把 sharp 设为 external——内联进 bundle 会丢 @img 平台包解析基点'
    );
  });

  it('should resolve shared-name deps from the parent package own pnpm group (终审 Important：readdir 碰运气=打包形态独有漂移)', () => {
    assert.ok(
      prepareResourcesJs.includes('function findGroupDepDir'),
      'prepare-resources.mjs must define findGroupDepDir() — sharp 声明 semver ^7.8.5 而 store 里有 6 个 semver，findPackageDir 的 readdir 顺序不可依赖'
    );
    assert.ok(
      (prepareResourcesJs.match(/findGroupDepDir\(/g) || []).length >= 3,
      'findGroupDepDir must be used for the group-owned deps (sharp 三依赖 + ort-common) — 至少 3 处调用'
    );
  });

  it('should reference the vec-packaging slice context', () => {
    assert.ok(
      prepareResourcesJs.includes('vec-packaging'),
      'prepare-resources.mjs should mention vec-packaging so future edits find the constraint'
    );
  });
});

// Integration: 若 prepare 已实际跑过（resources/daemon/daemon.mjs 存在），原生二进制
// 必须按本平台就位。fresh checkout 未 build 时 skip（与 trash-binaries 同约定）。
describe('resources/daemon: onnxruntime native present after prepare (integration)', () => {
  const daemonBundle = path.join(resourcesDaemonDir, 'daemon.mjs');
  const hasBundle = existsSync(daemonBundle);
  const ortNodeDest = path.join(resourcesDaemonDir, 'node_modules', 'onnxruntime-node');

  it('binding exists for the current platform/arch', { skip: !hasBundle }, () => {
    const binding = path.join(
      ortNodeDest, 'bin', 'napi-v6', process.platform, process.arch, 'onnxruntime_binding.node'
    );
    assert.ok(
      existsSync(binding),
      `${binding} must exist after prepare — 打包形态 daemon.mjs 的顶层 require("onnxruntime-node") 缺它即整体失败`
    );
  });

  it('win32: ships binding + onnxruntime.dll only (DirectML trio pruned)', { skip: !hasBundle || process.platform !== 'win32' }, () => {
    const dir = path.join(ortNodeDest, 'bin', 'napi-v6', 'win32', process.arch);
    assert.ok(existsSync(path.join(dir, 'onnxruntime.dll')), 'onnxruntime.dll must ship (CPU EP)');
    for (const f of ['DirectML.dll', 'dxcompiler.dll', 'dxil.dll']) {
      assert.ok(
        !existsSync(path.join(dir, f)),
        `${f} must not ship — CPU-only 路不需要（静态导入表无引用，DML 是运行时动态加载），三件套白送 ~38MB`
      );
    }
  });

  it('darwin: ships only the soname dylib, not its byte-identical twin', { skip: !hasBundle || process.platform !== 'darwin' }, () => {
    const dir = path.join(ortNodeDest, 'bin', 'napi-v6', 'darwin', process.arch);
    assert.ok(existsSync(path.join(dir, 'libonnxruntime.1.dylib')), 'soname dylib must ship');
    assert.ok(
      !existsSync(path.join(dir, 'libonnxruntime.1.30.0.dylib')),
      'libonnxruntime.1.30.0.dylib is byte-identical to libonnxruntime.1.dylib — shipping both wastes 44.6MB'
    );
  });

  it('ships no foreign platform/arch dirs (全平台 293MB 不进包)', { skip: !hasBundle }, () => {
    const napi = path.join(ortNodeDest, 'bin', 'napi-v6');
    if (!existsSync(napi)) return; // 由上一条用例报告缺失
    for (const plat of readdirSync(napi)) {
      assert.ok(
        plat === process.platform,
        `foreign platform dir shipped: ${plat} (only ${process.platform} belongs in this package)`
      );
      for (const arch of readdirSync(path.join(napi, plat))) {
        assert.ok(
          arch === process.arch,
          `foreign arch dir shipped: ${plat}/${arch} (only ${process.arch} belongs in this package)`
        );
      }
    }
  });

  it('package.json + dist present for main resolution; onnxruntime-common present', { skip: !hasBundle }, () => {
    assert.ok(
      existsSync(path.join(ortNodeDest, 'package.json')),
      'onnxruntime-node/package.json must ship — require() needs it to resolve main: dist/index.js'
    );
    assert.ok(
      existsSync(path.join(ortNodeDest, 'dist', 'index.js')),
      'onnxruntime-node/dist must ship (binding.js + index.js)'
    );
    assert.ok(
      existsSync(path.join(resourcesDaemonDir, 'node_modules', 'onnxruntime-common', 'package.json')),
      'onnxruntime-common must ship next to onnxruntime-node — binding.js bare-requires it at runtime'
    );
  });

  it('shipped semver/onnxruntime-common come from the consumer own pnpm group (版本确定性)', { skip: !hasBundle }, () => {
    const nm = path.join(resourcesDaemonDir, 'node_modules');
    const pnpmDir = path.resolve(__dirname, '../../../node_modules/.pnpm');
    if (!existsSync(pnpmDir)) return;
    // sharp 组里的 semver（^7.8.5 的真身）——shipped 必须是它，不是 readdir 碰到的任意一个
    const sharpGroup = readdirSync(pnpmDir).find((e) => e.startsWith('sharp@'));
    if (sharpGroup) {
      const expected = JSON.parse(readFileSync(path.join(pnpmDir, sharpGroup, 'node_modules', 'semver', 'package.json'), 'utf-8')).version;
      const shipped = JSON.parse(readFileSync(path.join(nm, 'semver', 'package.json'), 'utf-8')).version;
      assert.equal(
        shipped, expected,
        `shipped semver=${shipped} 但 sharp 自己 pnpm 组的是 ${expected}——copySharp 必须从消费方的组解析（终审 Important：readdir 碰运气）`
      );
    }
    // ort-node 组里的 onnxruntime-common——同理
    const ortGroup = readdirSync(pnpmDir).find((e) => e.startsWith('onnxruntime-node@'));
    if (ortGroup) {
      const expected = JSON.parse(readFileSync(path.join(pnpmDir, ortGroup, 'node_modules', 'onnxruntime-common', 'package.json'), 'utf-8')).version;
      const shipped = JSON.parse(readFileSync(path.join(nm, 'onnxruntime-common', 'package.json'), 'utf-8')).version;
      assert.equal(
        shipped, expected,
        `shipped onnxruntime-common=${shipped} 但 ort-node 组内的是 ${expected}——binding.js 的消费方组才是真值源`
      );
    }
  });

  it('sharp 的 @img 平台包按其 optionalDependencies 声明集进包（CI 实锤：win32 无独立 libvips 包，DLL 在 binding 内）', { skip: !hasBundle }, () => {
    const nm = path.join(resourcesDaemonDir, 'node_modules');
    assert.ok(existsSync(path.join(nm, 'sharp', 'package.json')), 'sharp must ship');
    const pnpmDir = path.resolve(__dirname, '../../../node_modules/.pnpm');
    const sharpGroup = existsSync(pnpmDir)
      ? readdirSync(pnpmDir).find((e) => e.startsWith('sharp@'))
      : null;
    if (!sharpGroup) return; // 非 pnpm 布局（不应发生）；由文本断言兜底
    const declared = JSON.parse(
      readFileSync(path.join(pnpmDir, sharpGroup, 'node_modules', 'sharp', 'package.json'), 'utf-8')
    ).optionalDependencies ?? {};
    const wanted = Object.keys(declared).filter((n) => n.endsWith(`-${process.platform}-${process.arch}`));
    assert.ok(wanted.length >= 1, `sharp 必须为 ${process.platform}/${process.arch} 声明至少一个平台包`);
    for (const name of wanted) {
      assert.ok(
        existsSync(path.join(nm, ...name.split('/'), 'package.json')),
        `${name} must ship（按声明集拷贝；darwin/linux 有独立 libvips 包，win32 没有）`
      );
    }
  });
});
