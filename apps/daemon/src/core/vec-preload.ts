/**
 * 向量模型预载链（检索三期切片③）——bge-small-zh-v1.5 的镜像链下载、本地就绪
 * 判定、预载状态机。设计：docs/2026-11-22-检索证明闭环计划.md §3 切片③。
 *
 * 与 docling 的 PreloadManager 互补不互替：docling 是「缺失→提示→点击下载」
 * （500MB，点击门槛合理），向量模型只有 23MB 且是知识库检索的核心价值，走
 * 「启动即后台自动下载＋进度可见＋可跳过」（拍板 2026-12-01）。
 *
 * 下载器自研而不借 transformers.js：它的下载器单点 remoteHost、无跨镜像回退、
 * 无断点续传（Range）——中国网络三腿镜像链（ModelScope→hf-mirror→OSS）是
 * 本切片的存在理由。文件字节数与 revision 为 2026-12-01 实测钉死，勿凭记忆改。
 *
 * 红线：本模块的一切失败只影响向量层可用性（降级纯字面），绝不阻塞/拖慢
 * 搜索主路径，绝不抛出到 daemon 启动路径之外。
 */
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

// ─── 模型清单与本地就绪判定 ─────────────────────────────────────────────────

/** 模型文件清单（相对模型目录）。下载序=小文件先行（onnx 压轴，进度条大头）。 */
export const VEC_MODEL_FILES = [
  { path: 'config.json', size: 716 },
  { path: 'tokenizer_config.json', size: 367 },
  { path: 'tokenizer.json', size: 439125 },
  { path: 'onnx/model_quantized.onnx', size: 24010842 },
] as const;

/** HF revision 钉死（hf-mirror/OSS 腿用；ModelScope 腿走 master 分支）。 */
export const VEC_MODEL_REVISION = '75c43b069aac4d136ba6bc1122f995fedcfd2781';

const MODEL_SCOPE = 'Xenova/bge-small-zh-v1.5';

/** 模型根目录（localModelPath 语义位——其下 `<modelId>/` 即模型目录）。 */
let _modelsRootForTest: string | null = null;

export function vecModelsRoot(): string {
  return _modelsRootForTest ?? path.join(os.homedir(), '.molio', 'models');
}

export function vecModelDir(): string {
  return path.join(vecModelsRoot(), ...MODEL_SCOPE.split('/'));
}

/** 测试注入 tmp 根；null 恢复默认（模仿 preload-manager 的 _pyHooks 模式）。 */
export function __setVecModelsRootForTest(dir: string | null): void {
  _modelsRootForTest = dir;
}

/** 4 文件全部存在且字节数与清单一致才算就绪（截断/损坏不得当作就绪）。 */
export function isVecModelPresent(): boolean {
  for (const f of VEC_MODEL_FILES) {
    try {
      if (fs.statSync(path.join(vecModelDir(), f.path)).size !== f.size) return false;
    } catch {
      return false; // 缺失/权限等一律按「不在」处理
    }
  }
  return true;
}

// ─── 镜像链下载器 ────────────────────────────────────────────────────────────

/** 单次请求超时——本地假镜像毫秒级，公网 60s 足够辨认死腿。 */
const REQUEST_TIMEOUT_MS = 60_000;

export interface Mirror {
  name: string;
  /** 给定清单内相对路径（如 onnx/model_quantized.onnx），返回完整下载 URL。 */
  fileUrl: (relPath: string) => string;
}

/** 默认镜像链（spec：ModelScope→hf-mirror→OSS；OSS 腿文件手动上传挂账）。 */
export function defaultModelMirrors(): Mirror[] {
  const base = MODEL_SCOPE;
  return [
    {
      name: 'modelscope',
      fileUrl: (rel) => `https://www.modelscope.cn/models/${base}/resolve/master/${rel}`,
    },
    {
      name: 'hf-mirror',
      fileUrl: (rel) => `https://hf-mirror.com/${base}/resolve/${VEC_MODEL_REVISION}/${rel}`,
    },
    {
      name: 'oss',
      fileUrl: (rel) =>
        `https://molio-releases.oss-cn-guangzhou.aliyuncs.com/models/${base}/${VEC_MODEL_REVISION}/${rel}`,
    },
  ];
}

export interface DownloadOpts {
  signal?: AbortSignal;
  onProgress?: (pct: number, msg: string) => void;
  /** 注入假镜像供测试；缺省用 defaultModelMirrors()。 */
  mirrors?: Mirror[];
}

/** 清单总字节——进度分母。 */
const TOTAL_BYTES = VEC_MODEL_FILES.reduce((s, f) => s + f.size, 0);

/**
 * 全量下载模型到本地目录。逐文件串行（清单序）；已就绪文件跳过（零请求）。
 * 单文件下载到 `<final>.part`，字节数校验通过后 rename 落位（同目录原子）。
 * abort：抛错且 .part 保留（续传由后续任务接）；单请求超时 60s。
 */
export async function downloadVecModel(opts: DownloadOpts = {}): Promise<void> {
  const mirrors = opts.mirrors ?? defaultModelMirrors();
  const dir = vecModelDir();
  let doneBytes = 0;
  for (let i = 0; i < VEC_MODEL_FILES.length; i++) {
    const f = VEC_MODEL_FILES[i]!;
    const finalAbs = path.join(dir, f.path);
    const partAbs = finalAbs + '.part';
    // 已就绪（存在且字节数对）→ 跳过，进度按满计
    let already = false;
    try {
      already = fs.statSync(finalAbs).size === f.size;
    } catch {
      already = false;
    }
    if (already) {
      doneBytes += f.size;
      opts.onProgress?.(Math.floor((doneBytes / TOTAL_BYTES) * 100), `向量模型已就绪 ${f.path}`);
      continue;
    }
    const msg = `下载向量模型 ${f.path} (${i + 1}/${VEC_MODEL_FILES.length})`;
    opts.onProgress?.(Math.floor((doneBytes / TOTAL_BYTES) * 100), msg);
    fs.mkdirSync(path.dirname(partAbs), { recursive: true });
    const timeout = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
    const signal = opts.signal ? AbortSignal.any([opts.signal, timeout]) : timeout;
    const res = await fetch(mirrors[0]!.fileUrl(f.path), { signal, redirect: 'follow' });
    if (!res.ok || !res.body) throw new Error(`下载 ${f.path} 失败：HTTP ${res.status}`);
    const ws = fs.createWriteStream(partAbs, { flags: 'w' });
    let received = 0;
    for await (const chunk of res.body) {
      received += (chunk as Buffer).length;
      const pct = Math.floor(((doneBytes + received) / TOTAL_BYTES) * 100);
      opts.onProgress?.(Math.min(pct, 100), msg);
      if (!ws.write(chunk)) await new Promise<void>((r) => ws.once('drain', () => r()));
    }
    await new Promise<void>((resolve, reject) => {
      ws.end(() => resolve());
      ws.on('error', reject);
    });
    if (received !== f.size) throw new Error(`下载 ${f.path} 不完整：收到 ${received}B，预期 ${f.size}B`);
    fs.renameSync(partAbs, finalAbs);
    doneBytes += f.size;
    opts.onProgress?.(Math.floor((doneBytes / TOTAL_BYTES) * 100), msg);
  }
}
