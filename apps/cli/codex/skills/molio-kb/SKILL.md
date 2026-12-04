---
name: molio-kb
description: Query and write notes into the user's local Molio knowledge bases via `@molio/cli` (`molio kb ...`). Use when the user asks to search, read, ask questions against, or save/ingest findings, summaries, and files into Molio across one or multiple local vaults.
---

# Molio 知识库读写技能（Codex / CLI）

通过 `@molio/cli`（`molio` 或 `npx -y @molio/cli`）操作用户本机 Molio 知识库。所有读写均经 Molio daemon HTTP API 执行，写入后**即时更新全文索引与目录树**。

> 如果本机未全局安装 `molio`，将下方命令中的 `molio` 替换为 `npx -y @molio/cli`。

---

## 一、核心命令速查

| 场景 | 命令 | 说明 |
|---|---|---|
| 健康检查 | `molio status --json` | 确认 daemon 在线 |
| 库画像 | `molio kb vaults --json` | 获取所有库的 `id`、`name`、`description`、`topDirs` |
| 跨库搜索 | `molio kb search "<关键词>" --all --json` | **按需查资料首选**：一次搜遍所有库，命中带 `vaultId/vaultName` |
| 单库搜索 | `molio kb search "<关键词>" --vault <库> --json` | 已知目标库时缩小范围 |
| 目录树 | `molio kb tree --vault <库> --json` | 浏览某库目录结构 |
| 读原文 | `molio kb read "<相对路径>" --vault <库>` | 读取具体笔记内容 |
| 新建/写入 | `molio kb write "<相对路径>" --vault <库> --content "<文本>"` | 默认防误覆盖（已存在返回退出码 8；确需覆盖才加 `--overwrite`）；支持 `--file` 或 stdin 管道 |
| 追加记录 | `molio kb append "<相对路径>" --vault <库> --content "<文本>"` | **碎片沉淀/已有笔记补充首选**：不破坏原文，文件不存在时自动创建 |
| 导入附件 | `molio kb import <本地路径...> --vault <库> --dir Inbox` | 导入 PDF/图片/Markdown 等本地文件（默认冲突策略 `rename`） |
| AI 问答 | `molio kb ask "<问题>" --vault <库>` | 跨多篇资料深度综述（耗时较长，可 `--async` + `kb result <id> --wait`） |

---

## 二、多库路由决策树（必须遵守）

### A. 按需查询（宽进，尽量一次找全）

1. 用户点名了库 → 用 `--vault <库名或id>`。
2. 用户未点名库 → **直接用 `molio kb search "<关键词>" --all --json` 跨库检索**，看结果分布在哪个库，再按命中的 `vaultId` 调 `molio kb read`。
3. 需要浏览目录或深度问答但不知道哪个库 → 先 `molio kb vaults --json` 看 `name + description + topDirs` 匹配，拿不准再问用户。

### B. 写入 / 入库（严出，绝不盲写）

**写入操作禁止依赖 Molio UI 当前打开的 `active-vault`**（CLI 在多库未指定时会主动拒绝并返回候选库列表）。按以下顺序确定目标库：

1. **用户原话指定了库** → 直接传 `--vault`。
2. **项目/环境已绑定**（环境变量 `MOLIO_VAULT`、项目 `.molio.json` 或当前目录在某库内）→ 直接写，CLI 会自动命中绑定库。
3. **调 `molio kb vaults --json` 查看全部库画像**（`name` + `description` + `topDirs`）：
   - 仅有 1 个库 → 直接写入；
   - 多个库 → 结合库画像，并可用 `molio kb search "<主题词>" --all --json` 反查同类历史笔记落在哪个库：
     - **唯一高置信匹配**（例如库之间领域截然不同：技术 / 生活 / 菜谱）→ 写入该库；
     - **存在歧义**（例如同时有「个人技术」和「公司项目」两个相近库）→ **停下来用一句话问用户选哪个库**，不要瞎猜。

---

## 三、入库质量规范（类 Obsidian 最佳实践）

1. **先搜后写（防重复）**：新建笔记前先在目标库 `molio kb search "<主题>" --vault <库>`；如果已有同主题笔记，优先用 `molio kb append` 追加，而不是另建一篇重复文件。
2. **目录约定**：
   - 目标库已有明显匹配的目录（看 `topDirs`）→ 放入对应目录；
   - 不确定放哪或临时沉淀 → 统一落入 `Inbox/<文件名>.md`，方便用户后续在 Molio 中整理。
3. **YAML Frontmatter**：新建 Markdown 笔记默认在顶部补全简洁属性：
   ```markdown
   ---
   title: 笔记标题
   tags: [标签1, 标签2]
   source: codex
   created: YYYY-MM-DD
   ---
   ```
4. **双链关联**：如果在检索时发现了强相关的既有笔记，在文末「相关笔记」用 `[[笔记名]]` 链接起来。
5. **写入回执**：每次写入/追加/导入完成后，明确告知用户 **目标库名称 + 相对路径**（例如：`已写入「技术库」→ Inbox/k8s-oom-排查.md`），方便用户核对或要求迁移。

---

## 四、常见退出码处理

| 退出码 | 含义 | 处理方式 |
|---|---|---|
| `1` | Molio daemon 未运行 | 提示用户先启动 Molio 桌面版或 daemon |
| `2` | 知识库未找到 / 歧义 / 多库写入未指定 `--vault` | 读取 stderr 候选库列表（或调 `kb vaults --json`），确定后带 `--vault <id>` 重试 |
| `3` | 文件不存在 | 用 `kb tree` / `kb search` 核对路径 |
| `8` | `kb write` 目标文件已存在且未传 `--overwrite` | 先 `kb read` 查看原文，优先改用 `kb append`；确需整篇重写再加 `--overwrite` |
