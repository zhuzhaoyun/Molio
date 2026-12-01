/**
 * 向量模型预载链单测（core/vec-preload.ts）。不拉真网络：下载器一律注入本地
 * http 假镜像（后续任务）；本文件只钉文件清单/目录/就绪判定的工程语义。
 */
import { test, describe, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  VEC_MODEL_FILES,
  VEC_MODEL_REVISION,
  vecModelsRoot,
  vecModelDir,
  isVecModelPresent,
  __setVecModelsRootForTest,
} from '../../src/core/vec-preload.js';

describe('vec-preload 文件清单', () => {
  test('清单钉死 4 个文件与字节数（下载序=小文件先行）', () => {
    assert.deepEqual(
      VEC_MODEL_FILES.map((f) => [f.path, f.size]),
      [
        ['config.json', 716],
        ['tokenizer_config.json', 367],
        ['tokenizer.json', 439125],
        ['onnx/model_quantized.onnx', 24010842],
      ],
    );
    assert.equal(VEC_MODEL_REVISION, '75c43b069aac4d136ba6bc1122f995fedcfd2781');
  });

  test('默认根在 ~/.molio/models，模型目录带 Xenova 前缀', () => {
    const root = vecModelsRoot();
    assert.ok(root.endsWith(path.join('.molio', 'models')), `unexpected root: ${root}`);
    assert.equal(vecModelDir(), path.join(root, 'Xenova', 'bge-small-zh-v1.5'));
  });
});

describe('isVecModelPresent', () => {
  let tmp: string;

  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'molio-vp-'));
    __setVecModelsRootForTest(tmp);
  });
  afterEach(() => {
    __setVecModelsRootForTest(null);
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  function writeModelFile(rel: string, bytes: number, garbage = false): void {
    const abs = path.join(tmp, 'Xenova', 'bge-small-zh-v1.5', rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, garbage ? 'x'.repeat(bytes) : Buffer.alloc(bytes));
  }

  test('目录全空 → false', () => {
    assert.equal(isVecModelPresent(), false);
  });

  test('只有 config.json → false', () => {
    writeModelFile('config.json', 716);
    assert.equal(isVecModelPresent(), false);
  });

  test('4 文件齐全且字节数正确 → true', () => {
    for (const f of VEC_MODEL_FILES) writeModelFile(f.path, f.size);
    assert.equal(isVecModelPresent(), true);
  });

  test('onnx 字节数不符 → false（截断/损坏不得当作就绪）', () => {
    for (const f of VEC_MODEL_FILES) writeModelFile(f.path, f.size, f.path.endsWith('.onnx'));
    // onnx 写成 100 字节残段
    writeModelFile('onnx/model_quantized.onnx', 100);
    assert.equal(isVecModelPresent(), false);
  });
});
