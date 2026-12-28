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
  /** 强制状态码（如 500 模拟死腿）；缺省按 Range 语义 200/206 */
  status?: number;
  /** 'honor'（默认）：带 Range 头且可续 → 206 切片；'ignore'：恒 200 全量 */
  range?: 'honor' | 'ignore';
}

/** 本地假镜像：按注入的文件表服务 GET；记录请求序与 Range 头（供回退/续传断言）。 */
function startFakeMirror(files: FakeMirrorFile[]): Promise<{
  urlBase: string;
  requests: string[];
  rangeSeen: Array<{ rel: string; header: string | undefined }>;
  close(): Promise<void>;
}> {
  const requests: string[] = [];
  const rangeSeen: Array<{ rel: string; header: string | undefined }> = [];
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      const rel = decodeURIComponent((req.url ?? '').replace(/^\//, ''));
      requests.push(rel);
      const f = files.find((x) => x.rel === rel);
      if (!f) {
        res.writeHead(404).end();
        return;
      }
      if (f.status && f.status !== 200) {
        res.writeHead(f.status).end();
        return;
      }
      const rangeHeader = req.headers.range;
      rangeSeen.push({ rel, header: rangeHeader });
      let start = 0;
      const honoring = f.range !== 'ignore' && !!rangeHeader?.match(/^bytes=(\d+)-$/);
      if (honoring) start = Number(rangeHeader!.match(/^bytes=(\d+)-$/)![1]);
      const slice = f.body.subarray(start);
      res.writeHead(honoring ? 206 : 200, {
        'Content-Length': String(slice.length),
        ...(honoring ? { 'Content-Range': `bytes ${start}-${f.body.length - 1}/${f.body.length}` } : {}),
      });
      const chunk = f.chunkSize ?? 64 * 1024;
      let i = 0;
      const pump = (): void => {
        while (i < slice.length) {
          const piece = slice.subarray(i, Math.min(i + chunk, slice.length));
          i += piece.length;
          if (!res.write(piece)) {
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
        rangeSeen,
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
    const body = fakeBody(onnx.size);
    const files: FakeMirrorFile[] = [
      ...VEC_MODEL_FILES.filter((f) => f !== onnx).map((f) => ({ rel: f.path, body: fakeBody(f.size) })),
      { rel: onnx.path, body, throttleMs: 20, chunkSize: 32 * 1024 },
    ];
    mirror = await startFakeMirror(files);
    const abs = path.join(vecModelDir(), onnx.path);
    const part = abs + '.part';
    const ac = new AbortController();
    await assert.rejects(downloadVecModel({
      mirrors: [{ name: 'local', fileUrl: (rel) => mirror!.urlBase + rel }],
      signal: ac.signal,
      onProgress: () => {
        // 进度回调早于当前块写入。等 ONNX 已有数据落盘再取消，避免慢机器还在下载前置文件。
        if ((fs.statSync(part, { throwIfNoEntry: false })?.size ?? 0) > 0) ac.abort();
      },
    }), /abort/i);
    assert.equal(fs.existsSync(abs), false, 'final file must not land on abort');
    const partial = fs.readFileSync(part);
    assert.ok(partial.length > 0 && partial.length < onnx.size, 'expected a resumable partial download');
    assert.deepEqual(partial, body.subarray(0, partial.length));
  });
});

describe('downloadVecModel 镜像回退与断点续传', () => {
  let tmp: string;
  const mirrors: Awaited<ReturnType<typeof startFakeMirror>>[] = [];

  const onnxSpec = () => VEC_MODEL_FILES.find((f) => f.path.endsWith('.onnx'))!;

  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'molio-vpf-'));
    __setVecModelsRootForTest(tmp);
  });
  afterEach(async () => {
    __setVecModelsRootForTest(null);
    while (mirrors.length) await mirrors.pop()!.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  function onnxPartPath(): string {
    return path.join(tmp, 'Xenova', 'bge-small-zh-v1.5', 'onnx/model_quantized.onnx.part');
  }
  function onnxFinalPath(): string {
    return path.join(tmp, 'Xenova', 'bge-small-zh-v1.5', 'onnx/model_quantized.onnx');
  }

  test('链内回退：A 腿 500 → B 腿补位，A 只被请求一次，文件完整', async () => {
    const onnx = onnxSpec();
    const body = fakeBody(onnx.size);
    const dead = await startFakeMirror([
      ...VEC_MODEL_FILES.filter((f) => f !== onnx).map((f) => ({ rel: f.path, body: fakeBody(f.size) })),
      { rel: onnx.path, body, status: 500 },
    ]);
    const alive = await startFakeMirror(VEC_MODEL_FILES.map((f) => ({ rel: f.path, body: fakeBody(f.size) })));
    mirrors.push(dead, alive);
    await downloadVecModel({
      mirrors: [
        { name: 'dead', fileUrl: (rel) => dead.urlBase + rel },
        { name: 'alive', fileUrl: (rel) => alive.urlBase + rel },
      ],
    });
    assert.equal(dead.requests.filter((r) => r === onnx.path).length, 1, 'dead mirror must be tried exactly once');
    assert.equal(fs.statSync(onnxFinalPath()).size, onnx.size);
    assert.deepEqual(fs.readFileSync(onnxFinalPath()), body);
  });

  test('Range 续传：半截 .part + 206 续后段 → 文件完整无重复', async () => {
    const onnx = onnxSpec();
    const body = fakeBody(onnx.size);
    const m = await startFakeMirror(VEC_MODEL_FILES.map((f) => ({ rel: f.path, body: fakeBody(f.size), range: 'honor' })));
    mirrors.push(m);
    // 其余三个小文件先落位（让 onnx 成为唯一要下的文件）
    for (const f of VEC_MODEL_FILES) {
      if (f !== onnx) {
        const abs = path.join(tmp, 'Xenova', 'bge-small-zh-v1.5', f.path);
        fs.mkdirSync(path.dirname(abs), { recursive: true });
        fs.writeFileSync(abs, fakeBody(f.size));
      }
    }
    // 预置前 10000 字节残段
    fs.mkdirSync(path.dirname(onnxPartPath()), { recursive: true });
    fs.writeFileSync(onnxPartPath(), body.subarray(0, 10000));
    await downloadVecModel({ mirrors: [{ name: 'm', fileUrl: (rel) => m.urlBase + rel }] });
    const seen = m.rangeSeen.find((r) => r.rel === onnx.path);
    assert.equal(seen?.header, 'bytes=10000-', 'must resume from .part length');
    assert.equal(fs.statSync(onnxFinalPath()).size, onnx.size, 'no duplicate bytes: exact total');
    assert.deepEqual(fs.readFileSync(onnxFinalPath()), body);
    assert.equal(fs.existsSync(onnxPartPath()), false);
  });

  test('200 全量防损坏：半截 .part + 无 Range 支持 → 弃段重下，字节数正确', async () => {
    const onnx = onnxSpec();
    const body = fakeBody(onnx.size);
    const m = await startFakeMirror(VEC_MODEL_FILES.map((f) => ({ rel: f.path, body: fakeBody(f.size), range: 'ignore' })));
    mirrors.push(m);
    for (const f of VEC_MODEL_FILES) {
      if (f !== onnx) {
        const abs = path.join(tmp, 'Xenova', 'bge-small-zh-v1.5', f.path);
        fs.mkdirSync(path.dirname(abs), { recursive: true });
        fs.writeFileSync(abs, fakeBody(f.size));
      }
    }
    fs.mkdirSync(path.dirname(onnxPartPath()), { recursive: true });
    fs.writeFileSync(onnxPartPath(), body.subarray(0, 10000));
    await downloadVecModel({ mirrors: [{ name: 'm', fileUrl: (rel) => m.urlBase + rel }] });
    // 若错误地 append，总长会是 size+10000 —— 这条断言抓的就是它
    assert.equal(fs.statSync(onnxFinalPath()).size, onnx.size);
    assert.deepEqual(fs.readFileSync(onnxFinalPath()), body);
  });

  test('全链尽：每腿各试一次后抛错，错误信息含各腿摘要', async () => {
    const onnx = onnxSpec();
    const a = await startFakeMirror([
      ...VEC_MODEL_FILES.filter((f) => f !== onnx).map((f) => ({ rel: f.path, body: fakeBody(f.size) })),
      { rel: onnx.path, body: fakeBody(onnx.size), status: 500 },
    ]);
    const b = await startFakeMirror([
      ...VEC_MODEL_FILES.filter((f) => f !== onnx).map((f) => ({ rel: f.path, body: fakeBody(f.size) })),
      { rel: onnx.path, body: fakeBody(onnx.size), status: 403 },
    ]);
    mirrors.push(a, b);
    await assert.rejects(
      downloadVecModel({
        mirrors: [
          { name: 'legA', fileUrl: (rel) => a.urlBase + rel },
          { name: 'legB', fileUrl: (rel) => b.urlBase + rel },
        ],
      }),
      /legA.*legB|legB.*legA/s,
    );
    assert.equal(a.requests.filter((r) => r === onnx.path).length, 1);
    assert.equal(b.requests.filter((r) => r === onnx.path).length, 1);
    assert.equal(fs.existsSync(onnxFinalPath()), false);
  });
});

// ─── 预载状态机（T4） ────────────────────────────────────────────────────────

import {
  getVecPreload,
  initVecPreload,
  isVecDisabled,
  __resetVecPreloadForTest,
  type VecPreloadDeps,
} from '../../src/core/vec-preload.js';

interface DownloadCall {
  opts: { signal?: AbortSignal; onProgress?: (pct: number, msg: string) => void };
  resolve: () => void;
  reject: (err: unknown) => void;
}

/** 可手工放行/拒绝的假下载器——观察 abort、计数单飞。 */
function fakeDownload(delayMs = 0): { calls: DownloadCall[]; fn: VecPreloadDeps['__download'] } {
  const calls: DownloadCall[] = [];
  const fn = async (opts?: { signal?: AbortSignal; onProgress?: (pct: number, msg: string) => void }): Promise<void> => {
    opts ??= {};
    const call: DownloadCall = { opts, resolve: () => {}, reject: () => {} };
    calls.push(call);
    let res: () => void = () => {};
    const promise = new Promise<void>((resolve) => {
      res = resolve;
      call.resolve = resolve;
    });
    if (delayMs > 0) {
      setTimeout(() => { opts.onProgress?.(50, 'fake'); res(); }, delayMs);
    } else {
      res();
    }
    return promise;
  };
  return { calls, fn };
}


/** 模拟「下载完成」：按清单字节数把 4 个模型文件落到 tmp 根。 */
function writeAllModelFiles(root: string): void {
  for (const f of VEC_MODEL_FILES) {
    const abs = path.join(root, 'Xenova', 'bge-small-zh-v1.5', f.path);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, Buffer.alloc(f.size));
  }
}

describe('VecPreloadManager 状态机', () => {
  let tmp: string;
  const savedEnv = { vec: process.env.MOLIO_VEC_DISABLED, data: process.env.MOLIO_DATA_DIR };

  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'molio-vpm-'));
    __setVecModelsRootForTest(tmp);
    process.env.MOLIO_DATA_DIR = tmp; // dismiss 持久化落 tmp config.json
    delete process.env.MOLIO_VEC_DISABLED;
    __resetVecPreloadForTest();
  });
  afterEach(() => {
    __setVecModelsRootForTest(null);
    __resetVecPreloadForTest();
    if (savedEnv.vec === undefined) delete process.env.MOLIO_VEC_DISABLED;
    else process.env.MOLIO_VEC_DISABLED = savedEnv.vec;
    if (savedEnv.data === undefined) delete process.env.MOLIO_DATA_DIR;
    else process.env.MOLIO_DATA_DIR = savedEnv.data;
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  const twoVaults = () => [
    { id: 'v1', path: '/tmp/v1' },
    { id: 'v2', path: '/tmp/v2' },
  ];

  test('① idle → 自启下载 → ready，且 ensureIndex 每库恰一次（串行）', async () => {
    const fd = fakeDownload(0);
    const indexed: string[] = [];
    initVecPreload({
      listVaults: twoVaults,
      ensureIndex: async (id) => {
        indexed.push(id);
        await delay(5); // 制造可观测窗口
      },
      __download: fd.fn,
    });
    const mgr = getVecPreload();
    assert.equal(mgr.status().state, 'idle');
    mgr.maybeAutoStart();
    assert.equal(mgr.status().state, 'downloading');
    fd.calls[0]!.resolve();
    writeAllModelFiles(tmp); // 假下载「完成」= 文件落位
    await mgr.__idleForTest();
    assert.equal(mgr.status().state, 'ready');
    assert.deepEqual(indexed, ['v1', 'v2'], 'bootstrap must cover each vault exactly once, in order');
  });

  test('② 下载失败 → failed{error} → start() 重下成功 → ready', async () => {
    const fd = fakeDownload(0);
    let attempt = 0;
    const flaky = async (opts?: { signal?: AbortSignal; onProgress?: (p: number, m: string) => void }): Promise<void> => {
      attempt++;
      if (attempt === 1) throw new Error('网络不可达');
      return fd.fn!(opts);
    };
    const indexed: string[] = [];
    initVecPreload({ listVaults: twoVaults, ensureIndex: async (id) => { indexed.push(id); }, __download: flaky });
    const mgr = getVecPreload();
    mgr.maybeAutoStart();
    await mgr.__idleForTest();
    assert.equal(mgr.status().state, 'failed');
    assert.match(mgr.status().error ?? '', /网络不可达/);
    mgr.start();
    writeAllModelFiles(tmp); // 重试的「下载完成」= 文件落位
    await mgr.__idleForTest();
    assert.equal(mgr.status().state, 'ready');
    assert.deepEqual(indexed, ['v1', 'v2']);
  });

  test('③ dismiss：持久化＋abort 到下载器＋此后 maybeAutoStart 不动', async () => {
    const fd = fakeDownload(0);
    initVecPreload({ listVaults: twoVaults, ensureIndex: async () => {}, __download: fd.fn });
    const mgr = getVecPreload();
    mgr.maybeAutoStart();
    assert.equal(fd.calls.length, 1);
    mgr.dismiss();
    assert.equal(fd.calls[0]!.opts.signal?.aborted, true, 'dismiss must abort the active download');
    await mgr.__idleForTest();
    assert.equal(mgr.status().state, 'dismissed');
    // 持久化：重新 init（模拟重启）后仍 dismissed
    const { loadConfig } = await import('../../src/core/config.js');
    assert.equal(loadConfig().vecModel?.dismissed, true);
    __resetVecPreloadForTest();
    initVecPreload({ listVaults: twoVaults, ensureIndex: async () => {}, __download: fakeDownload(0).fn });
    const mgr2 = getVecPreload();
    assert.equal(mgr2.isDismissed(), true);
    mgr2.maybeAutoStart();
    await mgr2.__idleForTest();
    assert.notEqual(mgr2.status().state, 'downloading', 'dismissed vault must not auto-start');
  });

  test('④ MOLIO_VEC_DISABLED=1：status=disabled 且自启零请求', async () => {
    process.env.MOLIO_VEC_DISABLED = '1';
    const fd = fakeDownload(0);
    initVecPreload({ listVaults: twoVaults, ensureIndex: async () => {}, __download: fd.fn });
    const mgr = getVecPreload();
    assert.equal(mgr.status().state, 'disabled');
    mgr.maybeAutoStart();
    await mgr.__idleForTest();
    assert.equal(fd.calls.length, 0);
    assert.equal(isVecDisabled(), true);
  });

  test('⑤ 下载单飞：进行中重复 maybeAutoStart/start 不产生第二次下载', async () => {
    const fd = fakeDownload(20);
    initVecPreload({ listVaults: twoVaults, ensureIndex: async () => {}, __download: fd.fn });
    const mgr = getVecPreload();
    mgr.maybeAutoStart();
    mgr.maybeAutoStart();
    mgr.start();
    await mgr.__idleForTest();
    assert.equal(fd.calls.length, 1);
  });

  test('⑥ isVecDisabled 两分支：env 关闸与 dismissed 都算', async () => {
    const fd = fakeDownload(0);
    initVecPreload({ listVaults: twoVaults, ensureIndex: async () => {}, __download: fd.fn });
    const mgr = getVecPreload();
    assert.equal(isVecDisabled(), false, 'no env, not dismissed');
    mgr.dismiss();
    assert.equal(isVecDisabled(), true, 'dismissed counts as disabled');
    mgr.undismiss(); // 触发自启（走假下载器，不打真网络）
    writeAllModelFiles(tmp);
    await mgr.__idleForTest();
    assert.equal(isVecDisabled(), false, 'undismiss reopens the gate');
    assert.equal(mgr.status().state, 'ready');
  });

  test('⑦ 未 init 时 status 仍可用（ready/idle 按文件在不在）且不自启', async () => {
    // 注：未 init——不调 initVecPreload
    const mgr = getVecPreload();
    assert.equal(mgr.status().state, 'idle');
    mgr.maybeAutoStart();
    await mgr.__idleForTest();
    assert.equal(mgr.status().state, 'idle', 'no deps wired → stays idle, never downloads');
    // 文件齐 → ready
    writeAllModelFiles(tmp);
    assert.equal(getVecPreload().status().state, 'ready');
  });
});

describe('下载器写流错误边界', () => {
  let tmp: string;
  const mirrors: Awaited<ReturnType<typeof startFakeMirror>>[] = [];

  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'molio-vpw-'));
    __setVecModelsRootForTest(tmp);
  });
  afterEach(async () => {
    __setVecModelsRootForTest(null);
    while (mirrors.length) await mirrors.pop()!.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  test('下载失败不得清空非空 .part 目录', async () => {
    const dir = path.join(tmp, 'Xenova', 'bge-small-zh-v1.5', 'config.json.part');
    fs.mkdirSync(dir, { recursive: true });
    const note = path.join(dir, 'my-note.md');
    fs.writeFileSync(note,'keep');
    await assert.rejects(downloadVecModel({mirrors:[{name:'offline',fileUrl:()=>{throw Error('offline');}}]}));
    assert.equal(fs.readFileSync(note, 'utf8'), 'keep');
  });

  test('写流失败（.part 是目录）→ 换下一镜像补位，不崩不悬挂', async () => {
    const a = await startFakeMirror(VEC_MODEL_FILES.map((f) => ({ rel: f.path, body: fakeBody(f.size) })));
    const b = await startFakeMirror(VEC_MODEL_FILES.map((f) => ({ rel: f.path, body: fakeBody(f.size) })));
    mirrors.push(a, b);
    // config.json.part 是目录 → createWriteStream EISDIR（error 事件路径）
    fs.mkdirSync(path.join(tmp, 'Xenova', 'bge-small-zh-v1.5', 'config.json.part'), { recursive: true });
    await downloadVecModel({
      mirrors: [
        { name: 'a', fileUrl: (rel) => a.urlBase + rel },
        { name: 'b', fileUrl: (rel) => b.urlBase + rel },
      ],
    });
    const cfg = path.join(tmp, 'Xenova', 'bge-small-zh-v1.5', 'config.json');
    assert.equal(fs.statSync(cfg).size, 716, 'config.json must land as a real file via leg B');
    assert.ok(fs.statSync(cfg).isFile(), 'must not be a renamed directory');
  });
});

describe('终审修复：failed 闩复位与 abort 误报', () => {
  let tmp: string;
  const savedEnv = { vec: process.env.MOLIO_VEC_DISABLED, data: process.env.MOLIO_DATA_DIR };

  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'molio-vpx-'));
    __setVecModelsRootForTest(tmp);
    process.env.MOLIO_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'molio-vpx-cfg-'));
    delete process.env.MOLIO_VEC_DISABLED;
    __resetVecPreloadForTest();
  });
  afterEach(() => {
    __setVecModelsRootForTest(null);
    __resetVecPreloadForTest();
    if (savedEnv.vec === undefined) delete process.env.MOLIO_VEC_DISABLED;
    else process.env.MOLIO_VEC_DISABLED = savedEnv.vec;
    if (savedEnv.data === undefined) delete process.env.MOLIO_DATA_DIR;
    else process.env.MOLIO_DATA_DIR = savedEnv.data;
  });

  test('下载成功后必须复位嵌入器 failed 闩（否则下载窗内的降级永久化）', async () => {
    let resets = 0;
    const fd = fakeDownload(0);
    initVecPreload({
      listVaults: () => [],
      ensureIndex: async () => {},
      __download: fd.fn,
      __resetEmbedder: () => { resets++; },
    });
    const mgr = getVecPreload();
    mgr.maybeAutoStart();
    fd.calls[0]!.resolve();
    writeAllModelFiles(tmp);
    await mgr.__idleForTest();
    assert.ok(resets >= 1, 'resetFailed must fire after successful download');
  });

  test('dismiss 后立即 undismiss：abort 拒绝不落 failed 态', async () => {
    const slow: VecPreloadDeps['__download'] = async (opts) => {
      await new Promise<void>((resolve, reject) => {
        opts?.signal?.addEventListener('abort', () => reject(new Error('This operation was aborted')));
        setTimeout(() => resolve(), 10_000); // 长下载；正常路径靠 abort 结束
      });
    };
    let call2 = 0;
    const again: VecPreloadDeps['__download'] = async (opts) => {
      call2++;
      opts?.onProgress?.(100, 'ok');
    };
    const first = slow;
    let switched = false;
    const download: VecPreloadDeps['__download'] = async (opts) => {
      if (!switched) {
        switched = true;
        return first(opts);
      }
      return again(opts);
    };
    initVecPreload({ listVaults: () => [], ensureIndex: async () => {}, __download: download });
    const mgr = getVecPreload();
    mgr.maybeAutoStart();
    mgr.dismiss();
    mgr.undismiss(); // op 仍在（拒绝未落地）→ maybeAutoStart 单飞 no-op
    await mgr.__idleForTest();
    // 第一轮 abort 拒绝落地后，不得把已重启的会话标成 failed
    assert.notEqual(mgr.status().state, 'failed', 'abort from dismissed round must not poison new run');
  });
});

test('low space pauses vector downloads before a mirror is contacted', async t=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'molio-low-'));
  __setVecModelsRootForTest(dir);
  t.after(()=>{__setVecModelsRootForTest(null); fs.rmSync(dir,{recursive:true,force:true});});
  t.mock.method(fs.promises,'statfs',async()=>({bavail:500,bsize:1024**2}));
  await assert.rejects(downloadVecModel({mirrors:[]}),/1 GiB/);
});
