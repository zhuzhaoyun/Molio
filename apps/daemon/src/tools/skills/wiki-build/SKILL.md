---
name: wiki-build
description: "构建/重建本地知识库的 Wiki。扫描 vault 中所有源文件，从中构建一个结构化的 wiki（源文件摘要、实体、概念、对比、概述页），创建分层 INDEX（根索引 + 各目录索引）/log/hot，密集交叉链接。支持超长源文件（百万字级小说等）：prep.mjs 确定性预处理 + 分层 digest 构建 + 断点续传。开工前先侦察源文件：扫描版走 OCR、电子版直接抽文字，电子版文字层被坏字体污染则先用 fontmap.py 清洗。支持含图源文件（扫描版教材、PPT、带插图的 PDF/论文）：docling 抽图 → media.mjs 归置与规范化 → 页面内 ![[ ]] 嵌入 → 图版对账。也能把旧单索引库的索引重构为分层布局。Triggers on: 构建 wiki, 重建 wiki, build wiki, 扫描源文件构建, 初始构建, 重新构建知识库, start wiki build, 重构索引, 索引分层, 索引迁移, restructure index, 图片入库, 图版, 插图, 带图的源文件, 扫描版教材, 教材入库, figure, image ingest."
version: 2.6.0
---

# wiki-build: 构建 Wiki

Wiki 不是一次性输出，而是持续增长的复利资产——每次构建、导入、查询都会让它更丰富。

> **维护注记**：`wiki-*` 五件套（build/query/ingest/save/lint）同版本号共进——改任一 skill 时，五个 `version:` 一起 bump 到同一版本。
> **路径约定**：`<skill_dir>` 为本 `wiki-build` 目录绝对路径；`<vault_path>` 为知识库根目录路径（在库根目录下工作时为 `.`）。

---

## 按需加载参考规范（必读指引）

为避免无关场景塞满上下文，详细子规范拆分为独立参考文件，**命中对应条件时必须先读取对应文件再动手**：

1. **目录结构、Frontmatter、分层 `INDEX.md`、`hot/log` 与 CJK 加粗规范**（必遵）：
   读取 `<skill_dir>/references/conventions.md`
2. **源文件含 PDF / Office / 扫描件 / 插图**（开工前必读）：
   读取 `<skill_dir>/references/pdf-and-media.md`（先跑跨平台 `probe-pdf.py` 区分扫描版、正常文字层、方正坏字体文字层，再走 `docling` + `media.mjs`）
3. **存在超长源文件（单文件 >1.5MB / 约 50 万中文字 / 单次读不完）**（必读）：
   读取 `<skill_dir>/references/large-source.md`（走 `build-lock` → `prep` → L1 `digests` → 分块 `curate` → `verify-drafts` → `place` 确定性管线，严禁单轮通读）
4. **源文件是 XMind 思维导图（`.xmind`）**：严禁直接 `Read` 二进制原文件。先用同级 `wiki-ingest` 技能同款脚本提取结构化 Markdown 大纲再阅读/编译：
   ```bash
   node "<wiki_build_dir>/scripts/xmind-to-md.mjs" "<源文件绝对路径>"
   ```
   输出到 stdout；加密/损坏文件会以非 0 退出码在 stderr 报错。原 `.xmind` 只读，frontmatter `sources:` 记录原文件相对路径。

---

## 核心原则

- **源文件不可变**：`raw/`、`notes/`、`docs/` 等原始资料只读，绝对不能修改或删除。
- **合成而非搬运**：提炼跨源文件的综合论点、关系与洞察，而非单篇摘要堆砌。
- **密集交叉链接 + 零死链**：正文中只把最终页面集合里真实存在的页面包成 `[[页面名]]`（无独立页的名字用纯文本或先建 stub 页）；收尾必须通过 `deadcheck.mjs` 门禁（exit 0）。
- **图是内容不是附件**：含图语料必须把图归置到 `wiki/images/`、用 `![[wiki/images/<主名>/001.png]]` 完整相对路径嵌入、亲自看图写准斜体 caption，并通过 `media.mjs check` 门禁。
- **CJK 加粗防失效**：`**加粗**` 边缘若有括号/引号等标点且外侧紧贴汉字，必须在贴标点外侧补半角空格（详见 `references/conventions.md`）。

---

## 建页粒度（领域无关的三结构量判据）

哪些候选建页、建完整页还是 stub 页，只问三个结构量，不按预设实体类别拍脑袋：

1. **覆盖深度**：出现在几个独立区段/章节（跨度）。
2. **独立信息量**：去掉它，已有页面能否完整承载同等信息（一句描述就能并入其他页则无独立落点）。
3. **引用需求**：其他页面是否把它当作**讨论对象**而非**背景挂点**来提及。

### 讨论对象 vs 背景挂点（删除测试）
- **讨论对象**：句子以它为主语/宾语陈述其属性、行为、关系（读者会专门查它）。
- **背景挂点**：仅出现在方位/工具/附属语境，换成泛指后句意不损。
- **删除测试**：把该名字在所有出现处换成纯文本/泛指——若无任何页面话题悬空，即为背景挂点，**不建页、不包 `[[ ]]`**；若某处去掉后读者会问“它到底是谁”，则建页或建 stub。

### 三档落地
- **完整页**：出现在章节标题/目录中，或跨度 ≥2 区段且能提取实质内容（身份 + 关键事件/机制 + 关系）。
- **stub 页**：篇幅小但有明确被引用需求 → 完整 frontmatter + `stub: true` + 基于原文的一句话定性 + 关键关系链接（3–8 行）。收尾对入度=0 的孤儿 stub 降级清理。
- **不建页**：通用泛称，或跨度=1 且可并入其他页一句话的背景挂点。

---

## 标准构建流程

1. **重构索引快捷分支**：若用户仅要求「重构索引 / 索引分层迁移」且 `wiki/` 已存在，直接运行：
   ```bash
   node "<skill_dir>/scripts/index-audit.mjs" migrate --vault "<vault_path>"
   node "<skill_dir>/scripts/index-audit.mjs" check --vault "<vault_path>"
   ```
   记录 `wiki/log.md` 后即可收尾，不重建页面。
2. **扫描与源文件侦察**：
   - 列出 `<vault_path>` 下所有非隐藏源文件（跳过 `wiki/` 与 `.molio/`）；
   - 若存在 PDF，**先读 `references/pdf-and-media.md` 并运行 `probe-pdf.py`** 定性（扫描版 / 坏字体 / 正常电子版）；含图源文件先完成 `docling` + `media.mjs collect` 产出 `media-<主名>.md`。
3. **检查既有 Wiki**：若 `<vault_path>/wiki/INDEX.md` 已存在，先跑 `index-audit.mjs migrate` 确保已是分层索引，再读根 `INDEX.md` 与各目录 `INDEX.md`，增量补充更新、不重复建页。
4. **按规模建页与安置**：
   - **普通规模源文件（≤1.5MB）**：通读源文件，按「建页粒度」与 `references/conventions.md` 创建 `source / entity / concept / comparison / overview` 页面，更新各目录 `wiki/<dir>/INDEX.md`。
   - **超长源文件（>1.5MB）**：严格按 `references/large-source.md` 执行（`build-lock acquire` → `prep.mjs` → L1 `digests` → 分块审 `curation-<x>.tsv` → `curate.mjs split` → 分批建页 → `verify-drafts.mjs` → `place.mjs` → 主 agent 写 `comparisons/`）。
5. **确定性对账门禁（全部必须 exit 0）**：
   ```bash
   # 超长管线先跑 linkpass 自动补链与 sweep 引文核验（详见 references/large-source.md）
   node "<skill_dir>/scripts/deadcheck.mjs" --vault "<vault_path>"
   node "<skill_dir>/scripts/cjk-emphasis-check.mjs" --vault "<vault_path>"
   # 含图库必加：
   node "<skill_dir>/scripts/media.mjs" check --vault "<vault_path>"
   ```
   发现死链、裂图或 CJK 加粗失效必须修复后重跑直至 exit 0。
6. **同步根索引、日志与热缓存**：
   - 创建或更新根 `wiki/INDEX.md`，运行脚本自动校准各目录页数并对账：
     ```bash
     node "<skill_dir>/scripts/index-audit.mjs" recount --vault "<vault_path>"
     node "<skill_dir>/scripts/index-audit.mjs" check --vault "<vault_path>"
     ```
   - 在 `wiki/log.md` 顶部追加 `build` 记录，**全量重写** `wiki/hot.md`（~500 字）；
   - 若加过构建锁，执行 `build-lock.mjs release`。
7. **汇报**：真实统计页面数（按目录汇报，严禁凭记忆估算）、核心论点摘要、剩余知识缺口，并明确确认 `deadcheck` 与 `index-audit check`（含图库外加 `media.mjs check`）全部通过。
