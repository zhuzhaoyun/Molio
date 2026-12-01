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
  downloadVecModel,
  __setVecModelsRootForTest,
} from '../../src/core/vec-preload.js';
import * as http from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';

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

// ─── 下载器（T2：成功路径；T3 在此基础上加回退/续传场景） ────────────────────

interface FakeMirrorFile {
  /** 相对路径（如 onnx/model_quantized.onnx） */
  rel: string;
  body: Buffer;
  /** 每块写出后的延迟 ms——制造可中断的下载窗口 */
  throttleMs?: number;
  chunkSize?: number;
}

/** 本地假镜像：按注入的文件表服务 GET；记录请求序（供跳过/回退断言）。 */
function startFakeMirror(files: FakeMirrorFile[]): Promise<{
  urlBase: string;
  requests: string[];
  close(): Promise<void>;
}> {
  const requests: string[] = [];
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      const rel = decodeURIComponent((req.url ?? '').replace(/^\//, ''));
      requests.push(rel);
      const f = files.find((x) => x.rel === rel);
      if (!f) {
        res.writeHead(404).end();
        return;
      }
      res.writeHead(200, { 'Content-Length': String(f.body.length) });
      const chunk = f.chunkSize ?? 64 * 1024;
      let i = 0;
      const pump = (): void => {
        while (i < f.body.length) {
          const slice = f.body.subarray(i, Math.min(i + chunk, f.body.length));
          i += slice.length;
          if (!res.write(slice)) {
            res.once('drain', () => {
              if (f.throttleMs) setTimeout(pump, f.throttleMs);
              else pump();
            });
            return;
          }
          if (f.throttleMs) {
            setTimeout(pump, f.throttleMs);
            return;
          }
        }
        res.end();
      };
      pump();
    });
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address() as { port: number };
      resolve({
        urlBase: `http://127.0.0.1:${addr.port}/`,
        requests,
        close: () => new Promise((r) => server.close(() => r())),
      });
    });
  });
}

/** 按清单字节数造假文件体（确定性填充，可校验完整性）。 */
function fakeBody(size: number): Buffer {
  const b = Buffer.alloc(size);
  for (let i = 0; i < size; i += 4096) b[i] = (i / 4096) & 0x7f;
  return b;
}

describe('downloadVecModel 成功路径', () => {
  let tmp: string;
  let mirror: Awaited<ReturnType<typeof startFakeMirror>> | undefined;

  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'molio-vpd-'));
    __setVecModelsRootForTest(tmp);
  });
  afterEach(async () => {
    __setVecModelsRootForTest(null);
    await mirror?.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  test('全量下载：4 文件落位、字节数正确、.part 清场、进度单调到 100', async () => {
    const files: FakeMirrorFile[] = VEC_MODEL_FILES.map((f) => ({
      rel: f.path,
      body: fakeBody(f.size),
      // onnx 限速制造真实流式窗口
      throttleMs: f.path.endsWith('.onnx') ? 2 : undefined,
    }));
    mirror = await startFakeMirror(files);
    const seen: number[] = [];
    await downloadVecModel({
      mirrors: [{ name: 'local', fileUrl: (rel) => mirror!.urlBase + rel }],
      onProgress: (pct) => seen.push(pct),
    });
    for (const f of VEC_MODEL_FILES) {
      const abs = path.join(tmp, 'Xenova', 'bge-small-zh-v1.5', f.path);
      assert.equal(fs.existsSync(abs), true, `missing ${f.path}`);
      assert.equal(fs.statSync(abs).size, f.size, `size mismatch ${f.path}`);
      // .part 不残留
      assert.equal(fs.existsSync(abs + '.part'), false, `.part left behind: ${f.path}`);
    }
    assert.ok(seen.length > 0, 'progress events expected');
    for (let i = 1; i < seen.length; i++) {
      assert.ok(seen[i]! >= seen[i - 1]!, `progress regressed: ${seen[i - 1]} -> ${seen[i]}`);
    }
    assert.equal(seen.at(-1), 100);
  });

  test('已完成文件跳过：二次调用零请求', async () => {
    const files: FakeMirrorFile[] = VEC_MODEL_FILES.map((f) => ({ rel: f.path, body: fakeBody(f.size) }));
    mirror = await startFakeMirror(files);
    const m = [{ name: 'local', fileUrl: (rel: string) => mirror!.urlBase + rel }];
    await downloadVecModel({ mirrors: m });
    assert.ok(mirror.requests.length >= 4);
    await downloadVecModel({ mirrors: m });
    assert.equal(mirror.requests.length, 4, 'second run must issue zero new requests');
  });

  test('abort 中断：抛错、.part 保留、终文件不落位', async () => {
    const onnx = VEC_MODEL_FILES.find((f) => f.path.endsWith('.onnx'))!;
    const files: FakeMirrorFile[] = [
      ...VEC_MODEL_FILES.filter((f) => f !== onnx).map((f) => ({ rel: f.path, body: fakeBody(f.size) })),
      { rel: onnx.path, body: fakeBody(onnx.size), throttleMs: 20, chunkSize: 32 * 1024 },
    ];
    mirror = await startFakeMirror(files);
    const ac = new AbortController();
    const p = downloadVecModel({
      mirrors: [{ name: 'local', fileUrl: (rel) => mirror!.urlBase + rel }],
      signal: ac.signal,
    });
    void p.catch(() => {}); // 防未处理拒绝告警
    await delay(120); // 小文件先完成，onnx 流到一半
    ac.abort();
    await assert.rejects(p, /abort/i);
    const abs = path.join(tmp, 'Xenova', 'bge-small-zh-v1.5', onnx.path);
    assert.equal(fs.existsSync(abs), false, 'final file must not land on abort');
    assert.equal(fs.existsSync(abs + '.part'), true, '.part must survive abort for resume');
  });
});
