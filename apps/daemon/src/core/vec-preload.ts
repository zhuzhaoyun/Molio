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
