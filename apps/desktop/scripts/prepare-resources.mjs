/**
 * Prepare resources for electron-builder packaging.
 *
 * 1. Bundle the daemon into a single JS file using esbuild
 *    (better-sqlite3 is external — it's a native module)
 * 2. Copy runtime dependencies to resources/daemon/node_modules/
 * 3. Download Electron prebuilt binary for better-sqlite3 (no C++ build tools needed)
 * 4. Copy the web build to resources/web/
 */

import { build } from 'esbuild';
import { cpSync, mkdirSync, existsSync, readdirSync, readFileSync, rmSync, mkdtempSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { execFileSync } from 'node:child_process';
import { join, resolve, dirname, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
// 打包守卫（trash-binaries.test.js）与本脚本共用同一份扫描实现——拷贝什么、查什么不许分叉。
import { findUrlLiterals, isSkipped } from './lib/daemon-url-literals.mjs';
import { createRequire } from 'node:module';

const __dirname = dirname(fileURLToPath(import.meta.url));
const desktopDir = resolve(__dirname, '..');
const resourcesDir = join(desktopDir, 'resources');
const monorepoRoot = resolve(desktopDir, '..', '..');

// Paths
const daemonDir = resolve(desktopDir, '..', 'daemon');
const webDir = resolve(desktopDir, '..', 'web');

/** Find a package's actual directory in pnpm's node_modules */
function findPackageDir(pkgName) {
  // Check pnpm store (.pnpm directory)
  const pnpmDir = join(monorepoRoot, 'node_modules', '.pnpm');
  if (existsSync(pnpmDir)) {
    const entries = readdirSync(pnpmDir);
    for (const entry of entries) {
      const candidate = join(pnpmDir, entry, 'node_modules', pkgName);
      if (existsSync(candidate)) return candidate;
    }
  }
  // Fallback: check hoisted node_modules
  const hoisted = join(monorepoRoot, 'node_modules', pkgName);
  if (existsSync(hoisted)) return hoisted;
  return null;
}

/**
 * Resolve a package's OWN pnpm group dir (vec-packaging, 终审 Important).
 *
 * findPackageDir 用 readdir 扫整个 .pnpm——同名包出现在多个虚拟组里（嵌套在别的
 * 包的 node_modules 下）时捡到哪个看文件系统序：实测 findPackageDir('sharp')
 * 命中的是 transformers 组里的嵌套副本，不是 .pnpm/sharp@… 的真身；而真身组里
 * 才有 sharp 声明的确切依赖（semver ^7.8.5 等）。自己的组以「包名@版本」开头
 * （scoped 包 @img/colour → @img+colour@…），确定性定位。
 */
function findOwnGroupDir(pkgName) {
  const pnpmDir = join(monorepoRoot, 'node_modules', '.pnpm');
  if (!existsSync(pnpmDir)) return null;
  // store 条目保留前导 @（'@img+colour@1.1.0'）——scoped 包前缀须带 @（CI 实锤：
  // 剥掉后 scoped 包永远 miss，靠 findPackageDir 兜底继续碰运气）
  const prefix = `${pkgName.startsWith('@') ? '@' : ''}${pkgName.replace(/^@/, '').replace('/', '+')}@`;
  for (const entry of readdirSync(pnpmDir)) {
    if (!entry.startsWith(prefix)) continue;
    const candidate = join(pnpmDir, entry, 'node_modules', pkgName);
    if (existsSync(candidate)) return candidate;
  }
  return null;
}

/**
 * Resolve a dep from CONSUMER's own pnpm group（真值源＝消费方组内嵌套副本——
 * store 里同名多版本（semver 6 个、onnxruntime-common 2 个）时 readdir 碰运气
 * ＝打包形态独有漂移，dev 的 pnpm 嵌套解析永远给消费方声明的那个）。
 */
function findGroupDepDir(consumerName, depName) {
  const own = findOwnGroupDir(consumerName);
  if (own) {
    const candidate = join(dirname(own), depName);
    if (existsSync(candidate)) return candidate;
  }
  return findPackageDir(depName);
}

function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

// Provide shims so that CJS modules bundled into the ESM output can call
// require() (for Node.js built-ins) and reference __dirname/__filename.
// Without __dirname, the Lark SDK's getSdkVersion() throws
// "ReferenceError: __dirname is not defined in ES module scope" at import
// time, crashing daemon startup. The SDK is fault-tolerant: when the
// resolved paths don't point at its own package.json, it falls back to
// 'unknown' — so pointing __dirname at the bundle's directory is fine.
const ESM_SHIM_BANNER = `import { createRequire as __molioCreateRequire } from 'module'; import { fileURLToPath as __molioFileURLToPath } from 'url'; import { dirname as __molioDirname } from 'path'; const require = __molioCreateRequire(import.meta.url); const __filename = __molioFileURLToPath(import.meta.url); const __dirname = __molioDirname(__filename);`;

async function bundleDaemon() {
  console.log('Bundling daemon...');

  const entryPoint = join(daemonDir, 'dist', 'src', 'index.js');
  // Use .mjs extension so Node.js (via ELECTRON_RUN_AS_NODE) parses it as ESM.
  // A plain .js file without a package.json { "type": "module" } is treated as CJS,
  // causing SyntaxError on `import` statements.
  const outfile = join(resourcesDir, 'daemon', 'daemon.mjs');

  mkdirSync(dirname(outfile), { recursive: true });

  await build({
    entryPoints: [entryPoint],
    bundle: true,
    platform: 'node',
    target: 'node24',
    format: 'esm',
    outfile,
    // sharp：transformers 顶层静态 import（vec-packaging）。内联会把 @img 平台
    // 原生包的解析基点丢进 bundle——必须 external＋resources 同层拷贝（copySharp）。
    external: ['better-sqlite3', 'qrcode', 'sharp'],
    banner: { js: ESM_SHIM_BANNER },
    logLevel: 'info',
  });

  console.log('Daemon bundled.');
}

/**
 * Copy the onnxruntime WASM siblings that the daemon bundle references via
 * import.meta.url.
 *
 * 检索三期切片②起，vault-vec（TransformersEmbedder 的动态 import）进入 daemon
 * bundle 的可达图，@huggingface/transformers → onnxruntime-web 的 .wasm 资产以
 * import.meta.url 兄弟引用出现在 daemon.mjs 里。守卫测试
 * apps/desktop/test/trash-binaries.test.js 会强制这些文件存在于 resources/daemon
 * （import.meta.url 在打包形态下解析到 daemon.mjs 同目录）。
 *
 * 与 copyTrashBinaries 同款手法；扫描 daemon.mjs 里的 .wasm 引用而非硬编码文件名，
 * ort 版本换资产不换步骤。找不到包时警告不打断（运行时懒加载失败只会让语义搜索
 * 降级纯字面，层 1 不受影响；但守卫测试会拦下缺文件的包体——这是有意的门禁）。
 * 体积记账（切片④ ≤80MB gate）：ort-wasm-simd-threaded.asyncify.wasm ≈ 26MB。
 */
function copyVecRuntimeAssets() {
  console.log('Copying vec runtime (onnxruntime-web) assets...');
  const daemonBundle = join(resourcesDir, 'daemon', 'daemon.mjs');
  if (!existsSync(daemonBundle)) {
    console.warn('  WARNING: daemon.mjs not found yet, skipping vec runtime assets');
    return;
  }
  const ortWeb = findPackageDir('onnxruntime-web');
  if (!ortWeb) {
    console.warn('  WARNING: onnxruntime-web not found, semantic search will degrade in packaged app');
    return;
  }
  const dist = join(ortWeb, 'dist');
  if (!existsSync(dist)) {
    console.warn(`  WARNING: onnxruntime-web/dist not found at ${dist}`);
    return;
  }
  // 与打包守卫同一份提取器：new URL('<literal>', import.meta.url) 兄弟引用中
  // 未被内联的（isSkipped 之外），凡 onnxruntime-web/dist 能供的就地拷贝——
  // 现在是 ort wasm，未来 ort 换资产不换步骤。
  const src = readFileSync(daemonBundle, 'utf-8');
  const referenced = [...new Set(findUrlLiterals(src).filter((l) => !isSkipped(l)))];
  if (referenced.length === 0) return; // bundle 未含向量路
  const destDir = join(resourcesDir, 'daemon');
  mkdirSync(destDir, { recursive: true });
  for (const name of referenced) {
    const asset = join(dist, name);
    if (!existsSync(asset)) {
      // 非本包供给的引用不拷贝也不拦——守卫测试会按引用逐一检查缺谁报谁
      continue;
    }
    cpSync(asset, join(destDir, name), { dereference: true });
    console.log(`  Copied ${name}`);
  }
}

/**
 * Bundle the vault scan worker separately.
 *
 * daemon.mjs is a single-file bundle, so `new Worker(new URL('./vault-worker-entry.js',
 * import.meta.url))` inside it would point at a file that does not exist in
 * resources/daemon/. The worker therefore needs its own bundle sitting next to
 * daemon.mjs; core/vault-worker.ts probes vault-worker-entry.{mjs,js,ts} in the
 * same directory and picks whichever exists (.mjs in the packaged app).
 */
async function bundleVaultWorker() {
  console.log('Bundling vault worker...');

  const entryPoint = join(daemonDir, 'dist', 'src', 'core', 'vault-worker-entry.js');
  const outfile = join(resourcesDir, 'daemon', 'vault-worker-entry.mjs');

  mkdirSync(dirname(outfile), { recursive: true });

  await build({
    entryPoints: [entryPoint],
    bundle: true,
    platform: 'node',
    target: 'node24',
    format: 'esm',
    outfile,
    // sharp 同 daemon bundle：本 worker 现在够不到 transformers，external 只是
    // 防御（哪天 worker 引了向量路，别在打包形态再炸一次）。
    external: ['better-sqlite3', 'qrcode', 'sharp'],
    banner: { js: ESM_SHIM_BANNER },
    logLevel: 'info',
  });

  console.log('Vault worker bundled.');
}

/**
 * Bundle monitoring.js (and its @arms/rum-electron dependency tree) into a
 * single ESM file under src/.
 *
 * Why: electron-builder does not reliably traverse pnpm's .pnpm symlink tree
 * to collect transitive deps like @babel/runtime — at runtime, the SDK's
 * require('@babel/runtime/helpers/interopRequireDefault') fails inside app.asar.
 * Bundling inlines all transitive deps into one file, sidestepping the issue.
 *
 * WASM (minidump processor) is Base64-embedded in the SDK JS, so no separate
 * .wasm files need to be shipped.
 */
async function bundleMonitoring() {
  console.log('Bundling monitoring...');

  const entryPoint = join(desktopDir, 'src', 'monitoring.js');
  const outfile = join(desktopDir, 'src', 'monitoring-bundle.mjs');

  await build({
    entryPoints: [entryPoint],
    bundle: true,
    platform: 'node',
    target: 'node24',
    format: 'esm',
    outfile,
    // Inline @arms/rum-electron and all its transitive deps (@arms/rum-core,
    // @babel/runtime, etc.). Only `electron` stays external — it's provided
    // by the Electron runtime.
    external: ['electron'],
    banner: {
      js: `import { createRequire as __molioCreateRequire } from 'module'; import { fileURLToPath as __molioFileURLToPath } from 'url'; import { dirname as __molioDirname } from 'path'; const require = __molioCreateRequire(import.meta.url); const __filename = __molioFileURLToPath(import.meta.url); const __dirname = __molioDirname(__filename);`,
    },
    logLevel: 'info',
  });

  console.log('Monitoring bundled.');
}

function copyNativeDependencies() {
  console.log('Copying native dependencies...');

  const destNodeModules = join(resourcesDir, 'daemon', 'node_modules');
  mkdirSync(destNodeModules, { recursive: true });

  // Copy better-sqlite3 — only runtime files (lib + package.json).
  // The native .node binary will be downloaded separately via prebuild-install
  // targeting Electron's ABI (no Visual Studio needed).
  const sqliteSrc = findPackageDir('better-sqlite3');
  if (sqliteSrc) {
    const sqliteDest = join(destNodeModules, 'better-sqlite3');
    mkdirSync(sqliteDest, { recursive: true });
    cpSync(join(sqliteSrc, 'package.json'), join(sqliteDest, 'package.json'));
    cpSync(join(sqliteSrc, 'lib'), join(sqliteDest, 'lib'), { recursive: true, dereference: true });
    console.log('  Copied better-sqlite3 (runtime files)');
  } else {
    console.warn('  WARNING: better-sqlite3 not found');
  }

  // Copy bindings + file-uri-to-path (dependencies of better-sqlite3)
  for (const pkg of ['bindings', 'file-uri-to-path']) {
    const src = findPackageDir(pkg);
    if (!src) {
      console.warn(`  WARNING: ${pkg} not found, skipping`);
      continue;
    }
    const dest = join(destNodeModules, pkg);
    cpSync(src, dest, { recursive: true, dereference: true });
    console.log(`  Copied ${pkg}`);
  }

  // qrcode is CommonJS and calls require('fs') inside its PNG renderer.
  // Keep it external so Electron's embedded Node.js loads it as normal CJS
  // instead of letting esbuild inline it into the ESM daemon bundle.
  for (const pkg of ['qrcode', 'dijkstrajs', 'pngjs']) {
    const src = findPackageDir(pkg);
    if (!src) {
      console.warn(`  WARNING: ${pkg} not found, skipping`);
      continue;
    }
    const dest = join(destNodeModules, pkg);
    cpSync(src, dest, { recursive: true, dereference: true });
    console.log(`  Copied ${pkg}`);
  }
}

/**
 * Copy the onnxruntime-node native runtime for THIS platform only (vec-packaging).
 *
 * daemon.mjs（esbuild 单文件）里 transformers.node 入口的
 * requireFromHere("onnxruntime-node") 是顶层裸 require、无 try/catch——打包形态缺包
 * 则整个 transformers import 直接死（无 wasm 回退），向量路静默降级纯字面。
 * daemon.mjs 的 createRequire(import.meta.url) 从 resources/daemon/ 向上查找
 * node_modules，所以包放 resources/daemon/node_modules/（与 better-sqlite3 同款布局，
 * electron-builder 的 extraResources 全量带走、asar 之外可 dlopen）。
 *
 * 体积纪律（≤80MB 安装包增量闸）：
 *   - 只拷 process.platform/process.arch 子目录——全平台 bin 共 293MB 不进包；
 *   - darwin 白名单只拷 binding＋soname dylib：onnxruntime_binding.node 经
 *     @rpath/libonnxruntime.1.dylib 链接（otool 实测），与 libonnxruntime.1.30.0.dylib
 *     字节相同（md5 一致）——拷两个＝白送 44.6MB；
 *   - win32 白名单只拷 binding＋onnxruntime.dll：PE 静态导入表（objdump -p 实测）只有
 *     OS/CRT 依赖，DirectML.dll/dxcompiler.dll/dxil.dll 均为 DML EP 运行时动态加载——
 *     我们只走 CPU EP，三件套白送 ~38MB，剪；
 *   - linux 无发版目标，整目录拷（不设白名单，反正没人打 linux 包）。
 *
 * 守卫：apps/desktop/test/vec-native-binaries.test.js（拷什么、查什么不许分叉）。
 * 与 copyVecRuntimeAssets 同约定：找不到包时 warn 不打断，守卫测试兜底门禁。
 */
function copyOnnxRuntimeNative() {
  console.log('Copying onnxruntime-node native runtime (vec-packaging)...');
  const src = findOwnGroupDir('onnxruntime-node') ?? findPackageDir('onnxruntime-node');
  if (!src) {
    console.warn('  WARNING: onnxruntime-node not found, vector search will be dead in packaged app');
    return;
  }
  const dest = join(resourcesDir, 'daemon', 'node_modules', 'onnxruntime-node');
  mkdirSync(dest, { recursive: true });

  cpSync(join(src, 'package.json'), join(dest, 'package.json'));
  // dist 纯 JS（约 52K）：require() 经 main: dist/index.js 解析到 binding.js
  for (const f of readdirSync(join(src, 'dist'))) {
    if (f.endsWith('.map')) continue;
    cpSync(join(src, 'dist', f), join(dest, 'dist', f), { dereference: true });
  }

  const platDir = join(src, 'bin', 'napi-v6', process.platform, process.arch);
  if (!existsSync(platDir)) {
    console.warn(`  WARNING: ${platDir} not found, vector search will be dead in packaged app`);
    return;
  }
  const destPlatDir = join(dest, 'bin', 'napi-v6', process.platform, process.arch);
  mkdirSync(destPlatDir, { recursive: true });
  const PLATFORM_WHITELIST = {
    darwin: new Set(['onnxruntime_binding.node', 'libonnxruntime.1.dylib']),
    win32: new Set(['onnxruntime_binding.node', 'onnxruntime.dll']),
  };
  const whitelist = PLATFORM_WHITELIST[process.platform];
  let copied = 0;
  for (const f of readdirSync(platDir)) {
    if (whitelist && !whitelist.has(f)) {
      console.log(`  Skipped ${f} (not needed by the CPU-only path; see whitelist rationale above)`);
      continue;
    }
    cpSync(join(platDir, f), join(destPlatDir, f), { dereference: true });
    copied += statSync(join(destPlatDir, f)).size;
  }

  // ort-node 的 dist/binding.js 运行时裸 require('onnxruntime-common')——必须同层就位。
  // 版本取 ort-node 自己组内的嵌套副本（store 里另有 1.31.0-dev，readdir 碰运气不行）
  const commonSrc = findGroupDepDir('onnxruntime-node', 'onnxruntime-common');
  if (commonSrc) {
    const commonDest = join(resourcesDir, 'daemon', 'node_modules', 'onnxruntime-common');
    mkdirSync(commonDest, { recursive: true });
    for (const entry of readdirSync(commonSrc)) {
      if (entry === 'node_modules') continue;
      cpSync(join(commonSrc, entry), join(commonDest, entry), {
        recursive: true,
        dereference: true,
        filter: (s) => !s.endsWith('.map'),
      });
    }
  } else {
    console.warn('  WARNING: onnxruntime-common not found, ort-node binding will fail to load in packaged app');
  }

  console.log(
    `  Copied onnxruntime-node native (${(copied / 1024 / 1024).toFixed(1)}MB binaries for ${process.platform}/${process.arch})`
  );
}

/**
 * Copy sharp + its @img platform-native packages (vec-packaging).
 *
 * @huggingface/transformers 顶层静态 import sharp（图像预处理；文本嵌入不用它，
 * 但 import 失败＝整个 transformers 模块 init 死＝向量路静默降级纯字面——切片④
 * 打包冒烟实锤：dev 形态好、打包形态永远 pending，唯一症状一行错误都没有）。
 *
 * sharp 本体是 JS（esbuild 已设 external，运行时从 resources/daemon/node_modules
 * 解析），但它在运行时按平台加载 @img/sharp-<platform>-<arch>（binding）与
 * @img/sharp-libvips-<platform>-<arch>（libvips 动态库）——这两个必须按本平台
 * 拷到同层。体积记账：darwin ~18.3MB / win 类似（ Tripwire 130MiB 抓总量）。
 */
function copySharp() {
  console.log('Copying sharp (transformers image backend, vec-packaging)...');
  const destNodeModules = join(resourcesDir, 'daemon', 'node_modules');
  mkdirSync(destNodeModules, { recursive: true });

  const sharpSrc = findOwnGroupDir('sharp') ?? findPackageDir('sharp');
  if (!sharpSrc) {
    console.warn('  WARNING: sharp not found, transformers will fail to load in packaged app');
    return;
  }
  const sharpDest = join(destNodeModules, 'sharp');
  mkdirSync(sharpDest, { recursive: true });
  for (const entry of readdirSync(sharpSrc)) {
    if (entry === 'node_modules' || entry === 'src' || entry === 'install') continue;
    cpSync(join(sharpSrc, entry), join(sharpDest, entry), {
      recursive: true,
      dereference: true,
      filter: (s) => !s.endsWith('.map'),
    });
  }
  console.log('  Copied sharp (JS)');

  // sharp 的 JS 运行时依赖（bundle 里 import sharp 是静态顶层——daemon 启动即解析，
  // 缺一个依赖整个 daemon 起不来）。@img/colour 由 sharp/lib 间接 require。
  // 版本取 sharp 自己组内的嵌套副本（semver 在 store 里有 6 个版本，readdir 碰运气
  // =终审 Important 的打包形态独有漂移）
  for (const pkg of ['detect-libc', 'semver', '@img/colour']) {
    const src = findGroupDepDir('sharp', pkg);
    if (!src) {
      console.warn(`  WARNING: ${pkg} not found, sharp load will fail in packaged app`);
      continue;
    }
    const dest = join(destNodeModules, ...pkg.split('/'));
    mkdirSync(dirname(dest), { recursive: true });
    cpSync(src, dest, {
      recursive: true,
      dereference: true,
      filter: (s) => !s.endsWith('.map'),
    });
    console.log(`  Copied ${pkg}`);
  };

  // @img 平台包：按 sharp 自己 optionalDependencies 的声明集拷（CI 实锤 46835532816：
  // win32 没有独立 libvips 包——libvips DLL 打在 @img/sharp-win32-x64 内；darwin/linux
  // 才有 @img/sharp-libvips-*。硬编码平台清单会跟着 sharp 的打包方式漂移）。
  // 解析走 findGroupDepDir（真身组），不走 readdir 碰运气。
  const declared = JSON.parse(readFileSync(join(sharpSrc, 'package.json'), 'utf-8')).optionalDependencies ?? {};
  const platPkgs = Object.keys(declared).filter((n) => n.endsWith(`-${process.platform}-${process.arch}`));
  if (platPkgs.length === 0) {
    console.warn(`  WARNING: sharp declares no native package for ${process.platform}/${process.arch}`);
  }
  for (const pkg of platPkgs) {
    const src = findGroupDepDir('sharp', pkg);
    if (!src) {
      console.warn(`  WARNING: ${pkg} not found, sharp may fail to load in packaged app on ${process.platform}/${process.arch}`);
      continue;
    }
    const dest = join(destNodeModules, ...pkg.split('/'));
    mkdirSync(dirname(dest), { recursive: true });
    cpSync(src, dest, {
      recursive: true,
      dereference: true,
      filter: (s) => !s.endsWith('.map'),
    });
    console.log(`  Copied ${pkg}`);
  }
}

/**
 * Copy platform-specific binaries used by the `trash` package.
 *
 * esbuild inlines the `trash` JS source into daemon.mjs, but `trash` spawns
 * platform binaries located via `new URL('windows-trash.exe', import.meta.url)`
 * and `new URL('macos-trash', import.meta.url)`. After bundling, `import.meta.url`
 * points at `resources/daemon/daemon.mjs`, so the binaries must sit next to
 * daemon.mjs — otherwise deleting files/folders fails with ENOENT at spawn
 * time and the user sees "删除失败" with no error in the UI.
 *
 * Regression test: apps/desktop/test/trash-binaries.test.js
 * See: https://github.com/zhuzhaoyun/Molio/issues/80
 */
function copyTrashBinaries() {
  console.log('Copying trash platform binaries...');
  const trashSrc = findPackageDir('trash');
  if (!trashSrc) {
    console.warn('  WARNING: trash package not found, deletion will be broken in packaged app');
    return;
  }
  const trashLib = join(trashSrc, 'lib');
  const destDir = join(resourcesDir, 'daemon'); // daemon.mjs lives here; import.meta.url resolves here
  mkdirSync(destDir, { recursive: true });
  for (const bin of ['windows-trash.exe', 'macos-trash']) {
    const src = join(trashLib, bin);
    if (!existsSync(src)) {
      console.warn(`  WARNING: ${bin} not found in trash/lib, skipping`);
      continue;
    }
    cpSync(src, join(destDir, bin), { dereference: true });
    console.log(`  Copied ${bin}`);
  }
}

function downloadElectronPrebuilds() {
  console.log('Downloading Electron prebuilt native modules...');

  const require = createRequire(import.meta.url);
  const electronPkg = require('electron/package.json');
  const electronVersion = electronPkg.version;
  const sqliteSrc = findPackageDir('better-sqlite3');
  if (!sqliteSrc) {
    throw new Error('better-sqlite3 not found in node_modules');
  }

  const sqliteDest = join(resourcesDir, 'daemon', 'node_modules', 'better-sqlite3');

  // The temporary cwd has no node_modules. Resolve the pinned CLI from its
  // consumer before switching cwd so offline builds never ask npx to fetch it.
  const prebuildInstall = createRequire(join(sqliteSrc, 'package.json')).resolve('prebuild-install/bin.js');

  // Download Electron prebuild to a TEMP directory to avoid overwriting the
  // Node.js .node binary in the shared pnpm store. Previously, running
  // prebuild-install in the pnpm store directory replaced the Node.js ABI
  // binary with the Electron ABI binary, breaking daemon dev mode.
  const tempDir = mkdtempSync(join(tmpdir(), 'molio-electron-prebuild-'));
  const tempBuildRelease = join(tempDir, 'build', 'Release');
  mkdirSync(tempBuildRelease, { recursive: true });

  // Copy package.json so prebuild-install can determine the module version
  cpSync(join(sqliteSrc, 'package.json'), join(tempDir, 'package.json'));

  // 下载源多级回退（信创/国内网络原则，与 install.sh 一致）：默认走 GitHub
  // releases，全部失败后回退 npmmirror 二进制镜像。prebuild-install 用
  // npm_config_better_sqlite3_binary_host 覆盖下载 host（--mirror 参数无效）。
  // 也可用 MOLIO_PREBUILD_HOST 显式指定第一来源（如 CI 已配镜像时跳过 GitHub 尝试）。
  const sources = [
    { name: process.env.MOLIO_PREBUILD_HOST ? 'MOLIO_PREBUILD_HOST' : 'GitHub releases', host: process.env.MOLIO_PREBUILD_HOST || null, tries: 3 },
    { name: 'npmmirror', host: 'https://registry.npmmirror.com/-/binary/better-sqlite3', tries: 2 },
  ];
  let lastError = null;

  for (const source of sources) {
    let ok = false;
    for (let attempt = 1; attempt <= source.tries; attempt++) {
      try {
        execFileSync(process.execPath, [
          prebuildInstall, '--runtime', 'electron', '--target', electronVersion, '--arch', process.arch,
        ], {
          timeout: 120_000,
          windowsHide: true,
          cwd: tempDir,
          stdio: 'pipe',
          encoding: 'utf-8',
          env: {
            ...process.env,
            ...(source.host ? { npm_config_better_sqlite3_binary_host: source.host } : {}),
          },
        });
        lastError = null;
        ok = true;
        if (source.host) console.log(`  Downloaded via ${source.name}`);
        break;
      } catch (err) {
        lastError = err;
        if (attempt < source.tries) {
          const delay = attempt * 3000; // 3s, 6s
          console.warn(`  Attempt ${attempt}/${source.tries} (${source.name}) failed, retrying in ${delay / 1000}s...`);
          sleepSync(delay);
        }
      }
    }
    if (ok) break;
    console.warn(`  ${source.name} unreachable — trying next source`);
  }

  if (lastError) {
    rmSync(tempDir, { recursive: true, force: true });
    throw new Error(
      `Failed to download Electron prebuild for better-sqlite3 (GitHub + npmmirror both failed): ${lastError.stderr || lastError.message}\n` +
      `Tips:\n` +
      `  1. 设置代理再重试: export https_proxy=http://127.0.0.1:7890 && export http_proxy=http://127.0.0.1:7890\n` +
      `  2. 显式指定下载源: export MOLIO_PREBUILD_HOST=https://registry.npmmirror.com/-/binary/better-sqlite3\n` +
      `  3. 确认本地依赖完整: pnpm install --frozen-lockfile`
    );
  }

  // Copy the downloaded .node binary to the daemon resources
  const srcNode = join(tempBuildRelease, 'better_sqlite3.node');
  const destNode = join(sqliteDest, 'build', 'Release', 'better_sqlite3.node');
  if (!existsSync(srcNode)) {
    rmSync(tempDir, { recursive: true, force: true });
    throw new Error(`prebuild-install did not produce better_sqlite3.node at ${srcNode}`);
  }
  mkdirSync(dirname(destNode), { recursive: true });
  cpSync(srcNode, destNode);

  // Clean up temp directory
  rmSync(tempDir, { recursive: true, force: true });

  const stat = require('fs').statSync(destNode);
  console.log(`  ✅ Downloaded Electron prebuild for better-sqlite3 (Electron v${electronVersion}, ${(stat.size / 1024).toFixed(0)}KB)`);
}

function copyWebBuild() {
  console.log('Copying web build...');
  const webDist = join(webDir, 'dist');
  if (!existsSync(webDist)) {
    throw new Error(`Web build not found at ${webDist}. Run 'pnpm --filter @molio/web build' first.`);
  }
  const webResourcesDir = join(resourcesDir, 'web');
  cpSync(webDist, webResourcesDir, { recursive: true, dereference: true });

  // Asset paths in index.html use absolute paths (/assets/...) which the daemon
  // serves correctly from root, so no path rewriting is needed.

  console.log('Web build copied.');
}

/**
 * Copy built-in skill source files to resources/daemon/skills/.
 * The daemon's skill-installer reads these at runtime to install skills
 * into each vault's .claude/skills/ directory.
 */
function copySkillSources() {
  console.log('Copying skill sources...');
  const skillsSrc = join(daemonDir, 'src', 'tools', 'skills');
  if (!existsSync(skillsSrc)) {
    console.warn('  WARNING: skills source directory not found, skipping');
    return;
  }
  const skillsDest = join(resourcesDir, 'daemon', 'skills');
  cpSync(skillsSrc, skillsDest, { recursive: true, dereference: true });
  console.log('  Skill sources copied.');
}

/**
 * Copy the built-in sample vault into resources/daemon/sample-vault/.
 * daemon's resolveSampleVaultSourceDir() looks for `__dirname/sample-vault`
 * in packaged builds; without this the activation CTA fails with
 * "Sample vault source not found".
 */
function copySampleVaultSources() {
  console.log('Copying sample vault sources...');
  const sampleSrc = join(daemonDir, 'src', 'tools', 'sample-vault');
  if (!existsSync(sampleSrc)) {
    console.warn('  WARNING: sample vault source directory not found, skipping');
    return;
  }
  const sampleDest = join(resourcesDir, 'daemon', 'sample-vault');
  cpSync(sampleSrc, sampleDest, { recursive: true, dereference: true });
  console.log('  Sample vault sources copied.');
}

// The Node child runs outside app.asar. Keep the exact optional platform
// dependency next to sherpa's JS loader, including all sibling dylibs / DLLs.
function copyVoiceRuntime() {
  if (!['win32', 'darwin'].includes(process.platform)) return;
  const require = createRequire(import.meta.url);
  const dest = join(resourcesDir, 'voice');
  const wrapper = require.resolve('sherpa-onnx-node/package.json');
  const platform = process.platform === 'win32' ? 'win' : process.platform;
  const nativeName = 'sherpa-onnx-' + platform + '-' + process.arch;
  const native = createRequire(wrapper).resolve(nativeName + '/package.json');
  if (require(native).version !== require(wrapper).version) throw new Error('Mismatched sherpa binary');
  for (const pkg of [wrapper, native]) {
    cpSync(dirname(pkg), join(dest, 'node_modules', require(pkg).name), {
      recursive: true, dereference: true, filter: src => !src.endsWith(sep + 'node_modules'),
    });
  }
  cpSync(join(desktopDir, 'src', 'voice', 'worker.cjs'), join(dest, 'worker.cjs'));
  cpSync(join(desktopDir, 'voice-licenses'), join(dest, 'licenses'), {recursive:true});
}

// ─── Main ───

// Graceful skip: if daemon/web haven't been built yet (e.g. during `pnpm install`
// before `pnpm build`), exit cleanly. The build script will call this again.
const daemonDist = join(daemonDir, 'dist', 'src', 'index.js');
const webDistCheck = join(webDir, 'dist');
if (!existsSync(daemonDist) || !existsSync(webDistCheck)) {
  console.log('Skipping prepare: daemon or web not yet built. Will run during build step.');
  process.exit(0);
}

if (existsSync(resourcesDir)) {
  rmSync(resourcesDir, { recursive: true });
}
mkdirSync(resourcesDir, { recursive: true });

await bundleDaemon();
copyVecRuntimeAssets();
await bundleVaultWorker();
await bundleMonitoring();
copyNativeDependencies();
copyOnnxRuntimeNative();
copyVoiceRuntime();
copySharp();
copyTrashBinaries();
downloadElectronPrebuilds();
copyWebBuild();
copySkillSources();
copySampleVaultSources();

console.log('\nResources prepared successfully!');
