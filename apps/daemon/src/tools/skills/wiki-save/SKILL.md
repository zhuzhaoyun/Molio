---
name: wiki-save
description: "将当前对话中有价值的内容归档为 wiki 页面，使知识持续积累。回顾对话，判断哪些内容值得归档（concept/comparison/question/session/entity），创建带完整 frontmatter 和交叉链接的归档页面，更新分层 INDEX/log/hot（旧单索引库首次归档时自动升级为分层索引）。Triggers on: 归档, 保存为 wiki 页面, save, 归档当前对话, 把这段对话存下来, archive this conversation, save this to wiki."
version: 2.5.0
---

# wiki-save: 归档对话为 Wiki 页面

将当前对话中有长期参考价值的结论、分析或方案提炼归档为结构化 Wiki 页面，织入现有知识网络。

> **路径与共享规范**：设 `<wiki_build_dir>` 为与本技能同级的 `wiki-build` 目录绝对路径，`<vault_path>` 为知识库根目录路径（在库根目录下时为 `.`）。
> 目录结构、YAML Frontmatter、`hot.md` / `log.md` 格式及 CJK 加粗规范统一遵循 **`<wiki_build_dir>/references/conventions.md`**（动笔前先读）。

---

## 核心原则

- **价值筛选**：只归档有长期复用价值的内容（跨源综合分析、方案对比、深度问题解答、关键实体/架构决策）；纯粹的临时寒暄或简单事实查询直接告知用户无需归档并说明原因。
- **源文件不可变**：严禁修改或删除 `raw/`、`notes/` 等原始资料。
- **提炼并织入网络**：归档页是结构化提炼而非聊天记录原样粘贴，必须与既有 Wiki 页面建立双向 `[[wiki 链接]]`。

---

## 操作步骤

1. **判断归档类型**：回顾当前对话，确定目标页面类型与存放目录：
   - `concept` → `wiki/concepts/`（概念、模式、方法论、架构机制）
   - `comparison` → `wiki/comparisons/`（多方案/工具/路线对比）
   - `question` → `wiki/questions/`（有深度的复杂问题解答）
   - `entity` → `wiki/entities/`（特定工具、组织、人物）
   - `session` → `wiki/questions/` 或对应主题目录（阶段性研究/排查结论）
2. **确保分层索引就绪并查重**：
   - 若 `wiki/INDEX.md` 已存在，先运行幂等迁移脚本确保分层索引就绪：
     ```bash
     node "<wiki_build_dir>/scripts/index-audit.mjs" migrate --vault "<vault_path>"
     ```
   - 读取根 `wiki/INDEX.md` 与目标目录 `wiki/<dir>/INDEX.md`（若 `wiki/` 尚未创建，直接初始化 `wiki/INDEX.md` 与对应子目录索引）；已有同主题页面时优先并入更新，避免重复建页。
3. **写入归档页面并反向链接**：
   - 按 `conventions.md` 写入带完整 frontmatter、规范 CJK 加粗与 `[[wiki 链接]]` 的页面；
   - 在强关联的 1–3 个既有 Wiki 页面中补充指向本页的反向链接。
4. **更新索引与门禁校验**：
   - 将新页面条目追加进 `wiki/<dir>/INDEX.md`；
   - 运行脚本自动同步根 `wiki/INDEX.md` 页数并校验零死链与索引一致性：
     ```bash
     node "<wiki_build_dir>/scripts/index-audit.mjs" recount --vault "<vault_path>"
     node "<wiki_build_dir>/scripts/index-audit.mjs" check --vault "<vault_path>"
     node "<wiki_build_dir>/scripts/deadcheck.mjs" --vault "<vault_path>"
     ```
5. **更新日志与热缓存**：
   - 在 `wiki/log.md` 最上方追加 `## YYYY-MM-DD HH:MM | save | 页面标题`（记录类型、来源：对话归档、关联页数）；
   - **完全重写** `wiki/hot.md`（~500 字内）。
6. **汇报**：告知用户保存的库与页面路径、页面类型，以及关联了哪些已有页面。
