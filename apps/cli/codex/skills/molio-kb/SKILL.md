---
name: molio-kb
description: Route knowledge-base queries, ingestion, archiving, and Wiki construction to the user's local Molio vaults and their built-in `wiki-*` skills (`wiki-query`, `wiki-ingest`, `wiki-save`, `wiki-build`, `wiki-lint`). Use whenever the user mentions Molio, their knowledge base/Wiki, or asks to look up, summarize, ingest files/URLs, archive a conversation, or build/maintain a Wiki.
---

# Molio 知识库路由技能（Thin Router）

Molio 的每个本地知识库目录下都由 Molio 维护了一整套原生技能与确定性脚本（`wiki-query`、`wiki-ingest`、`wiki-save`、`wiki-build`、`wiki-lint`、`docling` 等）。
**无需启动 Molio 桌面客户端**——`molio kb vaults` 在 Molio 未运行时会自动离线直读本机 `~/.molio` 注册表，后续读写与脚本直接在本地知识库目录执行；下次打开 Molio 时会自动识别并索引所有变更。
**本技能不在外部重复定义任何 Wiki 规则，只负责「跨库选库定位」+「引导你读取并执行目标库内的原生 `SKILL.md`」。**

> 若本机未全局安装 `molio`，将下方 `molio` 替换为 `npx -y @molio/cli`。

---

## 第一步：获取知识库列表与选库

运行一次命令拿到本机所有库的画像（含本地路径 `path`、`hasWiki`、以及库内技能目录 `skillsDir`）：

```bash
molio kb vaults --json
```

### 1. 查询 / 检索怎么选库（宽进）
- 用户点名了库 → 直接选该库。
- 用户未点名库 → 直接读取候选库的 **`<vault.path>/wiki/INDEX.md`**（根索引仅几十行，写明了各分类目录页数与覆盖范围，是最准确的“库名片”）；若某库尚未建 Wiki（`hasWiki: false`），看 `description`/`topDirs` 或用 `molio kb search "<关键词>" --all --json` 定位。

### 2. 入库 / 归档 / 构建怎么选库（严出，绝不盲写）
- 按优先级确定唯一 `<vaultPath>`：**用户点名** → **环境变量 `MOLIO_VAULT` / 项目 `.molio.json` / 当前 `cwd` 就在某库内** → **全机仅 1 个库** → **读取各库 `<vault.path>/wiki/INDEX.md` 与 `description` 做领域匹配**。
- **存在歧义时（例如有两个相近领域的库）必须先用一句话问用户选哪个库**，严禁拿 `activeVaultId` 静默盲写。

---

## 第二步：读取并执行目标库内的原生 `SKILL.md`（核心红线）

确定目标库（设其路径为 `<vaultPath>`，库内技能目录为 `<skillsDir>`，即 `<vaultPath>/.agents/skills` 或 `<vaultPath>/.claude/skills`）后，**严禁自行凭猜测全库 grep 或随意新建散装 Markdown**，必须先读取该库内对应的原生 `SKILL.md` 并严格按其流程执行：

| 任务意图 | 必读的目标库原生 Skill | 核心机制（详见该 SKILL.md） |
|---|---|---|
| **查资料 / 问答 / 写作分析找依据** | `<skillsDir>/wiki-query/SKILL.md` | 分层检索：`wiki/hot.md` → 根 `wiki/INDEX.md` → `wiki/<dir>/INDEX.md` → 精读相关 Wiki 页 → 按需回溯 `raw/` 源文件，`[[页面名]]` 双链引用 |
| **导入外部文件 / 网页 / 资料入库** | `<skillsDir>/wiki-ingest/SKILL.md` | 外部文件先拷入 `<vaultPath>/raw/`（源文件只读不可变；PDF/Office 先读 `<skillsDir>/docling/SKILL.md`，公众号链接先读 `<skillsDir>/wechat-article-extractor/SKILL.md`），再生成/融合 Wiki 页面、双向双链、矛盾标注，更新分层 `INDEX.md` / `log.md` / `hot.md` |
| **把当前对话成果沉淀进知识库** | `<skillsDir>/wiki-save/SKILL.md` | 提炼有长期价值的 `concept / comparison / question / session / entity` 页织入 `wiki/`，更新分层 `INDEX.md` / `log.md` / `hot.md` |
| **从零或全量构建 Wiki** | `<skillsDir>/wiki-build/SKILL.md` | 执行完整分片与确定性脚本管线（`prep → digest → curate → place → linkpass → deadcheck`） |
| **健康检查（断链 / 孤立页 / 矛盾）** | `<skillsDir>/wiki-lint/SKILL.md` | 扫描并修复断链、孤岛页面与索引漂移 |

---

## 第三步：跨目录执行的路径基准约定（必看）

目标库内的 `wiki-*` `SKILL.md` 默认假设「当前工作目录就是 `<vaultPath>`」。当你从其他代码仓库跨目录操作 `<vaultPath>` 时，遵守两条转换规则即可 100% 兼容：

1. **相对路径基准**：技能文档中提到的 `wiki/...`、`raw/...`、`notes/...` 一律对应 **`<vaultPath>/wiki/...`**、**`<vaultPath>/raw/...`**。
2. **管线脚本执行**：调用 `<skillsDir>/wiki-build/scripts/*.mjs`（如 `place.mjs`、`linkpass.mjs`、`deadcheck.mjs`、`build-lock.mjs`、`media.mjs`）时：
   - `<wiki_build_dir>` 即 `<skillsDir>/wiki-build` 的绝对路径；
   - 执行命令前先 `cd "<vaultPath>"`（或显式传 `--vault "<vaultPath>"`）。

---

## 远程 / 容器库兜底（当 `skillsDir` 为 `null` 时）

仅当 `MOLIO_DAEMON_URL` 指向远程 NAS/Docker 容器、本机无法直接读写 `<vaultPath>` 文件系统时，回退使用 CLI 的远程 HTTP 子命令：
- 检索与问答：`molio kb search "<词>" --all --json`、`molio kb read "<relPath>" --vault <库>`、`molio kb ask "<问题>" --vault <库>`
- 远程写入与导入：`molio kb write`、`molio kb append`、`molio kb import`
