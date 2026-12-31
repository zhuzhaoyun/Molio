# Molio — 让你的积累，在 AI 时代持续产生价值

本地优先应用：把 AI runtime（Claude Code / Codex 等）接到你的本地知识库上，AI 读你的积累做研究、写作、问答，产出回写入库、沉淀为资产；排版与多平台发布只是产出出口之一。
1. 管理本地知识库（类 Obsidian + LLM Wiki），支持 weknora 知识库
2. 调用 Claude Code / Codex 等 AI runtime 基于知识库做研究、写作、咨询等
3. 产出可经 doocs/md 排版、doocs/cose 多平台发布（出口之一）

## Project Structure (pnpm Monorepo)

> 各子包详细说明见各自 `AGENTS.md`（与同目录 `CLAUDE.md` 同源）。

```
packages/
  contracts/    @molio/contracts  — shared types (AgentEvent, RunInfo, API types, SSE, auth)
  dsh-plugin-molio/  dsh-plugin-molio — DeepSeek Harness (dsh) 插件：知识库、图谱、资源市场和对话引用，独立发布 npm
apps/
  daemon/       @molio/daemon    — Hono HTTP server, RunManager, SSE transport (→ apps/daemon/AGENTS.md)
  web/          @molio/web       — Vite + React web UI, consuming daemon SSE (→ apps/web/AGENTS.md)
  desktop/      @molio/desktop   — Electron shell (→ apps/desktop/AGENTS.md)
  cloud/        @molio/cloud     — 云端认证服务（用户模块；邮箱验证码登录，独立部署，不进应用镜像）(→ apps/cloud/AGENTS.md)
  cli/          @molio/cli       — 知识库能力 CLI（支持读写与离线本地回退）+ MCP server（只读 + 问答），供 WorkBuddy/千问等外部桌面 agent 调用 (→ apps/cli/AGENTS.md)
```

## Build & Dev Commands

```bash
pnpm dev          # daemon (tsx watch :3100) + web (vite :5173)
pnpm dev:daemon   # daemon only
pnpm dev:web      # web only
pnpm dev:desktop  # daemon + web + electron (需确保 5173/3100 端口未被占用)
pnpm dev:cloud    # cloud auth service only (tsx :3200, 无 DATABASE_URL 自动内存模式)
pnpm build        # build all packages
pnpm test         # run cloud + daemon + desktop + web tests (node:test)
pnpm test:e2e     # run web E2E tests (Playwright, 服务自动拉起+端口自动平移)
pnpm typecheck    # typecheck all packages
```

### Desktop 构建与运行

```bash
pnpm desktop:run    # 一键构建 + 生成未打包版本 (win-unpacked)，可直接运行 exe
pnpm package:dir    # 仅生成未打包目录 (不生成安装包)
pnpm package        # 完整打包
```

生成的 `win-unpacked/` 目录包含可直接运行的 exe，无需安装。

### Docker / NAS 一键部署

自建 Web 服务（单容器：daemon + web + Claude Code CLI，amd64/arm64）相关文件：

- `install.sh` — 一键安装脚本（`curl ... | bash`），自包含 docker-compose.yml 与 .env 模板，运行时仅拉镜像
- `docker-compose.yml` — ACR 镜像 + volume + env_file 配置
- `Dockerfile` — 多阶段构建（npmmirror + 非 root 用户）
- `.env.example` — AI 认证 / 知识库路径 / 端口配置模板

**首次启动自动建默认知识库**（`apps/daemon/src/core/default-vault.ts` 的 `maybeCreateDefaultVault`）：vault 表为空且检测到 `/vaults` 挂载（或 `MOLIO_DEFAULT_VAULT_PATH`）时自动建「我的知识库」并选中；已有任意 vault 时 no-op。

> ⚠️ **维护提醒**：`install.sh` 内嵌了 `docker-compose.yml` 和 `.env.example` 的 heredoc 副本。修改这两个文件后，**必须同步更新 `install.sh` 中对应内容**，否则一键安装会释放出旧版配置。
>
> ⚠️ **环境依赖安装原则**：用户是非技术人群，`install.sh` 中的 Docker / Compose 等依赖自动安装必须保持**多级回退**（官方安装脚本 → 发行版软件包 → 静态二进制），绝不能假设目标机配置了某个第三方软件源（如发行版 `docker.io` 包环境没有 Docker 官方 apt 源，`docker-compose-plugin` 包不存在，Debian/Ubuntu 自带包叫 `docker-compose-v2`）。见 `.learnings/ERRORS.md` ERR-20260730-001。
>
> ⚠️ **信创/政企内网原则**：麒麟、统信 UOS 等信创机器多为**内网或白名单网络**——GitHub、ghfast 等境外/第三方地址普遍不通，但**阿里云域名（`*.aliyun.com` / `*.aliyuncs.com`）通常放行**。`install.sh` 补装依赖的下载源优先级必须是：**阿里云 docker-ce 镜像源（`mirrors.aliyun.com/docker-ce`，官方 deb 包 + `dpkg -x` 解包，版本自动维护）→ 自家 OSS 托管二进制 → ghfast/GitHub 兜底**。永远不要把境外源作为唯一路径。
>
> **OSS 依赖文件**（`oss://molio-releases/deps/`，手动上传/更新，CI 不管）：
>
> | 文件 | 内容 | 更新方式 |
> |---|---|---|
> | `deps/docker-compose-linux-x86_64` | Docker Compose v2 静态二进制 (amd64) | 从 https://github.com/docker/compose/releases 下载对应架构文件，OSS 控制台覆盖上传 |
> | `deps/docker-compose-linux-aarch64` | 同上 (arm64) | 同上 |
> | `deps/docker-compose-linux-armv7` | 同上 (armv7) | 同上 |
>
> 同理，`script/install.sh` 也是手动上传的——**改了 `install.sh` 必须同步上传 OSS**，否则客户一键命令装的还是旧版。

> **OSS 向量模型兜底腿**（`oss://molio-releases/models/`，手动上传，CI 不管；切片③ 镜像链 ModelScope → hf-mirror → OSS 的第三腿）：
>
> | 目录（revision 钉死） | 内容 | 字节数校验 |
> |---|---|---|
> | `models/Xenova/bge-small-zh-v1.5/75c43b069aac4d136ba6bc1122f995fedcfd2781/` | `config.json`(716B) / `tokenizer_config.json`(367B) / `tokenizer.json`(439,125B) / `onnx/model_quantized.onnx`(24,010,842B) | 上传后 `curl -sI` 逐一核对 Content-Length；读权限与 `deps/` 一致（匿名 GET 可读） |
>
> 本地文件源：`~/.molio/models/Xenova/bge-small-zh-v1.5/`（下载器字节级校验过的同一份）。`onnx/` 是嵌套 key，不是目录结构缺失。

## Chrome 扩展同步打开协议

Molio Chrome 扩展保存剪藏时通过 `molio://` 唤起桌面端。协议约定：

- `molio://open/vault/<vaultId>/file/<filePath>`：已知 vault 时直接打开指定文件
- `molio://open/file/<filePath>`：只知道文件相对路径时，由 Web 端使用当前/默认 vault 解析
- `molio://launch`：只用于打开应用，不应作为剪藏保存后的文件定位主路径

桌面端只负责解析协议并导航到 `/knowledge?...`；Web 端负责等待目标 vault 的文件树加载完成，再选中文件。扩展可能先发出文件打开意图再完成写入，因此 Web 端文件读取允许一次短重试。改这条链路时要同时检查 `molio-connect/background.js`、`apps/desktop/src/main.js`、`apps/web/src/components/kb/KnowledgeBasePage.tsx` 和 `apps/web/src/hooks/useKnowledge.ts`。

主进程按「渲染进程就绪标志」在两条投递路径间二选一：**就绪 → 页内 IPC**（React Router 跳转，不重载、不丢状态）；**未就绪 → 整页 `loadURL` 兜底**（冷启动 / daemon 错误页 / 渲染进程已死）。因此**该标志的清除条件是这条链路的命门**：只允许被「主框架 + 非同文档」的真实文档替换（`did-start-navigation` 的 `isMainFrame && !isSameDocument`）、窗口关闭、渲染进程崩溃清除。

**不要用 `did-start-loading` 清标志**。2026-09-28 实测（Electron 40，真实 app 端到端）：该事件只被**导航**触发——主框架同文档（pushState / replaceState / hash）与**子框架（iframe / 任何 subframe 导航）**都会触发，而图片、`fetch`、XHR 不会。恢复侧只有一条路：Web 端 `App.tsx` 的上报 effect 依赖 `navigate`，**每次路由变化**才重发一次就绪。于是这两类误清后果完全不同：

- 同文档路由跳转：误清后约 25ms 就被下一次路由变化恢复（实测 `CLEARED → RESTORED` 成对出现），窗口极窄；
- **子框架导航：不产生 location 变化，没有任何东西会恢复它** —— 标志从此永久为 false，直到用户下一次路由跳转。此后**每一次**剪藏都退化成整页重载：React 树被销毁、正在流式输出的回复从界面消失、run 变孤儿继续跑（用户 2026-09 的真实报障即此，日志里 10 次 `molio://open` 有 8 次 `renderer not ready`）。

规则与回归测试见 `apps/desktop/src/renderer-readiness.js` 与 `apps/desktop/test/clip-open-navigation.test.js`（含「子框架加载不得清标志」的用例）。

## Runtime Context Loading

Agent CLI（Claude Code、Codex 等）通过 `cwd` 参数加载项目上下文。spawn 进程时设置 `cwd` 为项目的 `localPath`，所用运行时会自动读取该目录下的对应引导与配置文件（如 Claude Code 读取 `CLAUDE.md` 与 `.claude/`，Codex 等跨工具运行时读取 `AGENTS.md`）以及所有 markdown 文件。

**实现方式**（`apps/daemon/src/core/RunManager.ts`）：
```typescript
const child = spawn(binary, args, {
  cwd: opts.cwd || agentConfig.env?.['MOLIO_CWD'] || process.cwd(),
});
```

**Web UI 传参**：创建 run 时，从当前 project 取出 `localPath` 作为 `cwd` 传给 daemon API（`POST /api/runs`）。

**不要做的事**：不要动态生成上下文文件到隔离目录。用户的项目目录已经有完整的 `CLAUDE.md` / `AGENTS.md` 和文档结构，直接 `cd` 到那里就行。

## 错误驱动测试 (Error-Driven Testing)

**强制规则**：每次遇到报错，修复 bug 的同时必须在对应包的 `test/` 目录下添加测试用例：

| 错误来源 | 测试位置 | 测试框架 |
|---------|---------|---------|
| daemon bug | `apps/daemon/test/<module>/xxx.test.ts` | node:test |
| desktop bug | `apps/desktop/test/<module>/xxx.test.js` | node:test |
| web bug | `apps/web/e2e/xxx.spec.ts` | Playwright |
| cloud bug | `apps/cloud/test/xxx.test.ts` | node:test |

典型流程：`遇到报错 → 写测试复现 → 确认测试失败 → 修复 → 确认测试通过 → 提交`

### 集成测试要求

对于包含**状态机、后台循环、异步生命周期**的服务类代码（如 WeixinService、RunManager），仅验证初始化和基本方法的单元测试不够。必须编写集成测试覆盖核心状态转换路径：

- **mock 外部依赖的行为**（网络请求、文件系统、定时器），而非只 mock 返回值
- **驱动状态流转**：模拟触发条件（网络失败、超时、外部信号），验证状态按预期转换
- **验证负面行为**：确认异常状态下不会盲目重试、不会泄漏定时器、不会重复执行
- **使用 monkey-patch 或依赖注入**控制 mock 行为的动态切换（如先失败再恢复）

反例：只测 `getStatus()` 返回正确字段、`stop()` 不抛异常 → 这些是烟雾测试，不是集成测试。
正例：模拟 `getUpdates` 抛错 → 验证转入 unhealthy → 模拟探针成功 → 验证自动恢复 polling。

### E2E 测试 (Web)

**核心原则**：WebUI first，Electron 只是壳。E2E 直接测 web 层。

- 使用 Playwright 测试（默认 `http://localhost:5173`；端口被其他无关服务占用时自动平移，见 apps/web/e2e/helpers/ports.ts）
- 前置条件：无（webServer 自动拉起 daemon/web/cloud/mock-oss，无需先 pnpm dev）
- 常用命令：`npx playwright test` / `--ui` / `--debug` / `--headed` / `-g "test name"`
- 定位策略：优先 `data-testid`，其次 CSS class，不依赖文本内容
- 编写规范见 `apps/web/CLAUDE.md`

### UI 改动与 E2E 同步（强制规则）

界面调整必须同步修改对应测试，同一个 commit 提交。`data-testid` 比 CSS class 更稳定，关键交互元素应使用：

```tsx
<button data-testid="create-vault-btn" className={styles.submit}>创建</button>
// 测试：page.locator('[data-testid="create-vault-btn"]')
```

### E2E 核心流程保护

触及以下文件的 PR 必须运行全量 E2E 并确认全绿：

```
apps/web/src/components/HomePage.tsx, ChatSessionView.tsx, ChatComposer.tsx,
  UserMessage.tsx, AssistantMessage.tsx, ThinkingBlock.tsx, ToolCard.tsx, NavRail.tsx,
  MessageToolbar.tsx, CodeBlock.tsx, SaveToKbButton.tsx, OverflowMenu.tsx,
  SelectionConfirmBar.tsx, MessageCheckbox.tsx, icons.tsx
apps/web/src/stores/messageSelectionStore.ts
apps/web/src/hooks/useChatCore.ts
apps/web/src/api/client.ts, sse.ts
apps/web/src/App.tsx
apps/daemon/src/routes/runs.ts, events.ts, conversations.ts
apps/daemon/src/core/RunManager.ts, conversations/run-starter.ts, db.ts
```

快速检查：`cd apps/web && npx playwright test`

## 自动化测试体系

完整的测试与 AI review 体系，覆盖 PR 推送 → 合并 → 发版三个时机。

### 测试分层

| 层 | 工具 | 位置 | 触发时机 |
|---|---|---|---|
| Unit | `node:test` | `apps/daemon/test/**`, `apps/desktop/test/**`, `apps/web/test/**` + `apps/web/src/**/*.test.ts` | 每次 PR (win + mac) |
| E2E | Playwright | `apps/web/e2e/*.spec.ts` | 每次 PR (ubuntu) — affected + P0 |
| E2E Full | Playwright | 同上 | nightly 03:00 UTC + manual |
| Desktop E2E | Playwright (Electron) | `apps/desktop/e2e/specs/**` | nightly 03:00 UTC + manual（e2e.yml `desktop-e2e` job, windows-2022；每 spec 独占 app 生命周期 + 3100 端口，不进 PR 快检） |
| Release Smoke | release.yml | `apps/desktop/dist/win-unpacked` 等 | tag 或手动发版 |
| Impact Analysis | grep + area-map | `scripts/codegraph-impact.mjs` | PR opened/synchronize/reopened |

### E2E 优先级与 area 标签

每个 spec 顶部声明：
```ts
/**
 * @area chat
 * @priority P0  // P0=每次必跑, P1=改动 area 时跑, P2=nightly only
 */
```

area 映射在 `apps/web/e2e/area-map.json`，包含 path globs → specs。

**Affected E2E 选择逻辑**（`apps/web/e2e/scripts/select-specs.mjs`）：
- 所有 P0 spec 始终运行（兜底）
- P1 spec 仅在改动命中其 area 时运行
- P2 spec 仅 nightly 运行

### CI 工作流

| Workflow | 触发 | 作用 |
|---|---|---|
| `pr-check.yml` | PR | 保留 `windows-latest`、`macos-latest` 检查名，实际在 Windows 和 `macos-15` ARM64 上构建和测试，Ubuntu 并行跑 affected E2E。同一 PR 新提交取消旧检查 |
| `retry-pr-macos.yml` | PR Check 完成 | 仅对同仓库最新 PR 提交、GitHub 确认未分配到 macOS 执行机且未执行任何步骤的任务，最多自动重试两次。启用[隔离 Mac 备用检查](docs/macos-ci-backup.md)后，指定账号连续两次未分配到执行机时，最后一次自动重试核验本地 macOS 15 虚拟机结果。手动重跑使用云端 |
| `e2e.yml` | nightly + manual | 全量 web E2E (P0+P1+P2) + desktop GUI E2E（win-unpacked, windows-2022）|
| `impact-analysis.yml` | PR opened/synchronize/reopened | 分析 diff + 命中 area + 会跑的 E2E 清单 → PR 评论 |
| `release.yml` | tag `v*` 或手动发版 | Windows 和 Mac 启动、网页与向量检索冒烟通过后，由云端打包发布并同步 OSS |
| `retry-release-macos.yml` | Release 完成 | 单独启用后，仅对指定账号的最新发版重试未分配到 Mac 的冒烟任务。连续两次未分配才核验隔离 Mac 的结果，正式打包和上传始终使用云端 |
| `coverage-reminder.yml` | daily 18:00 Asia/Shanghai | 扫描前 24h 合并的 PR，检查 area 覆盖 |

### Impact Analysis 配置

PR 推送时自动分析改动影响，在 PR 上评论：
- 改动文件清单
- 改动符号 + 调用方数量（`scripts/codegraph-impact.mjs` 用 git grep 算）
- 命中的 area + 对应会跑的 E2E spec 清单

**不调外部 LLM API**，纯本地分析，成本为零。Fork PR 也会跑（不依赖 secret）。

人工 reviewer 根据 PR 评论里的「影响符号 caller 数」判断改动风险：caller 数越多，回归风险越大，需要更仔细 review。

### 发版前 Mac 真机验证

CI 在 `macos-15` (Apple Silicon) 上验证打包后可启动。Intel Mac 路径需手动验证：

1. 在 2018 Intel Mac 上 `git clone` + `git checkout v0.3.x-beta.N`
2. `pnpm install && pnpm desktop:run`
3. 验证：窗口能打开、能创建 vault、能发消息、能打包更新
4. 记录到 release checklist

### 平台范围

- **Windows**：主开发平台，CI + 真机全覆盖
- **macOS**：CI 用 `macos-15` (Apple Silicon)，Intel Mac 真机手动验证
- **Linux**：Molio 无 Linux 发布版，跳过 CI 测试

## 用户偏好处理规则

当用户已显式表达偏好（通过配置、双击设置等），系统必须尊重该选择，不得静默回退到其他选项。

**自动选择的正确逻辑**：
1. 如果用户已配置默认值且该值可用，**始终使用用户的选择**
2. 如果用户已配置默认值但该值不可用，**保持未选择状态**并明确告知用户，不要静默切换到其他选项
3. 只在用户从未配置过默认值时（首次启动），才自动选择第一个可用选项，并**立即持久化**到配置中

## 团队贡献规则

**核心原则**：所有代码变更必须通过 Pull Request 流程，**禁止直接 push 到 main 分支**。

### 工作流程

```bash
git checkout main && git pull origin main
git checkout -b feat/功能名称   # 或 fix/、refactor/、chore/、docs/
git add . && git commit -m "feat(scope): 描述"
# ↓ push 前强制过 OCR 自检（见下节）：Claude 用 ocr delegate 审 diff、修掉真问题再推
git push -u origin feat/功能名称
gh pr create --title "feat: 功能描述" --base main
```

### Push 前 OCR 自检（强制）

**核心原则**：每次 `git push` 之前，必须先跑一遍 [OpenCodeReview](https://github.com/alibaba/open-code-review)（OCR）对**将要推送的改动**做自检，把明显问题在本地改掉，而不是等 PR review 阶段才暴露、再回头扰动已评审过的代码。本地自检与 CI 的 `.github/workflows/ocr-review.yml` 用**同一套规则**，等于提前消化 review 意见。

**前置**：安装 CLI（一次即可）

```bash
npm install -g @alibaba-group/open-code-review
```

**方式 A — 全自动审查（`ocr review`，需本地配一次 LLM 凭据）**

```bash
# 一次性配置（值取自团队提供的 OCR_LLM_*，切勿提交进仓库）
ocr config set llm.url        "<OCR_LLM_URL>"
ocr config set llm.auth_token "<OCR_LLM_AUTH_TOKEN>"
ocr config set llm.model      "<OCR_LLM_MODEL>"

# push 前审查将推送的改动（增量 push 可改 --from @{upstream}）
ocr review --from origin/main --to HEAD --audience agent
```

**方式 B — 宿主 agent 自审（`ocr delegate`，无需本地 LLM 凭据）**

适用于本身就是 LLM agent 的工具（Claude Code、Codex、Cursor、Gemini 等）：由 OCR 导出改动清单与命中的审查规则，agent 亲自比对 diff 逐条审查。**Claude Code 默认走这条路**（见 `CLAUDE.md`「Push 前 OCR 自检」）。

```bash
ocr delegate preview --from origin/main --to HEAD   # 列出将推送的可审查文件（增量 push 可改 --from @{upstream}）
ocr delegate rule <上一步列出的文件...>               # 导出这些文件命中的审查规则
# → agent 依据规则审查 git diff，修复真问题后再 git push
```

**行为约定**：默认**只报告不硬拦**——OCR 偶有误报，是否修复由提交人判断。这是文档规范，本身不会技术上阻止 push（真要强制拦截需 git pre-push 钩子，本项目暂未启用）。

> ⚠️ 本文件（`AGENTS.md`）是跨工具版标准，供 Codex / Cursor / Jules / Zed / Gemini 等工具读取；Claude Code 读取 `CLAUDE.md`。两份文档的共享架构与提交规范由 `apps/desktop/test/repo-sync.test.js` 在 CI 与 `pnpm test` 中自动校验同源一致性。

### 分支命名

| 类型 | 格式 | 示例 |
|------|------|------|
| 新功能 | `feat/功能简述` | `feat/auto-update-check` |
| Bug 修复 | `fix/问题描述` | `fix/daemon-port-conflict` |
| 重构 | `refactor/模块名` | `refactor/knowledge-base-ui` |
| 配置/工具 | `chore/任务` | `chore/upgrade-dependencies` |
| 文档 | `docs/内容` | `docs/api-guide` |

### Commit Message

遵循 [Conventional Commits](https://www.conventionalcommits.org/)：`<type>(<scope>): <description>`

Scope: `daemon` | `web` | `desktop` | `kb` | `ci`

### PR 合并规则

1. 必须创建 PR，不能直接 push main
2. 至少 1 个 approve（紧急情况除外）
3. 与 main 冲突时必须 rebase 解决
4. CI 全部通过
5. E2E 门禁：触及核心流程组件的 PR 必须 E2E 全绿
6. 多 commit 的 PR 建议 squash 合并

**管理员权限**仅在紧急 hotfix、修复 CI 配置、协作者不可用等情况下使用，正常开发仍走 PR + Review 流程。

### 可发布性要求（硬性）

**PR 的每一条 commit 都必须独立可发布**：测试绿、无已知回归、UI 处于可用状态——合并进 main 后，从任何一点都能出新版本。TDD 的 RED 态不单独成 commit（测试与实现同 commit）；未 push 的 commit 收到修复反馈时，优先 amend/fixup 并入原 commit，让推送出去的历史只剩可发布点。

**PR 本身不得阻塞发版**（#326 教训：叠在未合并的前置 PR 上且自身不完整，导致发版被推迟）：

- PR base 直接是 main，不依赖未合并的前置 PR；确需分步实现，前置 PR 合并后，后继 PR 才进入「待合并」状态（未就绪保持 Draft）
- 发版只看 main：main 永远可发布，未合并的 PR 不阻塞发版——功能没赶上本次发版就等下一次，不发「等功能」的版
- 功能不完整不请求合并，也不为赶版把半成品合进 main

### 版本发布规范（Semver）

Git tag 决定构建版本号和自动更新行为。**不要用 `-release`/`-test` 后缀**，遵循标准 semver：

| 用途 | Tag 格式 | 示例 | OSS latest 更新 | 谁能收到更新 |
|------|---------|------|-----------------|-------------|
| 正式版 | `vMAJOR.MINOR.PATCH` | `v0.3.22` | ✅ 更新 | 所有用户 |
| Beta | `vMAJOR.MINOR.PATCH-beta.N` | `v0.3.22-beta.1` | ❌ 跳过 | 仅同系列 beta 用户 |
| RC | `vMAJOR.MINOR.PATCH-rc.N` | `v0.3.22-rc.1` | ❌ 跳过 | 仅同系列 rc 用户 |

**electron-updater prerelease 规则**：
- 正式版用户 → 只收到正式版更新
- prerelease 用户 → 收到同系列后续 prerelease + 正式版
- `0.3.22-beta < 0.3.22`（prerelease 永远低于同名正式版）

**发版流程**：
```bash
# 内部测试
git tag v0.3.22-beta.1 && git push origin v0.3.22-beta.1

# 正式发布（触发 OSS latest.yml/latest.json 更新）
git tag v0.3.22 && git push origin v0.3.22
```

CI 中通过 `grep -qiE '(test|beta|alpha|rc|dirty)'` 判断是否为预发布版，匹配则跳过 OSS latest 文件更新。

**@molio/cli 独立发布**：tag `cli-v*`（如 `cli-v0.1.0`）触发 `cli-publish.yml` 发布 npm 包，与桌面端 `v*` tag 互不干扰。详见 `apps/cli/CLAUDE.md` 的「npm 发布」节。

**dsh-plugin-molio 独立发布**：tag `dsh-plugin-v*`（如 `dsh-plugin-v0.1.0`）触发 `dsh-plugin-publish.yml` 发布 npm 包（非 scoped 包名 `dsh-plugin-molio`，供 `dsh plugin add` 安装）。插件是 DeepSeek Harness (dsh) 生态的独立知识库插件，改动后发版前建议用本机 dsh 真机回归一次（装 tgz 进测试 profile 实调工具）。

> ⚠️ **npm 发布有延迟：工作流会等，不要重发**：npm 自 2026-07 起在发布时先扫描新版本，上传被接受后通常约 5 分钟、高峰 15 分钟以上才可安装（本包 v0.2.5、v0.2.6 实测都是 6~7 分钟），所以 `✅ Published` 不等于可安装。工作流只上传一次，然后最多等 25 分钟，版本真的可安装才算成功（`scripts/npm-publish/publish.mjs`，测试 `pnpm test:npm-publish`）。等待超时时**不要重新发布这个版本**——npm 会以 `409 Cannot publish over previously staged version` 拒绝（v0.2.6 那次「重跑后成功」其实什么也没发出去，包是自己出现的）。重新运行工作流即可，脚本认得这种拒绝，只继续等待。

**dsh 插件发版后还要做两件事**：

1. **npmmirror 是否同步**：国内用户默认走 npmmirror，它靠变更流自动同步，个别发布会被漏掉（v0.2.6 落库后 1.5 小时仍停在 0.2.5，同期其他包秒级同步）。工作流末尾会自动触发并等 10 分钟；这一步失败不阻塞发布，但步骤会标红。标红时手动触发：

   ```bash
   curl -X PUT 'https://registry.npmmirror.com/dsh-plugin-molio/sync?sync_upstream=true&nodeps=true'
   # → 201 {"ok":true,"logId":"…"}，约 1 分钟后复查
   ```

   包名在 `/sync` 之前、方法必须是 PUT——写反或用 GET 都是 404，容易误判成「没有这个接口」。镜像迟迟不同步时，可让用户临时加 `--registry https://mirrors.cloud.tencent.com/npm/`。
2. **公告里的升级命令带版本号**：写 `dsh plugin add dsh-plugin-molio@<版本>`。pnpm 12 默认启用 24 小时「最短发布时长」策略，发布后 24 小时内不带版本号的命令会**静默**装到旧版——老用户不升级、新用户装到上一版，都不报错。

DSH 独立插件位于 `packages/dsh-plugin-molio`，构建、安装和测试见 [插件说明](packages/dsh-plugin-molio/README.md)。原生桌面端位于 `apps/desktop`。

## 结构化门禁映射 (Rule <-> Enforcement)

仓库中的高频复发隐患统一抬升为机械门禁，改对应模块时由下列测试或构建步骤自动把关：

| Rule / Mistake Class | Highest Level | Enforcement Artifact |
| :--- | :--- | :--- |
| 子进程运行期 `stderr` 分类与流式生命周期管理 | Architecture | `apps/daemon/src/core/runtimes/stderr.ts`, `apps/daemon/src/core/RunManager.ts` |
| 深色模式双路径 Token 同步（`light` / `dark` 与系统偏好一致） | Validator Test | `apps/web/test/themeTokens.test.ts` |
| Web E2E 影响域选片与 spec 注册表结构契约 | Validator Test | `apps/web/test/area-map.test.ts` |
| Electron 剪藏唤起就绪标志仅在主框架跨文档导航清除 | Regression Test | `apps/desktop/test/renderer-readiness.test.js`, `apps/desktop/test/clip-open-navigation.test.js` |
| 内建 Wiki 技能集 frontmatter 版本与元数据契约 | Validator Test | `apps/daemon/test/core/skills/builtin.test.ts` |
| OpenCodeReview 领域审查规则配置 | Config Gate | `.opencodereview/rule.json` |
| `install.sh` 内嵌编排、`DEFAULT_AUTH_URL` 与跨工具指令同源 | Validator Test | `apps/desktop/test/repo-sync.test.js` |
