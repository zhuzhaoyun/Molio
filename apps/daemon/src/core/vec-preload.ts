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
 * 单文件下载到 `<final>.part`：文件级镜像回退（.part 跨镜像携带），带 Range
 * 续传；206 append、200 弃段重下（防 append 出损坏文件）；字节数校验通过后
 * rename 落位（同目录原子）。外层 signal abort 立即终止（不换腿重试），.part
 * 保留；单请求超时/网络错误/HTTP 非 200/206 → 换下一镜像；全链尽抛汇总错误。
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

    const failures: string[] = [];
    let ok = false;
    for (const mirror of mirrors) {
      try {
        await downloadOneViaMirror(mirror, f, partAbs, doneBytes, msg, opts);
        ok = true;
        break;
      } catch (err) {
        // 外层 abort（用户跳过/停机）不换腿，直接向上——落 .part 留给下次续传
        if (opts.signal?.aborted) throw err;
        failures.push(`${mirror.name}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    if (!ok) throw new Error(`下载 ${f.path} 全部镜像失败 — ${failures.join(' | ')}`);
    fs.renameSync(partAbs, finalAbs);
    doneBytes += f.size;
    opts.onProgress?.(Math.floor((doneBytes / TOTAL_BYTES) * 100), msg);
  }
}

/** 经单一镜像下载一个文件到 partAbs（含 Range 续传）。失败抛错由调用方换腿。 */
async function downloadOneViaMirror(
  mirror: Mirror,
  f: { path: string; size: number },
  partAbs: string,
  doneBytes: number,
  msg: string,
  opts: DownloadOpts,
): Promise<void> {
  const partLen = fs.existsSync(partAbs) ? fs.statSync(partAbs).size : 0;
  // 残段超过预期（损坏）→ 弃段；恰等或小于预期才值得续
  const resumeFrom = partLen > 0 && partLen < f.size ? partLen : 0;
  if (partLen >= f.size) fs.rmSync(partAbs, { force: true });
  const timeout = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
  const signal = opts.signal ? AbortSignal.any([opts.signal, timeout]) : timeout;
  const res = await fetch(mirror.fileUrl(f.path), {
    signal,
    redirect: 'follow',
    headers: resumeFrom > 0 ? { range: `bytes=${resumeFrom}-` } : {},
  });
  if (!res.ok || !res.body) throw new Error(`HTTP ${res.status}`);
  // 206=按残段续（append）；200=镜像不支持 Range 或弃段重下（truncate 防损坏）
  const append = res.status === 206 && resumeFrom > 0;
  const base = append ? resumeFrom : 0;
  const ws = fs.createWriteStream(partAbs, { flags: append ? 'a' : 'w' });
  let received = 0;
  try {
    for await (const chunk of res.body) {
      received += (chunk as Buffer).length;
      const pct = Math.floor(Math.min(((doneBytes + base + received) / TOTAL_BYTES) * 100, 100));
      opts.onProgress?.(pct, msg);
      if (!ws.write(chunk)) await new Promise<void>((r) => ws.once('drain', () => r()));
    }
  } finally {
    await new Promise<void>((resolve) => ws.end(() => resolve()));
  }
  if (base + received !== f.size) throw new Error(`不完整：收到 ${base + received}B，预期 ${f.size}B`);
}
