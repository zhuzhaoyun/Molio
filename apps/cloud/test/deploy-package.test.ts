// apps/cloud/test/deploy-package.test.ts
// deploy-package.mjs 的运行时缓存步骤（2026-12-22 首次打包 EISDIR）。
//
// 背景：脚本把 linux-x64 Node 解出来后落到 .runtime-cache/node-<版本>-linux-x64。
// 旧实现把 tarball 直接解进 .runtime-cache，展开出的目录恰好与这个缓存文件同名，
// 随后的 rename 撞上目录报 EISDIR。只有缓存里已有二进制的机器才走不到这段，所以
// 脚本写出来四个月都没暴露；换机器首次打包必挂，还会留下一个同名目录挡住下一次。
//
// 这里在沙箱里跑真实脚本（--skip-build，不构建业务代码）：假的 package.json 没有
// 依赖，npm install 不需要联网；Node tarball 用一个内容已知的小文件伪造。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { inflateRawSync } from 'node:zlib';

/** 测试编译到 dist/test/，被测脚本是 apps/cloud/scripts/ 下的源码。 */
const SCRIPT = fileURLToPath(new URL('../../scripts/deploy-package.mjs', import.meta.url));

function nodeVersion(): string {
  const version = /const NODE_VERSION = '([^']+)'/.exec(fs.readFileSync(SCRIPT, 'utf8'))?.[1];
  assert.ok(version, 'deploy-package.mjs 里应有 NODE_VERSION 常量');
  return version;
}

/** 跟随脚本常量：升级内置 Node 版本时测试不用改。 */
const CACHE_NAME = `node-${nodeVersion()}-linux-x64`;

interface Sandbox {
  root: string;
  /** 脚本的 .runtime-cache */
  cacheDir: string;
  /** 脚本认定的缓存二进制路径 */
  cachedBin: string;
  tarball: string;
  zip: string;
}

/** 复刻脚本按自身位置推导的目录：REPO_ROOT/apps/cloud/{scripts,dist} 与 packages/contracts。 */
function makeSandbox(): Sandbox {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'molio-deploy-package-'));
  const cloud = path.join(root, 'apps', 'cloud');
  fs.mkdirSync(path.join(cloud, 'scripts'), { recursive: true });
  fs.copyFileSync(SCRIPT, path.join(cloud, 'scripts', 'deploy-package.mjs'));
  fs.writeFileSync(
    path.join(cloud, 'package.json'),
    JSON.stringify({ name: '@molio/cloud', version: '0.0.0', type: 'module' }),
  );
  fs.mkdirSync(path.join(cloud, 'dist', 'src'), { recursive: true });
  fs.writeFileSync(path.join(cloud, 'dist', 'src', 'index.js'), '');
  fs.mkdirSync(path.join(root, 'packages', 'contracts', 'dist'), { recursive: true });
  fs.writeFileSync(path.join(root, 'packages', 'contracts', 'dist', 'index.js'), '');
  const cacheDir = path.join(cloud, '.runtime-cache');
  return { root, cacheDir, cachedBin: path.join(cacheDir, CACHE_NAME), tarball: path.join(cacheDir, `${CACHE_NAME}.tar.gz`), zip: path.join(cloud, 'molio-cloud-deploy.zip') };
}

function withSandbox(body: (sb: Sandbox) => void): void {
  const sb = makeSandbox();
  try {
    body(sb);
  } finally {
    fs.rmSync(sb.root, { recursive: true, force: true });
  }
}

/** 造一个与官方包同结构的 tarball：node-<版本>-linux-x64/bin/node，内容为 binary。 */
function writeTarball(sb: Sandbox, binary: string): void {
  fs.mkdirSync(sb.cacheDir, { recursive: true });
  const staging = path.join(sb.root, 'fake-node');
  fs.mkdirSync(path.join(staging, CACHE_NAME, 'bin'), { recursive: true });
  fs.writeFileSync(path.join(staging, CACHE_NAME, 'bin', 'node'), binary);
  execFileSync('tar', ['-czf', sb.tarball, '-C', staging, `${CACHE_NAME}/bin/node`]);
  fs.rmSync(staging, { recursive: true, force: true });
}

function runPackage(sb: Sandbox): { status: number | null; output: string } {
  const res = spawnSync(
    process.execPath,
    [path.join(sb.root, 'apps', 'cloud', 'scripts', 'deploy-package.mjs'), '--skip-build'],
    {
      cwd: sb.root,
      encoding: 'utf8',
      timeout: 60_000,
      // 不联网，也不动开发者的真实 npm 缓存
      env: { ...process.env, npm_config_offline: 'true', npm_config_cache: path.join(sb.root, '.npm-cache') },
    },
  );
  return { status: res.status, output: `${res.stdout}\n${res.stderr}` };
}

/** 读出 zip 里的一个文件。脚本写出的 zip 每个文件都是 deflate（method 8），没有数据描述符。 */
function readZipEntry(zip: Buffer, name: string): string {
  const sig = Buffer.from([0x50, 0x4b, 0x03, 0x04]);
  const nameBuf = Buffer.from(name);
  for (let at = zip.indexOf(sig); at !== -1; at = zip.indexOf(sig, at + 1)) {
    const nameLen = zip.readUInt16LE(at + 26);
    const extraLen = zip.readUInt16LE(at + 28);
    if (zip.subarray(at + 30, at + 30 + nameLen).equals(nameBuf)) {
      const compressedSize = zip.readUInt32LE(at + 18);
      const start = at + 30 + nameLen + extraLen;
      return inflateRawSync(zip.subarray(start, start + compressedSize)).toString();
    }
  }
  throw new Error(`zip 里没有 ${name}`);
}

test('deploy-package：首次打包，缓存为空时从 tarball 解出运行时并落到缓存路径', () =>
  withSandbox((sb) => {
    const binary = 'fake-node-from-tarball\n';
    writeTarball(sb, binary);

    const run = runPackage(sb);

    assert.equal(run.status, 0, `首次打包应成功，实际输出：\n${run.output}`);
    assert.ok(fs.statSync(sb.cachedBin).isFile(), '缓存路径上应是文件，不是目录');
    assert.equal(fs.readFileSync(sb.cachedBin, 'utf8'), binary);
    assert.equal(readZipEntry(fs.readFileSync(sb.zip), 'runtime/node'), binary, '包里的 runtime/node 应是刚解出的二进制');
    assert.deepEqual(
      fs.readdirSync(sb.cacheDir),
      [CACHE_NAME],
      '缓存目录只留二进制：tarball 与解包临时目录都要清掉',
    );
  }));

test('deploy-package：缓存命中时直接复用，不需要 tarball', () =>
  withSandbox((sb) => {
    const cached = 'fake-node-from-previous-build\n';
    fs.mkdirSync(sb.cacheDir, { recursive: true });
    fs.writeFileSync(sb.cachedBin, cached);

    const run = runPackage(sb);

    assert.equal(run.status, 0, `应成功，实际输出：\n${run.output}`);
    assert.match(run.output, /使用缓存 Node 运行时/);
    assert.equal(readZipEntry(fs.readFileSync(sb.zip), 'runtime/node'), cached);
    assert.equal(fs.readFileSync(sb.cachedBin, 'utf8'), cached, '命中的缓存不应被改动');
  }));

test('deploy-package：缓存路径上是旧版失败留下的同名目录时，清掉重新解包', () =>
  withSandbox((sb) => {
    const binary = 'fake-node-from-tarball\n';
    writeTarball(sb, binary);
    // 旧版脚本解进 .runtime-cache 后在 rename 处崩溃，留下的就是这个目录
    fs.mkdirSync(path.join(sb.cachedBin, 'bin'), { recursive: true });
    fs.writeFileSync(path.join(sb.cachedBin, 'bin', 'node'), 'stale-half-extracted\n');

    const run = runPackage(sb);

    assert.equal(run.status, 0, `应自愈后成功，实际输出：\n${run.output}`);
    assert.ok(fs.statSync(sb.cachedBin).isFile(), '同名目录应被换成文件');
    assert.equal(fs.readFileSync(sb.cachedBin, 'utf8'), binary);
    assert.equal(readZipEntry(fs.readFileSync(sb.zip), 'runtime/node'), binary);
    assert.deepEqual(fs.readdirSync(sb.cacheDir), [CACHE_NAME]);
  }));

test('deploy-package：tarball 损坏时明确报错，不留下半成品缓存', () =>
  withSandbox((sb) => {
    fs.mkdirSync(sb.cacheDir, { recursive: true });
    fs.writeFileSync(sb.tarball, 'this is not a gzip tarball');

    const run = runPackage(sb);

    assert.notEqual(run.status, 0, '应失败');
    assert.match(run.output, /tar 解包失败/);
    assert.equal(fs.existsSync(sb.cachedBin), false, '失败时不应留下缓存文件或目录');
    assert.deepEqual(
      fs.readdirSync(sb.cacheDir),
      [`${CACHE_NAME}.tar.gz`],
      '只保留 tarball 供排查，解包临时目录要清掉',
    );
  }));
