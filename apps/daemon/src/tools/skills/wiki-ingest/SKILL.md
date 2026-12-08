---
name: wiki-ingest
description: "将源文件/资料增量导入（入库）到现有 wiki，使知识持续积累和演进。读取源文件，生成或更新 source 摘要页与实体/概念/对比等页面，建立交叉链接，检测矛盾，更新分层 INDEX/log/hot（旧单索引库首次入库时自动升级为分层索引）。支持显式文件路径、URL、或无显式目标时自动找最近 raw/wechat 暂存资料。Triggers on: 入库, 导入, 整理进知识库, 保存到知识库, 归档这个文件, ingest, add this to the wiki, process this source, 把这个文件加入 wiki, read and file this."
version: 2.6.0
---

# wiki-ingest: 增量导入（入库）

将指定的源文件或资料增量编译并融入现有 Wiki 网络，使知识持续积累演进。

> **路径与共享规范**：设 `<wiki_build_dir>` 为与本技能同级的 `wiki-build` 目录绝对路径，`<vault_path>` 为知识库根目录路径（在库根目录下时为 `.`）。
> 目录结构、YAML Frontmatter、`hot.md` / `log.md` 格式及 CJK 加粗规范统一遵循 **`<wiki_build_dir>/references/conventions.md`**（动笔前先读）。

---

## 核心原则

- **源文件不可变**：只能读取源文件，严禁修改、重命名或删除（外部文件入库先复制到 `<vault_path>/raw/` 下保存原件）。
- **融合而非孤立堆砌**：已有同名/同概念页面优先并入更新，新页面与已有页面双向织入 `[[wiki 链接]]`；零星背景提及不独立建页（建页判据与 `wiki-build/SKILL.md`「建页粒度」一致）。
- **显式矛盾检测**：新资料与既有 Wiki 内容冲突时，必须在**新旧两个页面**都加上 `> [!contradiction]` callout 说明冲突点与核实方向，并告知用户。

---

## 确定导入目标

1. **显式文件路径**：用户指定了文件路径 → 若文件在知识库外部，先原样拷入 `<vault_path>/raw/` 再读取；实体文件（PDF/图片等）在 `raw/` 内本身就是源文件，不要再额外建 `.md` 暂存副本。
2. **URL / 网页分享**：
   - `mp.weixin.qq.com` 链接**必须**使用同级 `wechat-article-extractor` 技能提取正文（禁止用海外 WebFetch）：
     ```bash
     node "<wechat_extractor_dir>/extract.js" "<url>"
     ```
     退出码为 2 时提示用户手动粘贴正文。提取出的 Markdown 先存入 `<vault_path>/raw/` 作为不可变源文件。
   - 其他普通链接抓取正文落入 `<vault_path>/raw/` 后再编译入库。
3. **无显式目标（如仅说「入库」「整理进知识库」）**：查找 `<vault_path>/raw/wechat/YYYY-MM-DD/` 下最近新增的暂存资料；若有多份或无法确定，先问用户确认，不要猜测。

---

## 特殊类型源文件按需加载

- **XMind 思维导图（`.xmind`）**：严禁直接 `Read` 二进制 `.xmind`。先运行独立脚本提取结构化 Markdown 大纲，再按标准步骤编译入库（`sources:` 记录原 `.xmind` 相对路径，不修改原文件）：
  ```bash
  node "<wiki_build_dir>/scripts/xmind-to-md.mjs" "<源文件绝对路径>"
  ```
- **PDF / Office / 扫描件 / 含图资料**：必须先读 `<wiki_build_dir>/references/pdf-and-media.md`（先跑 `probe-pdf.py` 侦察字体与扫描层，再用 `docling --image-export-mode referenced` + `media.mjs collect` 归置图片到 `wiki/images/<主名>/`，页面用 `![[完整相对路径]]` 嵌入）。
- **超长源文件（>1.5MB / 单次读不完）**：必须先读 `<wiki_build_dir>/references/large-source.md`，走 `build-lock` → `prep` → `digests` → 分块 `curate`（只筛与本次新源相关的候选，30–50 行分块落盘）→ 建页 → `verify-drafts` → **`place.mjs --append`**（**必须带 `--append` 增量追加，严禁不带参数重写抹掉既有 INDEX**）→ 双向链接与矛盾标注 → 释放 `build-lock`。

---

## 标准操作步骤

1. **确保分层索引就绪**：若 `wiki/INDEX.md` 已存在，先运行幂等迁移脚本（旧单索引库会自动升级为分层索引，已分层则秒回跳过）：
   ```bash
   node "<wiki_build_dir>/scripts/index-audit.mjs" migrate --vault "<vault_path>"
   ```
2. **读取源文件与现有 Wiki**：读取目标源文件；读取根 `wiki/INDEX.md` 及相关分类目录的 `wiki/<dir>/INDEX.md`，再精读 3–5 个最相关的既有 Wiki 页面。
3. **创建 / 并入更新页面**：
   - 在 `wiki/sources/` 生成该源文件的摘要页（frontmatter `sources:` 记录源文件名，供 Molio 自动识别已入库状态）；
   - 创建或并入更新相关的 `entity / concept / comparison / overview` 页面（带完整 frontmatter 与 CJK 规范加粗）；
   - 在关联的既有页面中反向补上指向新页面的 `[[wiki 链接]]`；如有冲突，双向标注 `> [!contradiction]`。
4. **增量更新索引与门禁对账**：
   - 将新增页面条目**追加**进对应 `wiki/<dir>/INDEX.md`（已更新页面同步刷新一句话摘要）；
   - 运行脚本自动重算根 `wiki/INDEX.md` 页数并执行零死链、索引一致性门禁（含图资料外加 `media.mjs check`）：
     ```bash
     node "<wiki_build_dir>/scripts/index-audit.mjs" recount --vault "<vault_path>"
     node "<wiki_build_dir>/scripts/index-audit.mjs" check --vault "<vault_path>"
     node "<wiki_build_dir>/scripts/deadcheck.mjs" --vault "<vault_path>"
     ```
     报错或有死链必须修复至 exit 0。
5. **更新日志与热缓存**：
   - 在 `wiki/log.md` 最上方追加 `## YYYY-MM-DD HH:MM | ingest | 文件名`（记录新建/更新页数与关键发现）；
   - **完全重写** `wiki/hot.md`（~500 字内）。
6. **汇报**：说明新建和更新了哪些页面、关联了哪些既有节点、是否发现矛盾或知识缺口。
