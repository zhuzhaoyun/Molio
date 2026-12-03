/**
 * vec-size-report 纯逻辑单测（切片④）：向量相关文件分类与未压缩 tripwire。
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { classifyVecPath, TRIPWIRE_BYTES, overTripwire } from '../scripts/lib/vec-size-lib.mjs';

describe('classifyVecPath：资源路径 → 向量体积记账分类', () => {
  it('onnxruntime-node（原生二进制包）→ ort-native', () => {
    assert.equal(
      classifyVecPath('daemon/node_modules/onnxruntime-node/bin/napi-v6/darwin/arm64/onnxruntime_binding.node'),
      'ort-native'
    );
    assert.equal(classVec('daemon/node_modules/onnxruntime-node/package.json'), 'ort-native');
  });

  it('onnxruntime-common → ort-common', () => {
    assert.equal(classifyVecPath('daemon/node_modules/onnxruntime-common/dist/cjs/index.js'), 'ort-common');
  });

  it('daemon 目录下的 .wasm → wasm', () => {
    assert.equal(classifyVecPath('daemon/ort-wasm-simd-threaded.asyncify.wasm'), 'wasm');
  });

  it('sharp 及其 @img 平台包/依赖 → sharp（transformers 必需品，切片④ 实锤）', () => {
    assert.equal(classifyVecPath('daemon/node_modules/sharp/lib/index.js'), 'sharp');
    assert.equal(classifyVecPath('daemon/node_modules/@img/sharp-darwin-arm64/index.cjs'), 'sharp');
    assert.equal(classifyVecPath('daemon/node_modules/@img/sharp-libvips-darwin-arm64/lib/libvips.dylib'), 'sharp');
    assert.equal(classifyVecPath('daemon/node_modules/detect-libc/lib/detect-libc.js'), 'sharp');
    assert.equal(classifyVecPath('daemon/node_modules/semver/index.js'), 'sharp');
    assert.equal(classifyVecPath('daemon/node_modules/@img/colour/xxx.js'), 'sharp');
  });

  it('其余一律不计（daemon.mjs / better-sqlite3 / web / skills 等）', () => {
    assert.equal(classifyVecPath('daemon/daemon.mjs'), null);
    assert.equal(classifyVecPath('daemon/node_modules/better-sqlite3/build/Release/better_sqlite3.node'), null);
    assert.equal(classifyVecPath('web/index.html'), null);
    assert.equal(classifyVecPath('daemon/skills/x/SKILL.md'), null);
    assert.equal(classifyVecPath('daemon/node_modules/qrcode/lib/index.js'), null);
  });

  // 反斜杠（win 打包形态扫描时 readdirSync 归一为 /，这里钉跨平台约定）
  it('路径分隔符归一（\\ 也认）', () => {
    assert.equal(classifyVecPath('daemon\\node_modules\\onnxruntime-common\\package.json'), 'ort-common');
  });
});

function classVec(p) {
  return classifyVecPath(p);
}

describe('TRIPWIRE：未压缩 130MB 闸', () => {
  it('常量 = 130MiB', () => {
    assert.equal(TRIPWIRE_BYTES, 130 * 1024 * 1024);
  });
  it('overTripwire 阈值判定', () => {
    assert.equal(overTripwire(130 * 1024 * 1024), false); // 恰好等于不算超
    assert.equal(overTripwire(130 * 1024 * 1024 + 1), true);
    assert.equal(overTripwire(45 * 1024 * 1024 + 26 * 1024 * 1024), false); // mac 预期形态 ~71MB
  });
});
