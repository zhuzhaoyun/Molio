# @molio/cli

Molio 知识库能力 CLI + MCP server。把 [Molio](https://github.com/zhuzhaoyun/Molio) 本地知识库（vaults / 文件树 / 读取 / 搜索 / AI 问答）暴露给外部桌面 agent（腾讯 WorkBuddy、千问等）与 shell 脚本调用。

**本包默认优先连接本机 Molio daemon（`http://127.0.0.1:3100`）；当 Molio 桌面端未启动时，会自动离线降级直读本机 `~/.molio` 注册表与本地知识库目录**——日常在 Codex / Claude Code 中检索或构建本地 Wiki **无需打开 Molio 客户端**（仅 `kb ask` 或连接远程 NAS 容器时需 daemon 在线）。

CLI 支持只读查询、AI 问答与受控写入/入库（多库防误写保护）；`molio mcp` 保持只读 7 tools 以兼容连接器最小权限审核。

## 一句话安装（推荐）

在 Codex / Claude Code 中直接接入 Molio 知识库（自动安装薄路由技能 `molio-kb`，跨库定位后直接复用每个知识库内置的 `wiki-query / wiki-ingest / wiki-save / wiki-build / wiki-lint` 原生分层检索与 Wiki 编译管线，技能随 Molio 自动同步升级）：

```bash
# 终端一行安装（自动把 molio-kb 技能装进 ~/.codex/skills/）
npx -y @molio/cli setup codex

# 同时安装给 Codex + Claude Code + 通用 Agents（~/.agents/skills/）
npx -y @molio/cli setup all

# 或安装到当前代码仓库（团队共享）
npx -y @molio/cli setup --project
```

也可以直接把这句话发给 Codex 让它自己装：

> 帮我运行 `npx -y @molio/cli setup codex` 接入 Molio 知识库。

如需全局安装 `molio` 命令（比每次 `npx` 更快）：

```bash
npm install -g @molio/cli
```

## CLI 命令

```
molio setup [codex|claude|agents|all] [--project] [--json]  # 一键安装 molio-kb 技能
molio status                                # daemon 健康 + 当前知识库
molio kb vaults [--json]                    # 知识库列表与画像（含描述、一级目录）
molio kb tree [--vault <id|name>] [--json]  # 文件树
molio kb read <relPath> [--vault X] [--force] [--json]   # 读文件（--force 跳过大小限制提示）
molio kb search <query> [--vault X | --all] [--limit N] [--json] # 全文搜索（--all 跨全库检索）
molio kb write <relPath> [--vault X] [--content <text> | --file <path>] [--overwrite] [--json]  # 写入/新建笔记（默认防误覆盖）
molio kb append <relPath> [--vault X] [--content <text> | --file <path>] [--separator <s>] [--no-create] [--json]  # 追加内容
molio kb import <localPath...> [--vault X] [--dir <targetDir>] [--conflict skip|replace|rename] [--json]  # 导入本地文件
molio kb ask <question> [--vault X] [--agent <id>] [--timeout 120] [--async] [--json]  # AI 问答（流式）
molio kb result <runId> [--wait] [--timeout 120] [--json]  # 查询/等待异步问答结果
molio mcp                                   # 启动 stdio MCP server（7 个只读 tools）
```

- `--vault` 支持 id 精确匹配或名称忽略大小写匹配。
- 多库路由优先级：
  - **读取类**：`--vault` > 环境变量 `MOLIO_VAULT` > 项目 `.molio.json`（`vault`/`defaultVault`）> 当前工作目录所在库 > Molio 当前激活库。
  - **写入类**（`write`/`append`/`import`）：`--vault` > `MOLIO_VAULT` > `.molio.json` > 当前工作目录所在库 > 全机唯一库；**多库且未指定时拒绝隐式写入当前激活库**，并列出全部候选库画像防误写。
- 数据输出到 stdout（`--json` 时为单个 JSON 值），日志与错误输出到 stderr。
- 环境变量：`MOLIO_DAEMON_URL`（完整覆盖 daemon 基址）、`MOLIO_PORT`（默认 3100）、`MOLIO_VAULT`（默认目标知识库）。

### 退出码

| 码 | 含义 |
|---|---|
| 0 | 成功 |
| 1 | daemon 不可达 / 中途断连且 run 状态未知 |
| 2 | 知识库未找到、名称歧义、无当前知识库且未传 `--vault` |
| 3 | 文件不存在 |
| 4 | 文件过大 |
| 5 | 参数缺失/非法、无可用 agent runtime |
| 6 | run 终态 failed/canceled，或 run 丢失 |
| 7 | `--timeout` 到期 run 仍未终止 |
| 8 | 目标文件已存在且未传 `--overwrite` |

## MCP server

```bash
molio mcp
```

stdio 传输，注册 7 个只读 tools：`molio_status`、`kb_vaults`、`kb_tree`、`kb_read`、`kb_search`、`kb_ask_start`、`kb_ask_poll`。已发布到官方 MCP Registry（`io.github.zhuzhaoyun/molio`）。

**Claude Code** 一条命令注册：

```bash
claude mcp add molio -- npx -y @molio/cli mcp
```

**Pi**：本包同时是 Pi package，`pi install npm:@molio/cli` 会自动注册 MCP server 并附带 `molio-kb` 技能。

- `kb_ask_start` 立即返回 `{runId, ...}`；`kb_ask_poll{runId}` 单次查询返回 `{status, answer?}`，由调用方按 ≥5s 间隔轮询（适配 MCP 30s 超时约束）。
- 所有错误以 `isError: true` + 可读中文消息返回，不抛 JSON-RPC 异常。

任意 MCP 客户端配置示例：

```json
{
  "mcpServers": {
    "molio-kb": {
      "command": "npx",
      "args": ["-y", "@molio/cli", "mcp"]
    }
  }
}
```

## 前置条件

- Node.js >= 20（离线直读 `~/.molio/app.sqlite` 支持 Node.js >= 22.5，或由 Molio 生成 `~/.molio/vaults.json` 快照后兼容 Node.js 20+）
- 至少在 Molio 中创建过一次知识库（日常使用无需保持 Molio 运行；`kb ask` 需 Molio daemon 在线）

## License

见仓库根目录 [LICENSE](https://github.com/zhuzhaoyun/Molio/blob/main/LICENSE)（修改版 Apache 2.0，含附加条件）。
