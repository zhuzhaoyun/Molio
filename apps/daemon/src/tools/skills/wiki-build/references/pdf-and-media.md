# PDF 源文件侦察、坏字体清洗与含图资料（图版）处理规范

当源文件包含 PDF、Office（PPT/Word）、扫描件或带插图的论文/教材时，按本文件处理。纯文本/无图 Markdown 源文件跳过本文件。

> 下文 `<wiki_build_dir>` 为 `wiki-build` 技能目录绝对路径，`<vault_path>` 为知识库根目录路径。

---

## 一、PDF 源文件侦察（开工第一步，选错管线代价差 10 倍）

不要看到“同一出版社的 PDF”就套同一套参数。先用跨平台侦察脚本（兼容 Windows PowerShell / macOS / Linux）定性：

```bash
python "<wiki_build_dir>/scripts/probe-pdf.py" "<pdf文件或源目录>"
```

| 判定结果 | 特征 | 处理路线 |
|---|---|---|
| `SCAN_NEEDED`（扫描版） | `均值/页 < 100` | 走下方「含图源文件处理」docling OCR |
| `TEXT_LAYER_CANDIDATE`（电子版正常） | 字数正常且抽样正文通顺 | 直接提取文字（若有插图仍需走 docling 抽图） |
| `CHECK_BAD_FONT`（电子版文字层坏） | 字数看似正常，但含可疑子集字体（`E-BX9-*`/`E-HX9-*`/`O9-*`/`FzBookMaker*`）或生僻汉字顶替斜体字母（如 $A\to$`犃`、$a\to$`犪`、$x\to$`狓`） | **严禁直接抽文字**，先用 `fontmap.py` 清洗 |

### 坏字体文字层清洗四步法（`fontmap.py`）

```bash
python "<wiki_build_dir>/scripts/lib/fontmap.py" scan  "<pdf>"                  # 全册扫描独有坏字体与坏字上下文
python "<wiki_build_dir>/scripts/lib/fontmap.py" dump  "<pdf>" "<outdir>"       # 将拿不准的坏字裁成放大 PNG
python "<wiki_build_dir>/scripts/lib/fontmap.py" clean "<pdf>" "<out.md>" --map map.json [--offset N]
```

1. 看 `scan` 输出的「需要人工定映射」档（私用区 + 被当字母用的汉字码位）；
2. 结合上下文识别字母，**拿不准的必须用 `dump` 裁成放大图看清字形再定**，绝不盲猜（猜错一个字母全书公式皆错）；
3. 写成 `map.json`（如 `{"犃":"A","犪":"a","狓":"x"}`）跑 `clean`（同出版社同字体名映射表可跨册复用）。

---

## 二、含图源文件（图版）硬规范与四步管线

图形（函数图象、几何图、解剖图、电路拓扑、架构图）往往就是正文核心，必须归置到 `wiki/images/` 并纳入对账门禁。

### 引用语法硬规范（唯一写法）

```markdown
![[wiki/images/<源文件主名>/007.png]]
![[wiki/images/<源文件主名>/007.png|400]]

*图 1.3-4 补集示意图*
```

- **必须用 `![[ ]]` 嵌入**（不带 `!` 会被图谱判为死链）；
- **必须写完整 vault 相对路径**（正斜杠，不带前导 `/`）；
- **caption 写在图片下一行用 `*...*` 斜体**（`|400` 竖线后只放尺寸，不放说明文字）；
- **图片绝不放进 `.molio/`**（隐藏目录在界面不可见）；单目录图数不超过 `5000`（`MAX_DIR_ENTRIES` 上限）。

### 步骤 A：用 `docling` 抽出图片（必须 `--image-export-mode referenced`）

先阅读同级 `docling` 技能说明。转换时**必须带 `--image-export-mode referenced`**（默认 `embedded` 会产成百 MB 的 base64 内联文件）：

```bash
docling "<源文件>" --to md --image-export-mode referenced --output "<vault_path>/.molio/docling"
```

- **长文档按 20–30 页分块 + 脱离进程运行**：docling 只在整批跑完才落盘，长文档不分块一旦超时中断算力全丢。慢任务用脱离进程跑（Windows 用 PowerShell `Start-Process -WindowStyle Hidden -RedirectStandardOutput ...`，POSIX 用 `nohup ... &`），轮询产物目录判断完成。中文扫描件带 `--ocr-lang ch_sim,en`，国内下载模型设 `HF_ENDPOINT=https://hf-mirror.com`。
- **公式耗时取舍（差 17 倍）**：
  - 公式极密且正文不复述 → 带 `--enrich-formula`（注意核验算符与过滤连续 `\mathbb{I}` 幻觉串，由建页 agent 写成干净 LaTeX，勿原样照搬）；
  - 教材类或可看图还原 → **不带 `--enrich-formula`，改用步骤 B 的整页渲染图兜底**（速度从 10 小时缩短至 ~50 分钟），建页 agent 遇到 `<!-- formula-not-decoded -->` 时直接读取对应整页图把公式写全。

### 步骤 B：归置与规范化（`media.mjs`）

```bash
# 某源文件的首个分块不带 --append；同一源文件的后续分块（以及续传追加）必须带 --append！
node "<wiki_build_dir>/scripts/media.mjs" collect "<vault_path>/.molio/docling/chunk-1" <源文件主名> --vault "<vault_path>"
node "<wiki_build_dir>/scripts/media.mjs" collect "<vault_path>/.molio/docling/chunk-2" <源文件主名> --vault "<vault_path>" --append
```

- 自动重命名为 `wiki/images/<主名>/001.png`、过滤短边 <64px 噪点、产出图片引用已规范化的 `.molio/wiki-build/media-<主名>.md`（超长文件随后直接拿这份 `media-<主名>.md` 喂给 `prep.mjs`）。
- **整页渲染兜底**（防漏裁图 + 不开 `--enrich-formula` 时读公式）：
  ```bash
  node "<wiki_build_dir>/scripts/media.mjs" pages "<源PDF>" "<主名>-整页" --vault "<vault_path>" [--pages 42,57-60] [--dpi 110]
  ```
  整页图仅供建页 agent 阅读还原公式或漏裁兜底，不要成批贴进普通页面；收尾汇报时单独说明整页图带来的预期孤儿图数量。

### 步骤 C：建页时看图分类与写准 caption

每张裁切图必须**直接读取图片看清内容**再处理，严禁望文生义：
- **真图形**（函数图、几何图、示意图、图表）→ 嵌入对应概念/实体页，据实撰写斜体 caption；
- **旁批/小贴士文字框**（带底色的纯文字截图）→ **把文字读出来写进正文**，不要贴文字截图；
- **纯装饰图**（章首配图）→ 不贴，收尾报告注明装饰图数量。

### 步骤 D：图版对账门禁（exit 0 才通过）

```bash
node "<wiki_build_dir>/scripts/media.mjs" check --vault "<vault_path>"
```

悬空或裸名歧义引用返回 exit 3，必须修到 exit 0。

---

## 三、多批 subagent 切分注意事项（防插页遗漏与页码错位）

1. **按完整小节边界切分**：扫描 `^## ` 标题定行区间，确保「阅读与思考」「探究与发现」等节间插页完整落在某一批内并在 brief 中点名，防止切漏导致 agent 凭训练记忆编造内容。
2. **行区间是唯一权威，页码必须可验证**：brief 中优先写清 `教材页 = PDF 页 − 偏移` 规则并要求以转码中 OCR 出的页脚印刷页码自校；若写具体页码区间，必须先抽查一页核实。
