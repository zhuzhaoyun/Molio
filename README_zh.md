<div align="center">

# <img src="apps/landing-page/images/new/main.png" width="36" alt="" align="absmiddle"> Molio 墨流

**让 AI 读你的笔记，把答案存回本地。**

Molio 是一个本地优先的 AI 知识库。直接打开 Obsidian 库或 Markdown 文件夹，让 Codex 或 Claude Code 对照笔记和 PDF 写初稿、查出处，再把相关资料整理成 Wiki。

**[下载](https://github.com/zhuzhaoyun/Molio/releases/latest)** · [看演示](https://molio.cn/videos/zizhitongjian-overview-v2.mp4) · [接入助手](#接入-ai-助手) · [Docker](#docker) · [English](README.md)

[![最新版本](https://img.shields.io/github/v/release/zhuzhaoyun/Molio?style=flat-square&color=c66442)](https://github.com/zhuzhaoyun/Molio/releases/latest) [![Molio CLI 与 MCP 服务](https://img.shields.io/npm/v/%40molio/cli?style=flat-square&label=CLI%20%2B%20MCP&color=475569)](https://www.npmjs.com/package/@molio/cli) [![DeepSeek Harness 插件](https://img.shields.io/npm/v/dsh-plugin-molio?style=flat-square&label=DSH%20plugin&color=475569)](https://www.npmjs.com/package/dsh-plugin-molio)

![Molio 左侧列出读书笔记，中间打开《如何阅读一本书》，右侧是带原文链接的读书会议程](docs/img/reading-club-zh.png)

<sub>示例对话 · 用两篇笔记，准备一场 15 分钟的读书会。</sub>

</div>

## 快速开始

1. **[下载 Molio](https://github.com/zhuzhaoyun/Molio/releases/latest)**，Windows 选 `.exe`，搭载 Apple 芯片的 Mac 选 `arm64.dmg`。打开「设置 → 运行时」，按提示配置 Codex、Claude Code、Gemini CLI 或 Qwen Code 等 AI 助手。
2. **打开「知识库」**，选择现有的 Obsidian 库或 Markdown 文件夹。第一次用，手边没有资料？在示例知识库卡片上点「立即试用」。
3. **点击标签栏的「问答」**，就能向整个知识库提问，无需先构建 Wiki。

示例库里有[《如何阅读一本书》读书笔记](apps/daemon/src/tools/sample-vault/示例/读书笔记·如何阅读一本书.md)和[《知识管理》主题笔记](apps/daemon/src/tools/sample-vault/示例/主题笔记·知识管理.md)。试着这样问。

> 结合《如何阅读一本书》和《知识管理》两篇笔记，帮我设计一场 15 分钟的读书会。每个环节写明用时，附上对应的笔记链接，最后留一个这周能试的做法。

点开回答里的链接，对照原文看看。议程合适，就把鼠标移到回答上，点「保存到知识库」，存成一篇新的 Markdown 笔记。下周把活动记录放进来，还能接着问「上次说要试的做法，哪些真的做到了？」

**资料存在哪里？** 文件保存在你选择的目录里。使用云端模型时，AI 助手可能会把问题和相关原文片段发送给模型提供方。

## 换成自己的资料，可以怎么问

| 手头的资料 | 可以直接试的问题 |
| --- | --- |
| 用户访谈和产品需求文档 | 哪些需求被不同用户反复提到？每条附上原话和访谈记录链接。 |
| 几本书和读书摘录 | 这几位作者对同一个问题有哪些分歧？分别找一段原文作证。 |
| 一篇初稿和上个月的调研报告 | 初稿里哪些判断缺少依据？标出来，给出更准确的写法。 |

### 从一篇笔记读到整个主题

点「构建 Wiki」，让 AI 把散落的资料整理成[互相链接的 Wiki 页面](docs/llm_wiki.md)。从库里的 `wiki/INDEX.md` 出发，沿着 `[[双链]]` 阅读，或打开图谱，看看哪些笔记把两个主题连在一起。整本书可以分批处理，中断后能接着构建。以后有了新材料，也可以只让 AI 更新相关页面。

<p align="center">
  <img src="apps/landing-page/images/kg-graph.webp" width="49%" alt="研究笔记之间的双链关系图">
  <a href="https://molio.cn/videos/zizhitongjian-overview-v2.mp4"><img src="docs/img/video-poster.webp" width="49%" alt="播放《资治通鉴》知识图谱演示"></a>
</p>

**[观看《资治通鉴》演示](https://molio.cn/videos/zizhitongjian-overview-v2.mp4)** · 沿着人物与事件的关系，探索跨越 1,362 年的史料。

<details>
<summary><strong>导入文档、用手机提问、排版发布</strong></summary>

- **收集资料**。直接打开 Markdown，导入 PDF、Office 文档和图片，或用[网页剪藏](https://molio.cn/blog/web-clipper-guide.html)保存文章。导入时保留原件，需要跨文档整理时再构建 Wiki。
- **处理扫描件和表格**。桌面端可选用 Docling 识别文字、解析版面和表格，首次使用可能需要下载依赖和模型。DeepSeek Harness 插件优先使用宿主已有的 Office 技能处理 Word、Excel 和 PPT。
- **在手机上提问**。接入微信或飞书后，保持 Molio 运行，就能发送文字、图片和文件。飞书还支持群聊。
- **发布文章**。用 doocs/md 排版和预览 Markdown，复制带样式的内容到公众号，或通过 doocs/cose 发布到已授权的平台。

<img src="docs/img/publish.png" width="460" alt="在 Molio 中选择发布平台">

</details>

<details>
<summary><strong>浏览现成知识库</strong> · 文学、历史、工程等专题</summary>

在[知识图谱资源库](https://molio.cn/resources.html)查看可导入的专题和最新价格。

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

</details>

## 接入 AI 助手

### Codex 和 Claude Code

先在 Molio 中打开或创建一个知识库。安装 Node.js 20 或更高版本后，按你使用的助手选一条命令，安装 `molio-kb` 技能。

```bash
npx -y @molio/cli setup codex
```

```bash
npx -y @molio/cli setup claude
```

助手可以借助这个技能找到目标知识库、检索笔记、导入资料和更新 Wiki。日常检索本地库时可以关闭桌面端，使用 `kb ask` 时需要保持 Molio 服务运行。

<details>
<summary>跨库搜索、MCP 和 Pi</summary>

```bash
# 同时安装到 Codex、Claude Code 和 ~/.agents/skills
npx -y @molio/cli setup all

# 在所有已登记的知识库里搜索
npx -y @molio/cli kb search "读书会" --all
```

CLI 支持写入、追加和导入文件。[MCP 服务](apps/cli/README.md#mcp-server)提供 7 个只读工具。按你使用的客户端选择对应命令。

```bash
# 启动 stdio 服务
npx -y @molio/cli mcp

# 注册到 Claude Code
claude mcp add molio -- npx -y @molio/cli mcp

# 安装 Pi 扩展
pi install npm:@molio/cli
```

[CLI 命令与离线使用条件](apps/cli/README.md) · [npm](https://www.npmjs.com/package/@molio/cli)

</details>

### DeepSeek Harness

需要 Node.js 24 及以上版本，DSH 版本至少为 0.2.2-rc.5。

```sh
dsh plugin add dsh-plugin-molio
```

在 DSH 侧栏的「知识 → 打开知识库」选择 Markdown 文件夹，就能浏览图谱、预览回答里的 `[[双链]]`。使用「文件入库」时可先审阅草稿，确认后再写入。插件按需启动自己的本地服务。

[插件安装与环境要求](packages/dsh-plugin-molio/README.md) · [npm](https://www.npmjs.com/package/dsh-plugin-molio)

## Docker

在 NAS 或服务器上用 Docker Compose v2 部署，支持 Linux amd64 和 arm64。容器内置 Web 界面、后台服务和 Claude Code CLI。

```bash
curl -fsSL https://molio-releases.oss-cn-guangzhou.aliyuncs.com/script/install.sh | bash
```

用浏览器打开 `http://<服务器地址>:3100`，进入「设置 → 运行时」配置模型。桌面端只连接本机服务，访问 NAS 请用浏览器。容器只能访问已挂载的宿主机目录，添加知识库时填写容器内路径，例如 `/vaults/读书`。

<details>
<summary>其他安装方式、手动部署与更新</summary>

```bash
# 从 GitHub 获取安装脚本
curl -fsSL https://raw.githubusercontent.com/zhuzhaoyun/Molio/main/install.sh | bash
```

手动部署时，克隆仓库后参考 [`.env.example`](.env.example)，在 `.env` 里设置 `MOLIO_VAULT_PATH`，把宿主机上的文档目录挂载到 `/vaults`。首次启动时如果还没有知识库，Molio 会把挂载目录作为默认知识库打开。

```bash
git clone https://github.com/zhuzhaoyun/Molio.git
cd Molio
cp .env.example .env
# 启动前编辑 .env
docker compose up -d
```

在安装目录下执行以下命令。[安装脚本](install.sh)默认使用 `~/molio`。

```bash
docker compose logs -f                       # 查看日志
docker compose restart                       # 重启
docker compose pull && docker compose up -d  # 更新
docker compose down                          # 停止
```

</details>

## 本地开发

按 [package.json](package.json) 使用 Node.js 24 或更高版本和 pnpm 11.5.0。

```bash
git clone https://github.com/zhuzhaoyun/Molio.git
cd Molio
pnpm install
pnpm dev
```

浏览器打开 [localhost:5173](http://localhost:5173)，后台服务监听 3100 端口。

<details>
<summary>项目结构、桌面端打包和测试</summary>

- [Web](apps/web) · React 和 Vite
- [后台服务](apps/daemon) · Hono、SQLite 和 SSE
- [桌面端](apps/desktop) · Electron
- [CLI](apps/cli) · 命令行与 MCP 服务
- [DSH 插件](packages/dsh-plugin-molio) · DeepSeek Harness 集成
- [共享类型](packages/contracts) · TypeScript 类型定义

```bash
pnpm dev:daemon    # 仅后台服务
pnpm dev:web       # 仅前端
pnpm desktop:run   # 构建可直接运行的桌面版
pnpm package:dir   # 仅生成未打包目录
pnpm package       # 生成安装包
pnpm test
pnpm typecheck
pnpm build
pnpm test:e2e      # 先启动 pnpm dev
```

</details>

## 帮助与社区

[官网](https://molio.cn/) · [视频教程](https://molio.cn/help.html) · [反馈问题或建议](https://github.com/zhuzhaoyun/Molio/issues/new/choose) · [定制服务](https://molio.cn/enterprise.html)

<details>
<summary>macOS 提示无法打开怎么办？</summary>

请先查看[最新版本说明](https://github.com/zhuzhaoyun/Molio/releases/latest)中的 macOS 安装提示。如果仍然无法打开，请在[反馈问题](https://github.com/zhuzhaoyun/Molio/issues/new/choose)时附上系统版本、芯片型号和完整报错。

</details>

<details>
<summary>扫码加入微信交流群</summary>

<img src="apps/landing-page/images/qrcode.png" width="180" alt="微信交流群二维码">

</details>

欢迎提交 Pull Request。分支、测试和评审要求见[团队贡献规则](AGENTS.md#团队贡献规则)。

感谢 [multica](https://github.com/multica-ai/multica) 和 [WeKnora](https://github.com/Tencent/WeKnora) 带来的设计启发，以及 [doocs/md](https://github.com/doocs/md) 和 [doocs/cose](https://github.com/doocs/cose) 提供的排版与发布能力。

**[Modified Apache 2.0 许可证](LICENSE)** · 包含第三方托管、商业嵌入和品牌标识相关的附加条款。
