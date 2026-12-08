# Wiki 共享结构与书写规范（wiki-* 五件套共用）

本文件是 `wiki-build`、`wiki-ingest`、`wiki-save`、`wiki-query`、`wiki-lint` 共用的唯一规范源。

---

## 1. 路径基准与跨目录兼容

- 若当前工作目录就是知识库根目录，`<vault_path>` 即 `.`。
- 若从外部工程跨目录操作知识库，下方所有相对路径（`wiki/...`、`raw/...`、`.molio/...`）均相对于 `<vault_path>` 解析；执行脚本时统一传 `--vault "<vault_path>"`（`<wiki_build_dir>` 为与技能同级的 `wiki-build` 目录绝对路径）。

---

## 2. Vault 目录结构

- `raw/` — 未处理的原始资料目录（**只读不可变**，严禁修改或删除源文件）
- `raw/wechat/` — 微信通道收到的网页、文件等暂存资料
- `wiki/` — 所有编译后 Wiki 页面的根目录
- `wiki/INDEX.md` — **根索引**：只列目录级概览（各目录页数 + 覆盖范围）与概述入口页，绝不逐页罗列
- `wiki/<dir>/INDEX.md` — **目录索引**（`sources / entities / concepts / comparisons / questions`）：列全该目录页面及一句话摘要
- `wiki/log.md` — 操作日志（**最新条目在最上面**）
- `wiki/hot.md` — 近期上下文热缓存（**~500 字，每次写操作后全量重写**）
- `wiki/images/<源文件主名>/` — 图版目录（`001.png`、`002.png`…，整页兜底图为 `page-042.png`；不进图谱 `.md` 索引，但出现在文件树）
- `wiki/meta/` — 元数据目录（如 `lint-report-YYYY-MM-DD.md`，不建目录索引、不入根 INDEX）
- `wiki/sources/` — 源文件摘要页（只放摘要页，不放原始文件）
- `wiki/entities/` — 人物、组织、工具等命名实体页
- `wiki/concepts/` — 概念、模式、框架等
- `wiki/comparisons/` — 横向对比分析页
- `wiki/questions/` — 归档的高价值问答页
- `.molio/wiki-build/` — 超长源文件构建过程与断点目录（文件树扫描自动跳过 `.molio`）

### 页面命名与路径规则

- 默认使用单文件页面：**文件名 = 实体/概念的规范名本身**——中文内容直用中文名（如 `wiki/entities/李白.md`），英文内容用 kebab-case（如 `wiki/entities/molio.md`）。
- `[[wiki 链接]]` 的目标名必须与文件名（去掉 `.md`）完全一致（`[[李白]]` 对应 `李白.md`，写成 `libai.md` 会断链）。
- 只有当某实体/主题需要拆成多个稳定子页面时，才建同名目录并用小写 `index.md` 作入口（如 `wiki/entities/molio/index.md`），与目录级大写 `INDEX.md` 严格区分。

---

## 3. YAML Frontmatter 规范

每个 Wiki 内容页面必须包含以下 YAML frontmatter：

```yaml
---
type: source | entity | concept | comparison | overview | question | session
title: "人类可读的标题"
created: YYYY-MM-DD
updated: YYYY-MM-DD
tags:
  - 领域标签
related:
  - "[[相关页面]]"
sources:
  - "[[源文件名]]"
---
```

- `type`：必填，以上枚举之一（stub 页额外加 `stub: true`）。
- `tags`：至少 1 个领域标签。
- `related`：关联页面的 `[[wiki 链接]]` 列表（尽量多填，织密知识网络）。
- `sources`：`source` 页填原始文件名，其余页填参考了哪些 `source` 页或源文件。

---

## 4. 分层 `INDEX.md` 规范与确定性脚本

索引固定两层（防止页面破千后单索引超过单次读取上限导致问答链路失效）：

**根 `wiki/INDEX.md`**：

```markdown
# Wiki 索引

> 一句话全库概述 + 页面总数构成

## 概述
- [[概述页]] — 一句话摘要（1-2 篇全库入口直接内联，不单建 overview 目录索引）

## 目录
- [[sources/INDEX|源文件摘要]]（N 页）— 覆盖主题概览 + 2-3 个代表条目名
- [[entities/INDEX|实体]]（N 页）— 人物/组织/工具；代表条目名
- [[concepts/INDEX|概念]]（N 页）— 覆盖领域；代表条目名
- [[comparisons/INDEX|对比分析]]（N 页）— 有哪些对比
- [[questions/INDEX|归档问答]]（N 页）— 有页面时才列
```

**目录 `wiki/<dir>/INDEX.md`**：

```markdown
# <分类名>索引

- [[页面]] — 一句话摘要
```

条目较多时可用 `##` 子标题分组。

### 索引确定性维护命令（跨平台，替代手工数文件）

```bash
# 旧单索引库幂等升级为分层索引（只迁移索引，不动页面文件）
node "<wiki_build_dir>/scripts/index-audit.mjs" migrate --vault "<vault_path>"

# 自动统计各目录真实页数并原地更新根 wiki/INDEX.md 的（N 页）
node "<wiki_build_dir>/scripts/index-audit.mjs" recount --vault "<vault_path>"

# 两层一致性对账（查漏登文件、幽灵条目、页数偏差；0 偏差返回 exit 0）
node "<wiki_build_dir>/scripts/index-audit.mjs" check --vault "<vault_path>"
```

---

## 5. `wiki/hot.md` 与 `wiki/log.md` 规范

### `wiki/hot.md`（每次 build / ingest / save 完成后**完全重写**，控制在 ~500 字内）

```markdown
# 近期上下文

> 最后更新：YYYY-MM-DD HH:MM

## 最近操作
- [本次操作一句话描述]

## 关键页面
- [[页面名]] — 为什么重要

## 开放问题
- 尚未解决的问题或待跟进的事项
```

### `wiki/log.md`（追加在文件最上方 `# 构建日志` 标题之下）

```markdown
## YYYY-MM-DD HH:MM | build/ingest/save | 目标名
- 关键变更统计与一句话关键发现
```

---

## 6. CJK 加粗书写规范（防 CommonMark 渲染失效）

`**加粗**` 的首尾要紧贴文字，别让括号、引号、书名号、逗号等标点落在加粗边缘且外侧紧贴汉字——例如 `**生态位（萝卜坑）**的分配`（闭合侧失效）、`甲**「重点」**乙`（两侧失效）会被 CommonMark 判定加粗不生效、`**` 按字面显示。

- **改法**：调整语序让加粗首尾都是文字；或在贴标点的那一侧补半角空格隔开外侧汉字（如 `**生态位（萝卜坑）** 的分配`、`甲 **「重点」** 乙`）。
- **门禁自检**：`node "<wiki_build_dir>/scripts/cjk-emphasis-check.mjs" --vault "<vault_path>"`。
