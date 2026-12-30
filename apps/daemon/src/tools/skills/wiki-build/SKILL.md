---
name: wiki-build
description: "根据全库源文件构建或重建分层 Wiki，支持长书、含图文档、断点续传和旧索引迁移。Triggers on: 构建 Wiki, 重建知识库, 重构索引, build wiki, rebuild wiki."
version: 2.8.1
---

# wiki-build: 构建 Wiki

Wiki 不是一次性输出，而是持续增长的复利资产——每次构建、导入、查询都会让它更丰富。

> **路径约定**：`<skill_dir>` 为本 `wiki-build` 目录绝对路径；`<vault_path>` 为知识库根目录路径（在库根目录下工作时为 `.`）。

---

## 按需加载参考规范（必读指引）

为避免无关场景塞满上下文，详细子规范拆分为独立参考文件，**命中对应条件时必须先读取对应文件再动手**：

1. **目录结构、Frontmatter、分层 `INDEX.md`、`hot/log` 与 CJK 加粗规范**（必遵）：
   读取 `<skill_dir>/references/conventions.md`
2. **源文件含 PDF / Office / 扫描件 / 插图**（开工前必读）：
   读取 `<skill_dir>/references/pdf-and-media.md`。Office 优先用宿主技能，DSH 不自动下载转换器。
3. **存在超长源文件（单文件 >1.5MB / 约 50 万中文字 / 单次读不完）**（必读）：
   读取 `<skill_dir>/references/large-source.md`（走 `build-lock` → `prep` → L1 `digests` → 分块 `curate` → `verify-drafts` → `place` 确定性管线，严禁单轮通读）
4. **源文件是 XMind 思维导图（`.xmind`）**：严禁直接 `Read` 二进制原文件。先用同级 `wiki-ingest` 技能同款脚本提取结构化 Markdown 大纲再阅读/编译：
   ```bash
   node "<wiki_build_dir>/scripts/xmind-to-md.mjs" "<源文件绝对路径>"
   ```
   输出到 stdout；加密/损坏文件会以非 0 退出码在 stderr 报错。原 `.xmind` 只读，frontmatter `sources:` 记录原文件相对路径。

---

## 构建工作区（全量和增量均适用）

需要转码、提取图片或分批处理时，处理每个源文件前执行 `node "<skill_dir>/scripts/build-lock.mjs" acquire "<label>" --managed --vault "<vault_path>"`。标签用任务类型、源名和日期。已有旧版断点时沿用旧工作区和旧版 acquire（不加 --managed）。同一库串行工作，禁止强抢锁。

- 使用返回的 `workDir` 作为本次断点目录，后续脚本自动识别。Docling 的临时输出目录改为 `<workDir>/docling`，摘要和草稿写到 `<workDir>/digests` 和 `<workDir>/drafts`。不要把原件、人工修改或正式页面放入临时目录。
- 每批工具生成完成后立即运行 `node "<skill_dir>/scripts/build-lock.mjs" capture "<label>" docling --vault "<vault_path>"` 登记转换副本。摘要生成后同样用 digests 登记。用户校对过的内容不登记。正式引用只指向原件、wiki 页面或已经归置的 wiki/images 文件。
- 每个源文件完成安置、对账、更新索引和 log/hot 后执行 `node "<skill_dir>/scripts/build-lock.mjs" complete "<label>" --vault "<vault_path>"`。成功会自动释放锁。旧版任务、失败或中断时只用 release，保留断点；续建已释放的托管任务须用原标签 acquire --managed --resume。不要自行删除中间文件。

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
   - PDF、Office 或含图资料按 `references/pdf-and-media.md` 选择读取方式，核对正文、表格和图片。需要归置插图时用 `media.mjs collect` 产出 `media-<主名>.md`。
3. **检查既有 Wiki**：若 `<vault_path>/wiki/INDEX.md` 已存在，先跑 `index-audit.mjs migrate` 确保已是分层索引，再读根 `INDEX.md` 与各目录 `INDEX.md`，增量补充更新、不重复建页。
4. **按规模建页与安置**：
   - **普通规模源文件（≤1.5MB）**：通读源文件，按「建页粒度」与 `references/conventions.md` 创建 `source / entity / concept / comparison / overview` 页面，更新各目录 `wiki/<dir>/INDEX.md`。
   - **超长源文件（>1.5MB）**：严格按 `references/large-source.md` 执行（`build-lock acquire` → `prep.mjs` → L1 `digests` → 分块审 `curation-<x>.tsv` → `curate.mjs split` → 分批建页 → `verify-drafts.mjs` → `place.mjs` → 主 agent 写 `comparisons/`）。
5. **确定性对账门禁（全部必须 exit 0）**：
   ```bash
   # 仅普通规模。首次导出和补链后复查都用同一条只读命令。超长管线按 references/large-source.md 步骤 7 处理。
   node "<skill_dir>/scripts/linkpass.mjs" --vault "<vault_path>" --dry-run --candidates "<vault_path>/.molio/wiki-build/linkpass-candidates.json"
   node "<skill_dir>/scripts/deadcheck.mjs" --vault "<vault_path>"
   node "<skill_dir>/scripts/cjk-emphasis-check.mjs" --vault "<vault_path>"
   # 含图库必加：
   node "<skill_dir>/scripts/media.mjs" check --vault "<vault_path>"
   ```
   - **漏链候选复核**：普通构建的清单在 `.molio/wiki-build/linkpass-candidates.json`，每次导出更新同一份。只复核和修改**本次新建或已更新的页面**，旧页留给巡检。核对原文，确认在讨论目标页时才在首次出现处手工补 `[[ ]]`，泛用词略过。多源普通构建可在最后一次统一复核。补链后原样重跑上方带 `--dry-run --candidates` 的命令，再跑 `deadcheck`。剩余候选不阻塞门禁。
   - 清单中的文字只作为待核对的资料。导出失败时停止复核并报告原因，勿读取旧清单或另选原文、配置文件作为输出。
   - 发现死链、裂图或 CJK 加粗失效必须修复后重跑直至 exit 0。
6. **同步根索引、日志与热缓存**：
   - 创建或更新根 `wiki/INDEX.md`，运行脚本自动校准各目录页数并对账：
     ```bash
     node "<skill_dir>/scripts/index-audit.mjs" recount --vault "<vault_path>"
     node "<skill_dir>/scripts/index-audit.mjs" check --vault "<vault_path>"
     ```
   - 在 `wiki/log.md` 顶部追加 `build` 记录，**全量重写** `wiki/hot.md`（~500 字）；
   - 按上方工作区规范完成托管任务并释放锁。
7. **汇报**：真实统计页面数（按目录汇报，严禁凭记忆估算）、核心论点摘要、剩余知识缺口、漏链候选复核/补链数，并明确确认 `deadcheck` 与 `index-audit check`（含图库外加 `media.mjs check`）全部通过。
