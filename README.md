<div align="center">

# <img src="apps/landing-page/images/new/main.png" width="36" alt="" align="absmiddle"> Molio

**Ask your notes. Save answers as Markdown.**

Molio is a local-first knowledge base for AI agents. Open your Obsidian vault or a Markdown folder, compare notes and PDFs with Codex or Claude Code, and build a linked wiki.

**[Download](https://github.com/zhuzhaoyun/Molio/releases/latest)** · [Demo](https://molio.cn/videos/zizhitongjian-overview-v2.mp4) · [Agents](#connect-an-agent) · [Docker](#docker) · [中文](README_zh.md)

[![Latest release](https://img.shields.io/github/v/release/zhuzhaoyun/Molio?style=flat-square&color=c66442)](https://github.com/zhuzhaoyun/Molio/releases/latest) [![Molio CLI and MCP server](https://img.shields.io/npm/v/%40molio/cli?style=flat-square&label=CLI%20%2B%20MCP&color=475569)](https://www.npmjs.com/package/@molio/cli) [![DeepSeek Harness plugin](https://img.shields.io/npm/v/dsh-plugin-molio?style=flat-square&label=DSH%20plugin&color=475569)](https://www.npmjs.com/package/dsh-plugin-molio)

![Molio with a reading note open beside a 15-minute book club agenda that links back to two notes](docs/img/reading-club-en.png)

<sub>Example chat · Two notes, one book club agenda.</sub>

</div>

## Quick start

1. **[Download Molio](https://github.com/zhuzhaoyun/Molio/releases/latest)** for Windows (`.exe`) or Apple silicon Macs (`arm64.dmg`). In **Settings → Runtimes**, configure an agent such as Codex, Claude Code, Gemini CLI or Qwen Code.
2. **Open a folder** in **Knowledge Base** or select your existing Obsidian vault. On a fresh install, you can also choose **Try the sample library**.
3. **Ask a question** using the chat icon in the tab bar. You can start before building a wiki.

Try this with the bundled notes on [reading](apps/daemon/src/tools/sample-vault/示例/读书笔记·如何阅读一本书.md) and [knowledge management](apps/daemon/src/tools/sample-vault/示例/主题笔记·知识管理.md). The sample notes are in Chinese.

> Use the notes on *How to Read a Book* and knowledge management to plan a 15-minute book club discussion in English. Give each activity a time limit, link to the note behind it and end with one thing we can try this week.

Open the links to check the sources. Hover over the reply and click **save** to keep the agenda as a new Markdown file. Next week, add your meeting notes and ask what changed.

**Local-first storage.** Your files live in the folder you choose. If you use a cloud model, your agent may send prompts and relevant excerpts to that provider.

## What you can do with a vault

| Start with | Try asking |
| --- | --- |
| Interview transcripts and a product brief | “Which requests came up in more than one interview? Link each request to the original quotes.” |
| Books and highlights | “Where do these authors disagree? Show me one passage from each side.” |
| A draft and last month’s research | “Flag claims in my draft that the research doesn’t support. Suggest a more precise version.” |

### Explore a linked wiki

Choose **Build Wiki** to turn a folder of sources into [an LLM Wiki](docs/llm_wiki.md). Start at `wiki/INDEX.md` in your vault. Follow `[[links]]` between topics or open the graph to see how your notes connect. When you add a new source, ask your agent to update the pages it affects. For book-length texts, Molio can build the wiki in batches and resume interrupted work.

<p align="center">
  <img src="apps/landing-page/images/kg-graph.webp" width="49%" alt="A graph of linked research notes in Molio">
  <a href="https://molio.cn/videos/zizhitongjian-overview-v2.mp4"><img src="docs/img/video-poster.webp" width="49%" alt="Play the Zizhi Tongjian history demo"></a>
</p>

**[Watch the graph in action](https://molio.cn/videos/zizhitongjian-overview-v2.mp4)** · Explore people and events across 1,362 years of Chinese history in the *Zizhi Tongjian* demo.

<details>
<summary><strong>Import files, ask from your phone and publish a draft</strong></summary>

- **Collect sources.** Open Markdown directly, import PDFs, Office files and images, or capture articles with the [Web Clipper](https://molio.cn/blog/web-clipper-guide.html). Importing stores the originals. Building a wiki is a separate step.
- **Read complex documents.** The desktop app offers Docling for OCR, page layout and tables. First use may download dependencies and models. DeepSeek Harness uses its own Office skills for Word, Excel and PowerPoint.
- **Ask on the go.** Connect WeChat or Feishu to a running Molio instance for text, images and files. Feishu also supports group conversations.
- **Publish.** Preview a Markdown draft with doocs/md, copy styled text into WeChat or use doocs/cose to send it to connected platforms.

<img src="docs/img/publish.png" width="460" alt="Selecting publishing destinations in Molio">

</details>

<details>
<summary><strong>Explore ready-made knowledge bases</strong> · Literature, history, engineering and more</summary>

[Browse the resource library](https://molio.cn/resources.html) for downloadable collections and current pricing.

- [*Dream of the Red Chamber*: characters and imagery across all 120 chapters](https://molio.cn/resource/01M110NNMKNWXKBXT01HVJ06ZW.html)
- [*Jin Ping Mei*: people, commerce and social structure](https://molio.cn/resource/01M2GAA83Q83CMQZPN40T9GQZ8.html)
- [*Shiji* (Records of the Grand Historian): people, institutions, thought](https://molio.cn/resource/01M10WWK7WNMM61QNJJJXHNWS2.html)
- [*Zizhi Tongjian*: 1,362 years of rise and fall](https://molio.cn/resource/01M10RZP9118BA6YRBZ1D4FKM2.html)
- [*History of Ming*: empire, institutions and court politics](https://molio.cn/resource/01M111M5CSYX96FTKGC3V1QC2T.html)
- [*Zhouyi*: all 64 hexagrams, with line-change and image-number analysis](https://molio.cn/resource/01M12YMV1144F4RZMX1HBK8GQ0.html)
- [Laozi & Zhuangzi: core concept system](https://molio.cn/resource/01M114523M19P4J7GZMZ7E6188.html)
- [Chinese and Western philosophy: a knowledge base for local AI](https://molio.cn/resource/01M10MC4S9ZH54WVFCXJWZ2JWS.html)
- [Traditional Chinese medicine classics: six-meridian and triple-burner pattern differentiation](https://molio.cn/resource/01M112AA9MV91T3FJD5Z2GSPY8.html)
- [Obstetric and gynecologic ultrasound: fetal anomalies, signs and differential diagnosis](https://molio.cn/resource/01M1152PE8YE365S9ZXDMNYCW6.html)
- [Knowledge engineering: ontology, RAG, GraphRAG and agent engineering](https://molio.cn/resource/01M13QT669Q6E94PWACEH00YJF.html)
- [Guangdong gaokao application planning: universities and majors](https://molio.cn/resource/01M2DFJ9E66FARK5SEBMPT92K0.html)
- [*Romance of the Three Kingdoms*: character relationship map, all 120 chapters](https://molio.cn/resource/01M35RVX9S3TQK6ZE0QT9J6NG4.html)
- [Drawing data extraction: from engineering drawings to computable data](https://molio.cn/resource/01M35QEB3RMK46SGCQ6WSZ3GZR.html)
- [PCB flexible manufacturing: from online order to lights-out factory](https://molio.cn/resource/01M3VX66XMG5NHQ5HP9TK0Q2DC.html)
- [Bar exam criminal law: 131 exam points and subjective-question training](https://molio.cn/resource/01M2QAYVBMH2YCF68BEA393BY4.html)
- [Chinese classical poetry and prose: a panoramic knowledge base](https://molio.cn/resource/01M3VY2DZXW6KN1X5AFP7PXJ05.html)

</details>

## Connect an agent

### Codex and Claude Code

Open or create a vault in Molio once. With Node.js 20 or later, install the `molio-kb` skill for the agent you use.

```bash
npx -y @molio/cli setup codex
```

```bash
npx -y @molio/cli setup claude
```

The skill helps your agent choose a vault, search it, import sources and update the wiki. Local search works with the desktop app closed. `kb ask` needs the Molio service running.

<details>
<summary>Cross-vault search, MCP and Pi</summary>

```bash
# Install the skill for Codex, Claude Code and ~/.agents/skills
npx -y @molio/cli setup all

# Find a phrase across all registered vaults
npx -y @molio/cli kb search "book club" --all
```

The CLI supports writing, appending and importing files. Its [MCP server](apps/cli/README.md#mcp-server) exposes seven read-only tools. Choose the command for your client.

```bash
# Start the stdio server
npx -y @molio/cli mcp

# Register with Claude Code
claude mcp add molio -- npx -y @molio/cli mcp

# Install the Pi package
pi install npm:@molio/cli
```

[CLI reference and offline requirements](apps/cli/README.md) · [npm](https://www.npmjs.com/package/@molio/cli)

</details>

### DeepSeek Harness

Use Node.js 24+ and DSH 0.2.2-rc.5 or later.

```sh
dsh plugin add dsh-plugin-molio
```

Open a Markdown folder from the DSH sidebar. Browse the graph, preview `[[links]]` in replies and review a draft before importing files. The plugin starts its own local service on demand.

[Plugin setup and requirements](packages/dsh-plugin-molio/README.md) · [npm](https://www.npmjs.com/package/dsh-plugin-molio)

## Docker

Run Molio on a NAS or server with Docker Compose v2 (Linux amd64 or arm64). The container includes the web app, daemon and Claude Code CLI.

```bash
curl -fsSL https://raw.githubusercontent.com/zhuzhaoyun/Molio/main/install.sh | bash
```

Open `http://<server-ip>:3100` in a browser and configure **Settings → Runtimes**. The desktop app connects only to its own local service. The container sees the folders you mount, so use paths such as `/vaults/books` when adding a vault.

<details>
<summary>Alternative installer, manual setup and updates</summary>

```bash
# Mirror in China
curl -fsSL https://molio-releases.oss-cn-guangzhou.aliyuncs.com/script/install.sh | bash
```

For manual setup, clone the repo and set `MOLIO_VAULT_PATH` in `.env` (see [`.env.example`](.env.example)) to the host folder you want to mount at `/vaults`. On first startup with no existing vaults, Molio opens this directory as the default vault.

```bash
git clone https://github.com/zhuzhaoyun/Molio.git
cd Molio
cp .env.example .env
# Edit .env before starting the service
docker compose up -d
```

Run these from the installation directory (`~/molio` by default for the [installer](install.sh)).

```bash
docker compose logs -f                       # follow logs
docker compose restart                       # restart
docker compose pull && docker compose up -d  # update
docker compose down                          # stop
```

</details>

## Development

Use Node.js 24+ and pnpm 11.5.0 as specified in [package.json](package.json).

```bash
git clone https://github.com/zhuzhaoyun/Molio.git
cd Molio
pnpm install
pnpm dev
```

Open [localhost:5173](http://localhost:5173). The daemon listens on port 3100.

<details>
<summary>Project structure, desktop builds and tests</summary>

- [Web](apps/web) · React and Vite
- [Daemon](apps/daemon) · Hono, SQLite and server-sent events
- [Desktop](apps/desktop) · Electron
- [CLI](apps/cli) · command line and MCP server
- [DSH plugin](packages/dsh-plugin-molio) · DeepSeek Harness integration
- [Contracts](packages/contracts) · shared TypeScript types

```bash
pnpm dev:daemon    # backend only
pnpm dev:web       # frontend only
pnpm desktop:run   # build an unpacked desktop app
pnpm package:dir   # unpacked directory only
pnpm package       # build installers
pnpm test
pnpm typecheck
pnpm build
pnpm test:e2e      # with pnpm dev running
```

</details>

## Help and community

[Website](https://molio.cn/) · [Video guides](https://molio.cn/help.html) · [Report a bug or request a feature](https://github.com/zhuzhaoyun/Molio/issues/new/choose) · [Custom services](https://molio.cn/enterprise.html)

<details>
<summary>Having trouble opening Molio on macOS?</summary>

Check the **macOS** section in the [latest release notes](https://github.com/zhuzhaoyun/Molio/releases/latest) for installation guidance. If it still won’t open, include your macOS version, chip and the exact warning in a [bug report](https://github.com/zhuzhaoyun/Molio/issues/new/choose).

</details>

<details>
<summary>Join the WeChat community</summary>

<img src="apps/landing-page/images/qrcode.png" width="180" alt="WeChat community QR code">

</details>

Contributions are welcome via pull request. See [the contribution guidelines](AGENTS.md#团队贡献规则) for the branch, review and testing workflow.

Thanks to [multica](https://github.com/multica-ai/multica) and [WeKnora](https://github.com/Tencent/WeKnora) for design inspiration, and to [doocs/md](https://github.com/doocs/md) and [doocs/cose](https://github.com/doocs/cose) for formatting and publishing.

**[Modified Apache 2.0 license](LICENSE)** · Includes additional terms for hosted services, commercial embedding and branding.
