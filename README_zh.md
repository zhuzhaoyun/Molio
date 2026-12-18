<div align="center">

# 📚 Molio (墨流)

**让 AI 拥有你的个人知识底座。**

[English](README.md) · [中文](README_zh.md) · [🌐 官网](https://molio.cn/)

[![GitHub Release](https://img.shields.io/github/v/release/zhuzhaoyun/Molio?style=flat-square)](https://github.com/zhuzhaoyun/Molio/releases)
[![License](https://img.shields.io/badge/license-Modified%20Apache%202.0-blue?style=flat-square)](LICENSE)
[![GitHub Stars](https://img.shields.io/github/stars/zhuzhaoyun/Molio?style=flat-square)](https://github.com/zhuzhaoyun/Molio/stargazers)
[![Last Commit](https://img.shields.io/github/last-commit/zhuzhaoyun/Molio?style=flat-square)](https://github.com/zhuzhaoyun/Molio/commits)

[![npm: @molio/cli — MCP server & CLI](https://img.shields.io/npm/v/%40molio/cli?style=flat-square&label=MCP%20%40molio%2Fcli&color=blue)](https://www.npmjs.com/package/@molio/cli)
[![npm: dsh-plugin-molio — DeepSeek Harness 插件](https://img.shields.io/npm/v/dsh-plugin-molio?style=flat-square&label=dsh%20plugin&color=blue)](https://www.npmjs.com/package/dsh-plugin-molio)

</div>

---

你的积累不止一种形态：散落在笔记、文档和聊天记录里的经验与方法，也有整本书、带图表的 PDF、成堆的行业资料。它们大多以 AI 读不下去的形态存在，于是每一次对话，都从零开始。

Molio 把它们统一加工成 AI 可读、可调用的**个人知识底座**：Claude Code、Codex 等 Agent 进入你的知识空间，基于你的全部积累做研究、写作、问答、分析，产出以 Markdown 写回沉淀，底座越用越厚。

桌面版把知识库文件保存在你选择的目录里，Docker 版使用服务器挂载的目录。使用云端模型时，AI 助手会把问题和相关原文片段发送给模型提供方。接入微信、飞书或发布内容时，相应平台也会处理你发送的内容。详见[隐私政策](https://molio.cn/privacy.html)。

还没有现成积累？[知识图谱资源库](https://molio.cn/resources.html)里有持续上新的**现成知识底座**，一键导入、开箱即用。

<div align="center">

[<img src="docs/img/video-poster.webp" alt="资治通鉴知识库演示" width="100%" style="border-radius: 8px;" />](https://molio.cn/videos/zizhitongjian-overview-v2.mp4)

**▶ 点击播放演示** — 一本书，一个知识宇宙：《资治通鉴》1362 年史料 · 由 Molio 加工成 AI 可探索的知识底座

</div>

### 🔁 它如何工作

**01 · 收集与加工 — 从散落碎片，到一整本书，都变成可调用的知识底座**

输入不被格式限制：Chrome 一键剪藏（[Web Clipper](https://chromewebstore.google.com/detail/pjdacbbkjpegfkogoieejajljplngbik)）、Obsidian 目录直接打开、本地文档批量导入；Word、PPT、Excel 优先使用宿主已有的 Office 技能。扫描版 PDF 和复杂表格可用 Docling 做版面解析、OCR 与表格还原；百万字级的长书走分层预处理与分块摘要，可断点续传。落盘的是纯 Markdown，零迁移、无锁定，随时切回。

Wiki 再从这个统一的 Markdown 层里提取实体与概念、建立密集交叉链接与分层索引——数据被加工，才开始成为底座。

**02 · Agent 工作 — 基于你的数据运行**

Claude Code、Codex、Gemini CLI、Qwen Code 等 Agent 在你的知识空间里做研究、写作、问答与分析——它们看到的不再是一张白纸，而是你的全部积累。统一图形界面选 Agent、看流式输出；微信扫码，手机上随时跟你的底座对话。

**03 · 沉淀回流 — 底座越用越厚**

每一次任务的产出都以 Markdown 写回知识空间，成为可复用的长期资产；知识图谱随之生长，下一次任务站得更高。想对外发布？doocs/md 排版 + doocs/cose 一键分发 30+ 平台，出口就在这里。

### 📥 支持的输入

| 输入 | 怎么处理 |
|------|------|
| Markdown / TXT / HTML / CSV 等文本 | 直接读入，也是知识库的默认形态 |
| PDF | 版面解析 + OCR + 表格还原 → Markdown |
| Word / PPT / Excel | 同一条管线，保留标题层级与表格结构 |
| 图片（PNG / JPG / TIFF） | OCR 取字后入库 |
| 网页 | Chrome 一键剪藏，或由微信文章提取器抓取正文 |
| Obsidian 目录 | 直接打开，原文件只读、不改写 |
| 百万字级长书 | 分层预处理 + 分块摘要，可断点续传 |

> DSH 插件处理常规 Office 文件无需额外下载 Docling。桌面端保留可选的 Docling 技能，首次使用可能需要下载依赖和模型。

### 📦 知识图谱资源库

除了工具本身，Molio 还提供**现成的结构化知识图谱**——把一本书、一个专业领域预先整理成可直接导入 AI 的知识底座，开箱即用，不用从零搭建。

涵盖**文学、历史、哲学、中医、医学、AI 工程**等专业领域，**持续上新**。代表性资源如本体知识库、资治通鉴知识体系、妇产超声知识体系等。完整与最新清单见资源库页面。

> 这些是「人整理出来、AI 现搜不到现成结构」的独特内容。一键导入 Molio，立刻用 AI 做问答、关系查询、主题研究。

- [《红楼梦》人物与意象关系图谱：120 回原著知识图鉴](https://molio.cn/resource/01M110NNMKNWXKBXT01HVJ06ZW.html)
- [《金瓶梅》人物·商业·社会运行全景知识图谱](https://molio.cn/resource/01M2GAA83Q83CMQZPN40T9GQZ8.html)
- [《史记》人物·制度·思想全景图谱](https://molio.cn/resource/01M10WWK7WNMM61QNJJJXHNWS2.html)
- [《资治通鉴》千年兴亡：人物、事件与制度知识图谱](https://molio.cn/resource/01M10RZP9118BA6YRBZ1D4FKM2.html)
- [《明史》帝国兴衰知识图谱：人物、制度与朝局演变](https://molio.cn/resource/01M111M5CSYX96FTKGC3V1QC2T.html)
- [《周易》六十四卦全解｜卦变·象数·义理知识图谱](https://molio.cn/resource/01M12YMV1144F4RZMX1HBK8GQ0.html)
- [老庄思想图谱：《道德经》与《庄子》核心概念体系](https://molio.cn/resource/01M114523M19P4J7GZMZ7E6188.html)
- [中西哲学思想图谱：给你本地 AI 的哲学知识底座](https://molio.cn/resource/01M10MC4S9ZH54WVFCXJWZ2JWS.html)
- [中医经典·六经·三焦辨证全景知识库·古文新编](https://molio.cn/resource/01M112AA9MV91T3FJD5Z2GSPY8.html)
- [妇产超声知识图谱：胎儿畸形诊断、征象与鉴别体系](https://molio.cn/resource/01M1152PE8YE365S9ZXDMNYCW6.html)
- [知识工程全景图谱-RAG-本体-Agent 工程](https://molio.cn/resource/01M13QT669Q6E94PWACEH00YJF.html)
- [广东高考志愿填报·高校专业全景知识库](https://molio.cn/resource/01M2DFJ9E66FARK5SEBMPT92K0.html)
- [三国人物关系图：120 回本的三国演义知识图谱](https://molio.cn/resource/01M35RVX9S3TQK6ZE0QT9J6NG4.html)
- [图纸数据提取：工程图纸数字化与 AI 识别技术全景](https://molio.cn/resource/01M35QEB3RMK46SGCQ6WSZ3GZR.html)
- [PCB 柔性制造全景图谱：从在线下单到黑灯工厂](https://molio.cn/resource/01M3VX66XMG5NHQ5HP9TK0Q2DC.html)
- [法考刑法·131考点与主观题观点训练知识图谱](https://molio.cn/resource/01M2QAYVBMH2YCF68BEA393BY4.html)
- [中国古典诗文集全景图谱](https://molio.cn/resource/01M3VY2DZXW6KN1X5AFP7PXJ05.html)

**[浏览全部资源 →](https://molio.cn/resources.html)**

### 📡 渠道支持

一个 Molio 实例可并行服务多个渠道，大多数渠道可在 Web 控制台一键接入。

| 渠道 | 文本 | 图片 | 文件 | 语音 | 群聊 |
|------|:----:|:----:|:----:|:----:|:----:|
| **Web 控制台** *(默认)* | ✅ | ✅ | ✅ | ✅ | — |
| **微信** | ✅ | ✅ | ✅ | ⏳ | ⏳ |
| **飞书** | ✅ | ✅ | ✅ | ⏳ | ✅ |
| Telegram | ⏳ | ⏳ | ⏳ | ⏳ | ⏳ |
| Slack | ⏳ | ⏳ | ⏳ | — | ⏳ |
| Discord | ⏳ | ⏳ | ⏳ | — | ⏳ |

✅ 已支持 · ⏳ 计划中 · — 不适用

### 🖼️ 界面预览

<table>
  <tr>
    <td width="50%" align="center">
      <img src="docs/img/main.png" alt="AI 对话" width="100%" style="border-radius: 8px;" />
      <br/>
      <sub>Agent 工作台：多 Agent 支持，流式响应</sub>
    </td>
    <td width="50%" align="center">
      <img src="apps/landing-page/images/wiki_knowledge.webp" alt="知识空间" width="100%" style="border-radius: 8px;" />
      <br/>
      <sub>知识空间：Vault 文件树管理与 Markdown 渲染</sub>
    </td>
  </tr>
  <tr>
    <td width="50%" align="center">
      <img src="apps/landing-page/images/kg-graph.webp" alt="知识图谱" width="100%" style="border-radius: 8px;" />
      <br/>
      <sub>知识图谱：可视化浏览知识关联与结构</sub>
    </td>
    <td width="50%" align="center">
      <img src="docs/img/publish.png" alt="多平台发布" width="100%" style="border-radius: 8px;" />
      <br/>
      <sub>多平台发布：一键同步到 30+ 内容平台</sub>
    </td>
  </tr>
</table>

## 🚀 快速开始

### 下载安装

[官网下载区](https://molio.cn/#download)会根据设备推荐安装方式，你也可以手动选择。读取版本信息失败时，可在 [GitHub Releases](https://github.com/zhuzhaoyun/Molio/releases/latest) 按文件名选择安装包。

- **Windows x64**: `Molio-Setup-x.x.x-windows.exe`
- **macOS（Apple 芯片，arm64）**: `Molio-x.x.x-mac-arm64.dmg`

Intel Mac 和 Linux 暂无官方桌面安装包。可用浏览器访问部署在兼容 NAS 或服务器上的 Docker 版。

安装后启动即可，首次使用会引导你配置 AI 运行时 CLI（如 Claude Code、Codex、Gemini 等）。

### 🐳 Docker / NAS 部署（自建服务）

把 Molio 作为自建 Web 服务跑在 NAS 或服务器上。单个容器内置 daemon、Web 界面和 Claude Code CLI，同时支持 `linux/amd64` 和 `linux/arm64`。请确认设备架构和 Docker 环境符合要求。

> **⚠️ 与桌面端的区别（部署前请先了解）**
>
> - **只能用浏览器访问**，没有桌面客户端。Electron 桌面端只会连接它自己在本地启动的 daemon（`localhost`），**无法**连接到远程 NAS/服务器上的容器。
> - **daemon 跑在容器内，只能读写挂载进容器的目录**。桌面端那种"用文件夹选择器随便挑一个本地文件夹当知识库"的用法在这里不成立——浏览器里没有目录选择器，添加知识库时需要**手填容器内路径**（如 `/vaults/你的文件夹名`，不是 NAS 宿主机路径）。
> - 想让哪些文件夹成为知识库，就在 `docker-compose.yml` 的 `volumes` 里把它们挂载到 `/vaults` 下。文件保存在宿主机的挂载目录里，通过浏览器访问。

**一键安装**（需要 Docker + Docker Compose v2）：

```bash
# 国内（推荐）
curl -fsSL https://molio-releases.oss-cn-guangzhou.aliyuncs.com/script/install.sh | bash
# 海外
curl -fsSL https://raw.githubusercontent.com/zhuzhaoyun/Molio/main/install.sh | bash
# 使用仓库内的脚本（仍需联网拉取镜像）
bash install.sh
```

脚本会交互式引导你填写知识库目录和端口，然后自动拉取镜像并启动服务。完成后浏览器打开 `http://<你的服务器IP>:3100`，再到「设置 → 运行时」配置 AI 模型和 API Key 即可。首次启动会**自动创建默认知识库**并指向挂载目录，打开即直接进入，无需手动配置。

**手动安装**（如果你更习惯直接用 `docker compose`）：

```bash
git clone https://github.com/zhuzhaoyun/Molio.git && cd Molio
cp .env.example .env      # AI 模型稍后在 Web 界面配置
docker compose up -d      # 然后打开 http://<你的服务器IP>:3100
```

**常用命令**（在安装目录下执行，默认 `~/molio`）：

```bash
docker compose logs -f                          # 查看日志
docker compose restart                          # 重启服务
docker compose pull && docker compose up -d     # 更新到最新版本
docker compose down                             # 停止服务
```

> 在 `.env` 中设置 `MOLIO_VAULT_PATH` 可把你已有的文档目录挂载进容器（挂载点为 `/vaults`）。全部配置项见 [`install.sh`](install.sh) 和 [`.env.example`](.env.example)。

### 从源码构建（开发者）

如果你想从源码构建或参与开发：

**前置要求：**
- **Node.js** >= 22
- **pnpm** >= 9
- 至少安装一个 AI 运行时 CLI：
  - [Claude Code](https://claude.ai/claude-code)
  - [OpenAI Codex CLI](https://github.com/openai/codex)
  - [Gemini CLI](https://github.com/google-gemini/gemini-cli)
  - [Qwen Code](https://github.com/QwenLM/qwen-code)

```bash
# 克隆项目
git clone https://github.com/zhuzhaoyun/Molio.git
cd Molio

# 安装依赖
pnpm install

# 启动开发环境 (daemon + web)
pnpm dev

# 或分别启动
pnpm dev:daemon   # 仅后端 :3100
pnpm dev:web      # 仅前端 :5173
```

**构建桌面应用：**

```bash
# 一键构建 + 生成未打包版本
pnpm desktop:run

# 或完整打包为安装程序
pnpm package

# 仅生成未打包目录 (不生成安装包)
pnpm package:dir
```

**测试：**

```bash
pnpm test         # 运行所有测试 (node:test)
pnpm typecheck    # 全量类型检查
pnpm build        # 构建所有子包
pnpm test:e2e     # E2E 测试 (需先启动 pnpm dev)
```

### ⚡ 一键接入 Codex、Claude Code、DSH 与其他 Agent

如果你平时在 Codex、Claude Code、DeepSeek Harness (DSH) 或 Cursor 里工作，**一行命令**即可把 Molio 本地知识库接进去：

#### 1. `@molio/cli` 一键安装（Codex / Claude Code — 跨库检索 + 安全入库）

```bash
npx -y @molio/cli setup codex      # 一行装好 Codex 的 molio-kb 技能
npx -y @molio/cli setup all        # 同时安装给 Codex + Claude Code + ~/.agents/skills
```

或者直接把这句话发给 Codex：*「帮我运行 `npx -y @molio/cli setup codex` 接入 Molio 知识库」*。

- **原生 Wiki 分层检索与构建（零规则重复）**：`molio setup` 安装的薄路由技能在跨库选定目标库后，直接引导 Agent 读取该库内由 Molio 实时维护的 `wiki-query`（`hot.md → 根 INDEX.md → 目录 INDEX.md` 分层检索）、`wiki-ingest`、`wiki-save`、`wiki-build`、`wiki-lint` 技能与确定性脚本，Molio 升级技能即自动生效。
- **远程/命令行兜底**：同时提供跨库检索 `molio kb search --all` 及防误写 `write / append / import`。
- **MCP server & Pi 插件**（7 个只读工具，已发布到官方 MCP Registry `io.github.zhuzhaoyun/molio`）：

```bash
npx -y @molio/cli mcp                            # stdio MCP server（7 个只读工具）
claude mcp add molio -- npx -y @molio/cli mcp    # 注册到 Claude Code
pi install npm:@molio/cli                        # Pi：自动注册 server + 附带 molio-kb 技能
```

详见：[`apps/cli/README.md`](apps/cli/README.md) · [npm: @molio/cli](https://www.npmjs.com/package/@molio/cli)

#### 2. DeepSeek Harness (DSH) 插件一键安装（原生侧栏 + Obsidian 预览）

在官方 DSH 中直接打开本地 Obsidian Vault 或任意 Markdown 文件夹：左侧栏原生多出「知识 · 图谱 · 资源」三视图，支持 `[[双链]]` 预览、5 个只读 Agent 工具与草稿确认入库；插件内置本地服务按需自启：

```sh
dsh plugin add dsh-plugin-molio
```

详见：[`packages/dsh-plugin-molio/README.md`](packages/dsh-plugin-molio/README.md) · [npm: dsh-plugin-molio](https://www.npmjs.com/package/dsh-plugin-molio)


## 🏗️ 项目架构

```
Molio/
├── packages/
│   └── contracts/       @molio/contracts — 共享类型定义
├── apps/
│   ├── daemon/          @molio/daemon   — Hono HTTP 服务端 (API + SSE)
│   ├── web/             @molio/web      — Vite + React 前端
│   └── desktop/         @molio/desktop  — Electron 桌面壳
└── package.json         monorepo 根配置
```

**技术栈：**
- **前端：** React 19 + Vite 6 + TypeScript
- **后端：** Hono + Node.js + SQLite (better-sqlite3)
- **桌面：** Electron 40 + electron-builder
- **构建：** pnpm workspace monorepo

## ❓ 常见问题

### macOS 提示"已损坏，无法打开"

这是 macOS Gatekeeper 的安全提示，因为 Molio 目前**未经过 Apple 公证**（需要 Apple Developer Program 年费 $99）。请先核对下载来源和安装包完整性。如果无法确认，请停止安装。确认可信后可按以下方式处理。

**方法一（推荐）**：右键点击应用 → 选择"打开" → 点击"打开"按钮（只需第一次）

**方法二**：打开终端，运行：
```bash
sudo xattr -d com.apple.quarantine /Applications/Molio.app
```

之后即可正常双击打开。

## 🏢 定制服务

提供数据处理、咨询和私有部署服务。对资料有内网要求时，请同时确认模型、工具和消息通道的配置。

**[了解定制服务 →](https://molio.cn/enterprise.html)**

## 💬 用户交流群

扫码加入微信群，反馈问题、交流使用、参与讨论：

<img src="apps/landing-page/images/qrcode.png" alt="用户交流群二维码" width="200" />

## ❤️ 致谢

Molio 的诞生离不开以下优秀开源项目的启发与支持：

- **[multica](https://github.com/multica-ai/multica)** — 开源 Agent 管理平台，启发了 Molio 的多运行时编排与 Agent 交互设计
- **[doocs/md](https://github.com/doocs/md)** — 微信 Markdown 编辑器，Molio 的文档排版与多平台格式化能力基于其核心渲染引擎 `@md/core` 构建
- **[doocs/cose](https://github.com/doocs/cose)** — 全平台内容分发扩展，Molio 的多平台发布能力由其平台适配器层提供支持
- **[WeKnora](https://github.com/Tencent/WeKnora)** — 腾讯开源知识库管理平台，为 Molio 的知识库模块提供了设计理念参考

感谢这些项目的作者和社区，让 Molio 能站在巨人的肩膀上快速成长。

## 📄 License

[Modified Apache 2.0](LICENSE) — 基于 Apache License 2.0，附有额外条件。单一组织内部使用无需商业授权。向第三方提供托管服务、嵌入对外商业分发的产品或服务，以及前端标识和版权声明的要求，详见 [LICENSE](LICENSE)。

---

<div align="center">

**如果 Molio 对你有帮助，欢迎给个 ⭐️ [Star](https://github.com/zhuzhaoyun/Molio) 支持一下！**

[⭐ Star](https://github.com/zhuzhaoyun/Molio) · [🐛 反馈问题](https://github.com/zhuzhaoyun/Molio/issues) · [💡 功能建议](https://github.com/zhuzhaoyun/Molio/issues)

</div>
