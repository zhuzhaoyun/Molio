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

import { freeBytes } from './storage/files.js';
import { loadConfig, mergeConfig, saveConfig } from './config.js';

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

    const available = await freeBytes(path.dirname(partAbs));
    if (available !== null && available < 1024 ** 3) throw Error('磁盘剩余不足 1 GiB，请释放空间后再下载向量模型。');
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
        // 只回收异常空目录。非空目录和链接一律保留。
        try {
          if (fs.lstatSync(partAbs).isDirectory()) fs.rmdirSync(partAbs);
        } catch { /* 无所谓——下一腿 statSync 自会按不存在处理 */ }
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
  const partial = fs.lstatSync(partAbs, { throwIfNoEntry: false });
  if (partial && (!partial.isFile() || partial.nlink !== 1)) throw Error('下载残片路径不可用，已保留原件');
  const partLen = partial?.size ?? 0;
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
  const body = res.body; // 闭包内用局部引用（TS 不跨闭包收窄 res.body 的非空）
  // 206=按残段续（append）；200=镜像不支持 Range 或弃段重下（truncate 防损坏）
  const append = res.status === 206 && resumeFrom > 0;
  const base = append ? resumeFrom : 0;
  const ws = fs.createWriteStream(partAbs, { flags: append ? 'a' : 'w' });
  let received = 0;
  try {
    await new Promise<void>((resolve, reject) => {
      // 写流必须挂 error 监听：磁盘满/EISDIR 等以 error 事件到达，无监听=
      // uncaught exception=崩 daemon（红线：预载失败只许进 failed 态）。
      ws.on('error', reject);
      const pump = async (): Promise<void> => {
        for await (const chunk of body) {
          received += (chunk as Buffer).length;
          const pct = Math.floor(Math.min(((doneBytes + base + received) / TOTAL_BYTES) * 100, 100));
          opts.onProgress?.(pct, msg);
          if (!ws.write(chunk)) await new Promise<void>((r) => ws.once('drain', () => r()));
        }
        ws.end(() => resolve());
      };
      void pump().catch(reject);
    });
  } finally {
    ws.destroy(); // reject 路径收流；resolve 路径 end 已发，destroy 是无害兜底
  }
  if (base + received !== f.size) throw new Error(`不完整：收到 ${base + received}B，预期 ${f.size}B`);
  // 落位前验明是常规文件：目录态 .part 若溜过成功路径，rename 会把目录当成模型
  // 文件安上去（真事：EISDIR 测试抓的）——宁可当失败换腿重下。
  if (!fs.statSync(partAbs).isFile()) throw new Error('.part 异常（非常规文件），弃置重下');
}

// ─── 预载状态机（单例） ──────────────────────────────────────────────────────

export type VecPreloadState = 'disabled' | 'dismissed' | 'idle' | 'downloading' | 'failed' | 'ready';

export interface VecPreloadStatus {
  state: VecPreloadState;
  /** 0–100，仅 downloading 态 */
  progress?: number;
  message?: string;
  /** 仅 failed 态 */
  error?: string;
}

/** daemon 接线依赖（server.ts init 时注入；测试注入假件）。 */
export interface VecPreloadDeps {
  listVaults(): Array<{ id: string; path: string }>;
  /** 下载完成后逐库触发向量构建（串行；实现=ensureVecIndexed 的适配）。 */
  ensureIndex(vaultId: string, vaultPath: string): Promise<void>;
  /** 测试注入假下载器；缺省 downloadVecModel。 */
  __download?: typeof downloadVecModel;
  /** start() 重试前复位嵌入器降级标记（T5 落地后接 TransformersEmbedder.resetFailed）。 */
  __resetEmbedder?: () => void;
}

function readDismissedConfig(): boolean {
  try {
    return loadConfig().vecModel?.dismissed === true;
  } catch {
    return false;
  }
}

class VecPreloadManager {
  private deps: VecPreloadDeps | null = null;
  /** 当前「下载＋逐库 bootstrap」整体 promise；null=空闲。 */
  private op: Promise<void> | null = null;
  private downloading = false;
  private progress = 0;
  private message = '';
  private lastError: string | undefined;
  private controller?: AbortController;
  /** 构造时读 config 一次，dismiss/undismiss 时更新——isVecDisabled 在搜索路径
   *  上被每请求调用，禁止每次读文件（红线：层 2 不给层 1 添 I/O）。 */
  private dismissedCache = readDismissedConfig();

  status(): VecPreloadStatus {
    if (process.env.MOLIO_VEC_DISABLED === '1') return { state: 'disabled' };
    if (this.dismissedCache) return { state: 'dismissed' };
    if (this.downloading) return { state: 'downloading', progress: this.progress, message: this.message };
    if (this.lastError) return { state: 'failed', error: this.lastError };
    if (isVecModelPresent()) return { state: 'ready' };
    return { state: 'idle' };
  }

  /** 启动自启（server listen 后调一次；fire-and-forget，本方法不抛）。 */
  maybeAutoStart(): void {
    if (process.env.MOLIO_VEC_DISABLED === '1' || this.dismissedCache) return;
    if (this.op) return; // 单飞：下载中/bootstrap 中一律不再触发
    if (isVecModelPresent()) return; // 已就绪（重启后常态）——交给 sweeper/搜索侧保鲜
    this.begin();
  }

  /** 手动重试（UI 重试按钮）：failed/idle → 重新下载。 */
  start(): void {
    if (process.env.MOLIO_VEC_DISABLED === '1' || this.dismissedCache) return;
    if (this.op) return;
    this.lastError = undefined;
    this.deps?.__resetEmbedder?.();
    this.begin();
  }

  dismiss(): void {
    saveConfig(mergeConfig({ vecModel: { dismissed: true } }));
    this.dismissedCache = true;
    this.lastError = undefined;
    this.controller?.abort();
  }

  undismiss(): void {
    saveConfig(mergeConfig({ vecModel: { dismissed: false } }));
    this.dismissedCache = false;
    this.maybeAutoStart();
  }

  isDismissed(): boolean {
    return this.dismissedCache;
  }

  /** 测试等待当前操作（下载＋bootstrap）收敛（吞掉拒绝——拒绝已转 failed 态）。 */
  __idleForTest(): Promise<void> {
    return this.op?.catch(() => {}) ?? Promise.resolve();
  }

  /** initVecPreload 专用接线口（deps 私有，测试/生产都从 initVecPreload 进）。 */
  wire(deps: VecPreloadDeps): void {
    this.deps = deps;
  }

  private begin(): void {
    if (!this.deps) return; // 未接线（单测裸调/异常时序）绝不打真网络
    this.downloading = true;
    this.progress = 0;
    this.message = '准备下载向量模型';
    this.controller = new AbortController();
    const controller = this.controller;
    const deps = this.deps;
    const run = (async () => {
      const dl = deps.__download ?? downloadVecModel;
      try {
        await dl({
          signal: controller.signal,
          onProgress: (pct, msg) => {
            this.progress = pct;
            this.message = msg;
          },
        });
      } finally {
        this.downloading = false;
      }
      // 下载窗内的搜索可能已把嵌入器打成 failed（远端路径失败/打包只读缓存）；
      // 模型既已就位，复位闩——否则 bootstrap 全部静默失败，chip 显示就绪而
      // 搜索永远纯字面（终审 #5）。
      deps.__resetEmbedder?.();
      // 下载成功 → 逐库串行 bootstrap；dismiss/关闸随时停（Ruling：进行中的
      // 单个建索引让它跑完，中断收益为零）。
      for (const v of deps.listVaults()) {
        if (process.env.MOLIO_VEC_DISABLED === '1' || this.dismissedCache) return;
        try {
          await deps.ensureIndex(v.id, v.path);
        } catch {
          // 单库构建失败不拖垮整体；该库搜索侧自降级（createVecSide 语义）
        }
      }
    })();
    this.op = run;
    void run
      .catch((err) => {
        // abort 的报错永不落 failed 态：dismiss 中是 dismissed 分支兜着；undismiss
        // 竞态下（新 run 已起）也不得用上一轮的 abort 毒化新会话（终审 #6）。
        if (!this.dismissedCache && !controller.signal.aborted) {
          this.lastError = err instanceof Error ? err.message : String(err);
        }
      })
      .finally(() => {
        if (this.op === run) this.op = null;
        this.controller = undefined;
      });
  }
}

let manager: VecPreloadManager | undefined;

export function getVecPreload(): VecPreloadManager {
  manager ??= new VecPreloadManager();
  return manager;
}

export function initVecPreload(deps: VecPreloadDeps): void {
  getVecPreload().wire(deps);
}

/** 测试隔离：丢弃单例（含 dismissedCache，重新读 config）。 */
export function __resetVecPreloadForTest(): void {
  manager = undefined;
}

/** 全项目统一向量闸：env 关闸（E2E/逃生门）或用户 dismissed。每请求调用，零 I/O。 */
export function isVecDisabled(): boolean {
  return process.env.MOLIO_VEC_DISABLED === '1' || getVecPreload().isDismissed();
}
