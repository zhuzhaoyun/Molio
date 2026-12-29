/**
 * Vault 文件语义向量层（检索 P0 层 2）——嵌入器 + 向量表 + 暴力余弦扫。
 * 设计：docs/2026-10-10-retrieval-p0.md §4.2；成本实测：
 * docs/2026-10-27-embedding-phase3-feasibility.md §四（bge-small-zh-v1.5 q8：
 * 包体 +54MB(mac)/+37MB(win)、内存净增 120–150MB、吞吐 ~170 块/s）。
 *
 * 形态与层 1（vault-search.ts）同构：整库 walk 分片让位（registerBuild 单行道、
 * 'vec' 令牌与字面构建互不阻塞）、mtime/size 判变（向量行回显 + model 列，换
 * 模型即全量重算）、搜索侧自动建库 + 空库 seeded 标记。区别只有两处：
 *  - 指纹不可增量修补：文件变了就整份重嵌（块均值池化，L2 归一后存一行）；
 *  - 降级即隐形：模型没下载/加载失败 → available:false，调用方退回纯字面，
 *    用户无感知（红线：层 2 永远不能让层 1 变慢或变坏）。
 *
 * 嵌入器可注入（Embedder 接口）：测试用确定性 stub，不拉真模型；真模型只在
 * TransformersEmbedder 里按需动态 import——@huggingface/transformers 拖着
 * onnxruntime-node 原生依赖（安装体积大头），除打包白名单（打包切片处理）外
 * 必须保持「不用不加载」。
 */
import fs from 'node:fs';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { getVault, type SqliteDb } from './db.js';
import { isIndexableExt, readIndexableContent, registerBuild, getInflight, MAX_INDEX_FILE_BYTES, sizeCapFor, parserRevFor, type VecSide } from './vault-search.js';
import { isPrunedDirName, MAX_DIR_ENTRIES, MAX_TOTAL } from './vault-prune.js';
import { isVecModelPresent, vecModelsRoot } from './vec-preload.js';

export const EMBED_MODEL_ID = 'Xenova/bge-small-zh-v1.5';

/**
 * 搜索等在途向量构建的等待界（ms）。覆盖「并发双搜共享同一次构建」的并入窗口
 * （小构建毫秒级）；超过即降级纯字面——排队/长构建绝不上搜索路径（层 2 永不
 * 拖慢层 1 红线的量化口径）。
 */
export const VEC_SEARCH_JOIN_TIMEOUT_MS = 300;

/** 单块上限（字符）。bge 的 512 token ≈ 300–500 汉字，留余量给 tokenizer 差异。 */
export const CHUNK_CHARS = 400;
/**
 * 单文件最多嵌的块数。指纹取各块均值——8 块 ≈ 3200 字，覆盖绝大多数笔记的
 * 有效语义；超出部分截断（指纹允许不完美，索引成本必须有上界：2MB 文本不设限
 * 就是 5000+ 块 × 6ms，一个文件拖垮整库重建预算）。
 */
export const MAX_VEC_CHUNKS = 8;

/** 嵌入器接口——真实实现与测试 stub 的共同形状。向量必须已 L2 归一。 */
export interface Embedder {
  readonly modelId: string;
  /** 永久降级标记：置位后调用方直接走纯字面，不再尝试嵌入（TransformersEmbedder 加载失败时置位）。 */
  failed?: boolean;
  embed(texts: string[]): Promise<Float32Array[]>;
  dispose(): Promise<void>;
}

/**
 * 分块：段落优先打包，超长段落硬切。纯函数（单测钉行为）。
 * 空白内容返回 []（不产生向量行——没有可比较的语义）。
 */
export function chunkText(content: string, maxChars = CHUNK_CHARS, maxChunks = MAX_VEC_CHUNKS): string[] {
  const chunks: string[] = [];
  let cur = '';
  const push = (): void => {
    if (cur.trim()) chunks.push(cur);
    cur = '';
  };
  for (const para of content.split(/\n+/)) {
    if (para.length > maxChars) {
      push(); // 超长段落前先收尾当前块
      for (let i = 0; i < para.length && chunks.length < maxChunks; i += maxChars) {
        chunks.push(para.slice(i, i + maxChars));
      }
      if (chunks.length >= maxChunks) return chunks;
      continue;
    }
    if (cur.length + para.length + 1 > maxChars) push();
    if (chunks.length >= maxChunks) return chunks;
    cur = cur ? `${cur}\n${para}` : para;
  }
  push();
  return chunks;
}

/** 各块嵌入的均值池化 + L2 归一。空输入返回 undefined（调用方跳过该文件）。 */
export function meanPool(vectors: Float32Array[]): Float32Array | undefined {
  if (vectors.length === 0) return undefined;
  const out = new Float32Array(vectors[0]!.length);
  for (const v of vectors) {
    for (let i = 0; i < out.length; i++) out[i]! += v[i]!;
  }
  let norm = 0;
  for (let i = 0; i < out.length; i++) {
    out[i]! /= vectors.length;
    norm += out[i]! * out[i]!;
  }
  norm = Math.sqrt(norm);
  if (norm === 0) return undefined;
  for (let i = 0; i < out.length; i++) out[i]! /= norm;
  return out;
}

/**
 * 真实嵌入器：transformers.js（onnxruntime-node 后端）+ q8 量化。
 * 中国网络默认走 hf-mirror（正式镜像链 ModelScope→hf-mirror→OSS 在下载切片接，
 * 届时替换 remoteHost 决策点）；模型文件缓存后冷加载 0.1s（Task 0 实测）。
 * 闲置 10 分钟卸载：净增 120–150MB RSS 不能常驻——daemon 还有图谱/索引/会话。
 */
const IDLE_UNLOAD_MS = 10 * 60_000;

/**
 * 嵌入器加载环境判定（纯函数，单测钉行为）：本地模型目录在 → 从磁盘加载
 * （预载链下载产物，打包后唯一可行路径——node_modules 缓存在 Program Files
 * 只读）；不在 → 维持今天已发布的远端路径（hf-mirror 直下，缓存到
 * transformers 默认目录，dev 场景）。MOLIO_HF_REMOTE_HOST 覆盖语义不变。
 */
export function resolveEmbedderEnv(
  modelsRoot: string | null, remoteHostOverride?: string,
): { allowLocalModels: boolean; localModelPath?: string; remoteHost: string } {
  return {
    allowLocalModels: modelsRoot != null,
    localModelPath: modelsRoot ?? undefined,
    remoteHost: remoteHostOverride ?? 'https://hf-mirror.com',
  };
}

export class TransformersEmbedder implements Embedder {
  readonly modelId = EMBED_MODEL_ID;
  /** 加载失败后置位：调用方据此走降级，不再反复尝试（重试时机=进程重启或显式 reset）。 */
  failed = false;
  private extractor?: (
    texts: string | string[],
    opts: { pooling: string; normalize: boolean },
  ) => Promise<{ data: Float32Array }>;
  private loadPromise?: Promise<void>;
  private idleTimer?: ReturnType<typeof setTimeout>;

  private async ensureLoaded(): Promise<void> {
    if (this.extractor) return;
    this.loadPromise ??= (async () => {
      const tf = await import('@huggingface/transformers');
      const env = resolveEmbedderEnv(
        isVecModelPresent() ? vecModelsRoot() : null,
        process.env.MOLIO_HF_REMOTE_HOST,
      );
      tf.env.allowLocalModels = env.allowLocalModels;
      if (env.localModelPath !== undefined) tf.env.localModelPath = env.localModelPath;
      tf.env.remoteHost = env.remoteHost;
      const pipe = await tf.pipeline('feature-extraction', EMBED_MODEL_ID, { dtype: 'q8' });
      this.extractor = (texts, opts) =>
        pipe(texts, { pooling: opts.pooling as 'cls', normalize: opts.normalize }) as Promise<{ data: Float32Array }>;
    })();
    try {
      await this.loadPromise;
    } catch (err) {
      this.loadPromise = undefined;
      this.failed = true;
      throw err;
    }
  }

  async embed(texts: string[]): Promise<Float32Array[]> {
    if (this.failed) throw new Error('embedder previously failed (degraded)');
    await this.ensureLoaded();
    // 每次使用重置闲置计时；卸载后下次 embed 走重新加载（缓存命中 ~0.1s）
    clearTimeout(this.idleTimer);
    this.idleTimer = setTimeout(() => void this.dispose(), IDLE_UNLOAD_MS);
    this.idleTimer.unref?.();
    const out: Float32Array[] = [];
    for (const text of texts) {
      const tensor = await this.extractor!(text, { pooling: 'cls', normalize: true });
      // 拷贝出 tensor 缓冲：底层 may be reused/freed by runtime after dispose
      out.push(new Float32Array(tensor.data));
    }
    return out;
  }

  async dispose(): Promise<void> {
    clearTimeout(this.idleTimer);
    this.idleTimer = undefined;
    this.extractor = undefined;
    this.loadPromise = undefined;
    // transformers.js v3 无显式释放 API；丢引用交 onnxruntime GC（Task 0 实测
    // 卸载路径=丢 pipeline 引用后 RSS 回落）。
  }

  /** failed 复位（预载链重试的前置动作）；已加载的 extractor 保留不动。 */
  resetFailed(): void {
    this.failed = false;
    this.loadPromise = undefined;
  }
}

/** daemon 运行时共享的单例（接线切片使用；测试各造各的 stub，不经这里）。 */
let shared: TransformersEmbedder | undefined;
export function getSharedEmbedder(): TransformersEmbedder {
  shared ??= new TransformersEmbedder();
  return shared;
}

/** 向量重建参数——与层 1 ReindexOpts 同款分片语义。 */
export interface VecBuildOpts {
  maxTotal?: number;
  yieldEvery?: number;
  shouldStop?: () => boolean;
  /** 每文件处理完回报（切片③ 进度 UI 的数据源之一；注册表同款数值）。 */
  onProgress?: (p: { processed: number; indexed: number }) => void;
}

/** 建索引进度快照（切片③：状态条「建向量索引中 N/M」的数据源）。 */
export interface VecBuildProgressSnapshot {
  active: boolean;
  processed: number;
  indexed: number;
}

/** 进度注册表——vecBuildVault 无论被谁触发（搜索 bootstrap/sweeper/预载链）都写入。 */
const buildProgress = new WeakMap<SqliteDb, Map<string, VecBuildProgressSnapshot>>();

export function getVecBuildProgress(db: SqliteDb, vaultId: string): VecBuildProgressSnapshot | undefined {
  return buildProgress.get(db)?.get(vaultId);
}

/** 任一库正在建向量索引（体检探针用，全局布尔，不分库）。 */
export function hasActiveVecBuild(db: SqliteDb): boolean {
  for (const snap of buildProgress.get(db)?.values() ?? []) {
    if (snap.active) return true;
  }
  return false;
}

function reportProgress(
  db: SqliteDb, vaultId: string, active: boolean, processed: number, indexed: number,
  onProgress: VecBuildOpts['onProgress'], notify: boolean,
): void {
  let byVault = buildProgress.get(db);
  if (!byVault) {
    byVault = new Map();
    buildProgress.set(db, byVault);
  }
  byVault.set(vaultId, { active, processed, indexed });
  // 首末两次是注册表状态翻转（开始/收尾），只记账不通知——onProgress 语义=
  // 「又处理完一个文件」，UI 进度按它递增。
  if (notify) onProgress?.({ processed, indexed });
}

/**
 * 全 daemon 向量构建串行队列（切片③）：搜索 bootstrap / sweeper 保鲜 / 预载链
 * bootstrap 三个 fire-and-forget 入口统一过此队列——onnxruntime 的 CPU 线程
 * 不给并发构建抢（多库同时暖机就是 CPU 争用），串行换来可预测。搜索侧 await
 * 的路径不经此队列（ensureVecIndexed 原样），层 1 零新增等待。
 */
let buildChain: Promise<unknown> = Promise.resolve();
export function queueVecBuild<T>(fn: () => Promise<T>): Promise<T> {
  const next = buildChain.then(fn, fn);
  // 链不被单个失败打断；但失败必须有迹可循——切片④ 打包冒烟发现静默吞错后
  // 排障无从下手（打包形态嵌入器加载失败＝永远 pending，一行日志都没有）。
  buildChain = next.catch((err: unknown) => {
    console.error('[vec] 向量构建失败（该库静默降级纯字面，重试时机=下次保鲜/重启）:', err instanceof Error ? err.message : err);
  });
  return next;
}

// A job may wait behind several other vaults. Recheck its registration before
// starting, as well as after each asynchronous embedding inside vecBuildVault.
export function queueVaultVecBuild(db: SqliteDb, id: string, build: () => Promise<void>): Promise<void> {
  const registered = getVault(db, id);
  return queueVecBuild(async () => {
    if (!db.open || (registered && getVault(db, id)?.path !== registered.path)) return;
    await build();
  });
}

/**
 * 整库重建一个 vault 的向量表。与 reindexVault 同款剪枝与分片；未变文件
 * （mtime/size/model 三者与向量行一致）只 stat 不读不嵌。空内容文件不产生
 * 向量行（无语义可比），每次重建会重读一次——量级可忽略。
 */
export async function vecBuildVault(
  db: SqliteDb, vaultId: string, vaultPath: string, embedder: Embedder, opts: VecBuildOpts = {},
): Promise<{ indexed: number; removed: number }> {
  const maxTotal = opts.maxTotal ?? MAX_TOTAL;
  const yieldEvery = opts.yieldEvery ?? 50;
  const shouldStop = opts.shouldStop ?? (() => false);
  const seen = new Set<string>();
  let indexed = 0;
  let processed = 0;
  let removed = 0;
  // A vault can disappear while the model is processing a batch.
  const registered = getVault(db, vaultId);
  reportProgress(db, vaultId, true, 0, 0, opts.onProgress, false);
  try {

    const upsert = db.prepare(
      `INSERT INTO vault_files_vec(vault_id, file_path, model, mtime, size, chunks, vector, parser_rev)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(vault_id, file_path) DO UPDATE SET
         model = excluded.model, mtime = excluded.mtime, size = excluded.size,
         chunks = excluded.chunks, vector = excluded.vector, parser_rev = excluded.parser_rev`,
    );
    const delRow = db.prepare('DELETE FROM vault_files_vec WHERE vault_id = ? AND file_path = ?');
    const walk = async (absDir: string, relBase: string): Promise<void> => {
      let entries: fs.Dirent[];
      try {
        entries = fs.readdirSync(absDir, { withFileTypes: true });
      } catch {
        return;
      }
      if (entries.length > MAX_DIR_ENTRIES) return;
      for (const entry of entries) {
        if (shouldStop()) return;
        if (seen.size >= maxTotal) return;
        if (isPrunedDirName(entry.name)) continue;
        const rel = relBase ? `${relBase}/${entry.name}` : entry.name;
        const abs = path.join(absDir, entry.name);
        if (entry.isDirectory()) {
          await walk(abs, rel);
        } else if (entry.isFile() && isIndexableExt(rel)) {
          seen.add(rel);
          const stat = await fs.promises.stat(abs).catch(() => undefined);
          // 消失/过大：与层 1 同款即时清行（过大留着旧向量是语义 stale）
          if (!stat?.isFile() || stat.size > sizeCapFor(rel)) {
            delRow.run(vaultId, rel);
            processed++;
            reportProgress(db, vaultId, true, processed, indexed, opts.onProgress, true);
            if (yieldEvery > 0 && processed % yieldEvery === 0) {
              await new Promise((resolve) => setImmediate(resolve));
            }
            continue;
          }
          const row = db.prepare(
            'SELECT 1 FROM vault_files_vec WHERE vault_id = ? AND file_path = ? AND model = ? AND mtime = ? AND size = ? AND parser_rev = ?',
          ).get(vaultId, rel, embedder.modelId, Math.floor(stat.mtimeMs), stat.size, parserRevFor(rel));
          if (!row) {
            const content = readIndexableContent(abs);
            if (content === undefined) {
              // 读不出/解析失败（如 .xmind 被加密）：与层 1 同款即时清行——
              // 留着旧向量是语义 stale，FTS 侧此刻已删，两侧必须一致。
              delRow.run(vaultId, rel);
            } else {
              const chunks = chunkText(content);
              const vec = meanPool(chunks.length ? await embedder.embed(chunks) : []);
              if (registered && getVault(db, vaultId)?.path !== registered.path) return;
              if (vec) {
                upsert.run(
                  vaultId, rel, embedder.modelId, Math.floor(stat.mtimeMs), stat.size,
                  chunks.length, Buffer.from(vec.buffer, vec.byteOffset, vec.byteLength), parserRevFor(rel),
                );
                indexed++;
              }
            }
          }
          processed++;
          reportProgress(db, vaultId, true, processed, indexed, opts.onProgress, true);
          if (yieldEvery > 0 && processed % yieldEvery === 0) {
            await new Promise((resolve) => setImmediate(resolve));
          }
        }
      }
    };
    await walk(vaultPath, '');

    // 收尾清除磁盘上已消失的路径（含换模型后的旧行——seen 按 rel 记，模型切换的
    // 行还在 seen 里，由「三要素不一致→重算」处理，不在此误删）。
    // shouldStop 中途收工时必须跳过：seen 不完整，未走到的文件不是「已消失」——
    // 误删会让「已语义化」的库整库打回空表（保鲜门槛失活 + 首搜重付全库嵌入），
    // 与 reindexVault 的中途防误删同款。
    if (!shouldStop()) {
      const known = db.prepare('SELECT file_path FROM vault_files_vec WHERE vault_id = ?')
        .all(vaultId) as Array<{ file_path: string }>;
      const stale = known.map((r) => r.file_path).filter((p) => !seen.has(p));
      removed = stale.length;
      if (removed > 0) {
        const del = db.prepare('DELETE FROM vault_files_vec WHERE vault_id = ? AND file_path = ?');
        const batch = db.transaction((paths: string[]) => {
          for (const p of paths) del.run(vaultId, p);
        });
        const chunk = yieldEvery > 0 ? yieldEvery : removed;
        for (let i = 0; i < removed; i += chunk) {
          if (i > 0) await new Promise((resolve) => setImmediate(resolve));
          batch(stale.slice(i, i + chunk));
        }
      }
    }
  } finally {
    // 无论成败（含 shouldStop 提前收工/嵌入抛错）都翻 active=false——悬挂的
    // active 会让状态条永远「建索引中」。
    reportProgress(db, vaultId, false, processed, indexed, opts.onProgress, false);
  }
  return { indexed, removed };
}

/** 等（没有则触发）一次向量构建；并发调用共享同一次构建（与字面构建互不阻塞）。 */
export function ensureVecIndexed(
  db: SqliteDb, vaultId: string, vaultPath: string, embedder: Embedder, opts: VecBuildOpts = {},
): Promise<void> {
  return registerBuild(db, vaultId, 'vec', () => vecBuildVault(db, vaultId, vaultPath, embedder, opts));
}

export interface VecSearchResult {
  /** false = 模型不可用（未下载/加载失败），调用方退回纯字面，results 恒空 */
  available: boolean;
  results: Array<{ filePath: string; score: number }>;
}

/** 空库 seeded 标记（语义同 vault-search.ts 的 seededVaults，向量层单独记账）。 */
const vecSeeded = new WeakMap<SqliteDb, Set<string>>();

/**
 * 语义搜索：查询文本嵌入 → 该 vault 全向量暴力余弦（行内向量已归一，点积即
 * 余弦）→ 降序取 top。万文件 × 512 维 ≈ 5M 次乘加，毫秒到几十毫秒（§4.2 判定）。
 * 任何嵌入侧失败（未下载/加载失败/推理抛错）都降级为 available:false——
 * 这条路径上不许抛错，否则层 2 一次抽风就拖死整个搜索接口。
 */
export async function vecSearch(
  db: SqliteDb, vaultId: string, vaultPath: string, query: string,
  embedder: Embedder, limit = 10,
): Promise<VecSearchResult> {
  const trimmed = query.replace(/\s+/g, ' ').trim().slice(0, CHUNK_CHARS);
  if (!trimmed) return { available: true, results: [] };
  if (embedder.failed) return { available: false, results: [] };

  // 有 in-flight 向量构建先「有界地」等它（切片③ 终审修复：预载链自动 bootstrap
  // 让 in-flight 可能是分钟级整库构建——无界 await 会把 HTTP 搜索挂死，层 1 红线）。
  // 300ms 内并上（并发双搜共享构建的窗口语义保留，小构建毫秒级完成）；超界立即
  // 诚实降级纯字面，构建在后台继续，下次搜索自然可搜。空表且没建过才触发一次。
  const building = getInflight(db, vaultId, 'vec');
  if (building) {
    const JOIN_TIMEOUT = Symbol('vec-join-timeout');
    const joined = await Promise.race([
      building.then(() => undefined, () => JOIN_TIMEOUT),
      delay(VEC_SEARCH_JOIN_TIMEOUT_MS).then(() => JOIN_TIMEOUT),
    ]);
    if (joined === JOIN_TIMEOUT) return { available: false, results: [] };
  } else if (!db.prepare('SELECT 1 FROM vault_files_vec WHERE vault_id = ? LIMIT 1').get(vaultId)) {
    if (!vecSeeded.get(db)?.has(vaultId)) {
      const vault = getVault(db, vaultId);
      if (!vault) return { available: true, results: [] };
      try {
        await ensureVecIndexed(db, vaultId, vaultPath, embedder);
      } catch {
        return { available: false, results: [] }; // 建库失败（多为模型侧）→ 降级
      }
      let seeded = vecSeeded.get(db);
      if (!seeded) {
        seeded = new Set<string>();
        vecSeeded.set(db, seeded);
      }
      seeded.add(vaultId);
    }
  }

  // 空表＝此刻没有可用向量数据（建库失败后的 seeded 空表 / 库被清空）：诚实报
  // available:false——2 字查询据此落回 LIKE 兜底，而不是谎报可用拿空页糊弄
  //（≥3 侧无观感差：无向量行时融合本来就是纯字面）。也省掉一次白付的查询嵌入。
  if (!db.prepare('SELECT 1 FROM vault_files_vec WHERE vault_id = ? LIMIT 1').get(vaultId)) {
    return { available: false, results: [] };
  }

  let queryVec: Float32Array;
  try {
    queryVec = (await embedder.embed([trimmed]))[0]!;
  } catch {
    return { available: false, results: [] };
  }

  const rows = db.prepare('SELECT file_path, vector FROM vault_files_vec WHERE vault_id = ?')
    .all(vaultId) as Array<{ file_path: string; vector: Buffer }>;
  const scored: Array<{ filePath: string; score: number }> = [];
  for (const row of rows) {
    const v = new Float32Array(row.vector.buffer, row.vector.byteOffset, row.vector.byteLength / 4);
    let dot = 0;
    for (let i = 0; i < queryVec.length && i < v.length; i++) dot += queryVec[i]! * v[i]!;
    scored.push({ filePath: row.file_path, score: dot });
  }
  scored.sort((x, y) => y.score - x.score);
  return { available: true, results: scored.slice(0, limit) };
}

/**
 * 搜索侧注入的向量面（切片② 接线）：searchVaultFiles 的 opts.vec 由此构造。
 * 首建不阻塞搜索（红线：层 2 永不拖慢层 1）——空表＋未 seeded＋无 in-flight 时
 * 后台 fire-and-forget 建库、本轮降级 available:false（调用方退纯字面，用户无感）；
 * 其余情况走 vecSearch（它内部处理 in-flight 等待与空表扫描）。seeded 用与
 * vecSearch 同一个 WeakMap，双入口不会重复触发建库。建库失败（多为模型侧）
 * 吞掉静默降级，重试时机＝进程重启（embedder.failed 置位后同样走降级）。
 */
export function createVecSide(db: SqliteDb, vaultId: string, vaultPath: string, embedder: Embedder): VecSide {
  return {
    async search(query: string, limit: number): Promise<VecSearchResult> {
      const empty = !db.prepare('SELECT 1 FROM vault_files_vec WHERE vault_id = ? LIMIT 1').get(vaultId);
      if (empty && !getInflight(db, vaultId, 'vec') && !vecSeeded.get(db)?.has(vaultId)) {
        let seeded = vecSeeded.get(db);
        if (!seeded) {
          seeded = new Set<string>();
          vecSeeded.set(db, seeded);
        }
        seeded.add(vaultId);
        // 过串行队列（切片③）：registerBuild 在队列轮到时才注册——排队期间没有
        // inflight，并发到达的搜索见 空表→诚实降级纯字面（层 1 绝不等队列，红线
        // 不破）；构建仍全 daemon 只付一次（seeded 挡重复入队）。
        void queueVaultVecBuild(db, vaultId, () => registerBuild(db, vaultId, 'vec', () => vecBuildVault(db, vaultId, vaultPath, embedder)))
          .catch(() => {});
        return { available: false, results: [] };
      }
      return vecSearch(db, vaultId, vaultPath, query, embedder, limit);
    },
  };
}
