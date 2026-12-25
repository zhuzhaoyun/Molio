---
name: wiki-lint
description: "检查 Wiki 的断链、孤立页、索引、元数据和内容矛盾，给出修复建议。Triggers on: Wiki 健康检查, 检查断链, wiki audit, lint wiki."
version: 2.8.1
---

# wiki-lint: Wiki 健康检查

审查 Wiki 的知识网络结构健康度、索引一致性与内容质量。

> **路径约定**：设 `<wiki_build_dir>` 为与本技能同级的 `wiki-build` 目录绝对路径，`<vault_path>` 为知识库根目录路径（在库根目录下时为 `.`）。
> 目录与格式规范遵循 `<wiki_build_dir>/references/conventions.md`。

---

## 核心原则

- **源文件不可变**：Lint 全程只读源文件，绝不修改或删除原始资料。
- **确定性脚本先行（跨平台）**：禁止逐个读取全部 Wiki 页面，也不要使用依赖 Linux Bash 的 `find`/`grep` 管道——一律先运行下方跨平台 Node 审计脚本批量定位问题，再只对可疑页面做针对性精读。

---

## 标准检查步骤

1. **读取索引与日志全景**：读取 `<vault_path>/wiki/INDEX.md`、`wiki/log.md` 及各分类目录 `wiki/<dir>/INDEX.md`。
2. **运行跨平台确定性结构审计脚本**（Windows PowerShell / macOS / Linux 通用）：
   ```bash
   # 1) 死链与包裹残渣检查（自动跳过代码块/行内代码字面量，与图谱同口径）
   node "<wiki_build_dir>/scripts/deadcheck.mjs" --vault "<vault_path>"

   # 2) 分层 INDEX.md 两层一致性对账（漏登文件、幽灵条目、页数漂移、旧单索引检测）
   node "<wiki_build_dir>/scripts/index-audit.mjs" check --vault "<vault_path>"

   # 3) 真实孤立页审计（排除 INDEX/log/hot 枚举链接，识别入度=0 的孤儿页/误建 stub）
   node "<wiki_build_dir>/scripts/orphan-audit.mjs" --vault "<vault_path>"

   # 4) CJK 加粗 flanking 渲染失效检查
   node "<wiki_build_dir>/scripts/cjk-emphasis-check.mjs" --vault "<vault_path>"

   # 5) 漏链候选辅助巡检（独立输出文件名，避免覆盖 wiki-build 复核清单；只报告不改正文）
   node "<wiki_build_dir>/scripts/linkpass.mjs" --vault "<vault_path>" --dry-run --candidates "<vault_path>/.molio/wiki-build/lint-linkpass-candidates.json"

   # 6) 若存在 wiki/images/，附加图版悬空与歧义检查
   node "<wiki_build_dir>/scripts/media.mjs" check --vault "<vault_path>"
   ```
3. **按需抽样深度检查**：结合脚本报告与目录索引摘要，抽读可疑或核心页面检查内容矛盾、过时信息、frontmatter 完整性与主题盲区。

---

## 检查清单

### A. 知识网络与结构（主要由确定性脚本判定）

| # | 检查项 | 严重度 | 判定依据 |
|---|---|---|---|
| 1 | 孤立页面 | info | `orphan-audit.mjs` 检出入度=0 的页面（排除 INDEX/log/hot） |
| 2 | 无出链页面 | info | 正文未引用任何其他页面的 `[[wiki 链接]]` |
| 3 | 断链 | warning | `deadcheck.mjs` 检出指向不存在页面的 `[[wiki 链接]]` |
| 4 | 缺失交叉引用 | info | 主题强相关但未互相链接的页面对（`linkpass.mjs --dry-run --candidates` 辅助巡检老页面条目，建议补链写进报告） |
| 5 | INDEX.md 偏差 | warning | `index-audit.mjs check` 检出漏登文件、幽灵链接或根索引页数漂移 |
| 13 | 旧单索引布局 | warning | `index-audit.mjs check` 报 `legacySingleIndex`（建议跑 `index-audit.mjs migrate` 升级） |
| 14 | 图版问题 | warning | `media.mjs check` 检出裂图或裸文件名歧义（孤儿图仅提示不算错） |

### B. 内容质量与知识缺口

| # | 检查项 | 严重度 | 说明 |
|---|---|---|---|
| 6 | 内容矛盾 | error | 不同页面对同一事实/结论说法冲突且未标注 `[!contradiction]` |
| 7 | 过时内容 | warning | 页面结论已被更新的源文件推翻或取代 |
| 8 | Frontmatter 不完整 | warning | 缺少必需字段（`type / title / tags / related / sources`） |
| 9 | 空段落 / 占位内容 | info | 存在空章节或仅有标题无实质内容 |
| 10 | 论点缺失 | info | `overview` 页面仅罗列摘要，缺乏跨源综合论点 |
| 11 | 主题盲区 | info | 源文件已涵盖但 Wiki 尚未建页的核心概念/实体 |
| 12 | 深度不足 | info | 关键页面过于单薄，可结合既有或待补源文件深化 |
| 15 | 加粗失效（CJK flanking） | info | `cjk-emphasis-check.mjs` 检出标点紧贴汉字导致 `**` 字面暴露 |

---

## 输出规范

将完整报告写入 `<vault_path>/wiki/meta/lint-report-YYYY-MM-DD.md`，每个问题格式如下：

```markdown
### [严重度] 问题标题
- **类型**：#<编号> <检查项名称>
- **位置**：wiki/path/to/page.md
- **描述**：具体问题表现
- **建议**：可执行修复步骤（如运行 `index-audit.mjs recount` 或补充某页面链接）
```

同时在对话中汇总：`问题总数（error / warning / info）` + **建议补充的源文件方向**。若 Wiki 健康无异常，如实说明，绝不凭空编造问题。
