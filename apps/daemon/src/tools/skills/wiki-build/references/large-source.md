# 超长源文件确定性分片构建管线（>1.5MB / 单次读不完）

源文件若大于 ~1.5MB（约 50 万中文字）或超出单次文件读取上限（~2000 行），严禁尝试一次通读抽取实体，必须走本管线：确定性脚本完成转码、切段与频率普查，Agent 只做语义工作（curation 审核、取证撰写、链接与对比）。

> 下文 `<wiki_build_dir>` 为 `wiki-build` 技能目录绝对路径，`<vault_path>` 为知识库根目录路径（在库根目录下执行时传 `.`）。

---

## 步骤 0：获取构建锁与断点检查

先按 SKILL.md 构建工作区规范获取锁。下文 <workDir> 为返回的任务目录（旧版为 .molio/wiki-build）。

```bash
node "<wiki_build_dir>/scripts/prep.mjs" status "<源文件>" --vault "<vault_path>"

```

- 若 `<workDir>/` 下已有 `curation-<x>.tsv` 或 `batches/`：这是**断点续传**——不要重跑 prep/curation，直接从断点继续建页。
- 同一 vault 一次只允许一个构建会话。label 固定用 `"build-<源文件主名>-<日期>"`（ingest 用 `"ingest-<源文件主名>-<日期>"`），续传保持同一 label。异 label 锁返回 exit 1，不要强抢。

---

## 步骤 1：预处理（确定性，零 LLM）

```bash
node "<wiki_build_dir>/scripts/prep.mjs" "<源文件>" --vault "<vault_path>" [--profile <name>] [--charset <编码>]
```

- **profile 选择**：prep 自动检测（检测到章节结构会选 `novel` 并在 stderr warnings 注明）；若通读源文件开头判断体裁不同（如访谈实录/史料），用 `--profile default` 覆盖。自定义 profile 放 `scripts/profiles/*.json`。若回退 default 且 candidates 为 0，必须定制 profile 而非盲目继续。
- **编码**：GBK/Big5 等自动探测转码；若 warnings 报有损解码或 PUA 字符，用 `--charset` 指定后重跑。
- **产物**（位于 `<workDir>/`）：`transcode-<x>.txt`（行号稳定地址）、`segments-<x>.json`（分段+范围）、`census-<x>.json`（频率普查+别名线索）。

---

## 步骤 2：L1 章节 digest（覆盖全文）

每个处理范围（`segments.json` 的一个 range，≤15 万字）派一个 subagent，只读自己范围的行号区间，输出 `digests/R###.md`（实体+定性+事件+行号+别名线索）。**digest 文件落地 = 该范围完成的唯一信号**。主 agent 不通读全文。

---

## 步骤 3：curation（脚本预填 + Agent 分块审核）

```bash
# 3a. 脚本预填：census → 草稿 TSV（按频次排序、去低频噪音、预填唯一别名与证据行号）
node "<wiki_build_dir>/scripts/curate.mjs" draft <x> --vault "<vault_path>"

# 3b. Agent 分块审核草稿 → 产出 curation-<x>.tsv（见下方硬规则）

# 3c. 脚本分批：校验格式 + 按 # cat= 分组 + 单批超 15 条自动拆分
node "<wiki_build_dir>/scripts/curate.mjs" split <x> --vault "<vault_path>"
```

**批次 TSV 格式**（制表符分隔，每行 5 列）：

```text
# cat=<类别标签>
名字	定性	别名: X/Y/Z	证据行号: N,N,N	页类: entity|concept
```

**Agent 审核职责**：
- 按 `wiki-build/SKILL.md`「建页粒度」判据筛选：删噪音、删背景挂点、保留讨论对象与有引用需求的条目；
- 按主题分组（`# cat=帝系` / `# cat=概念与制度页` 等）；
- 标注 `页类: entity` 或 `页类: concept`，从 `census.aliasHints` / `digests` 认领别名并补代表性证据行号。

**⚠️ 3b 必须分块审核、边审边落盘（防 32k 输出截断与挂死硬规则）**：
草稿动辄数百行，**严禁在单次回复里一次性生成完整 `curation-<x>.tsv`**（会撞输出上限或触发 idle 超时中断）。
- 先通读草稿定下 `# cat=` 分组方案；
- 每块审 **~30–50 行**，审完立即落盘追加到 `curation-<x>.tsv`（组头 `# cat=` 随该组首块写入）；
- 全部写完后核对：有效行数 + 明确删除数 ≈ 草稿行数。

---

## 步骤 4：建页（每批一个 subagent）+ 落盘门禁

每个批次派一个 subagent，读该批 TSV 行 + `transcode-<x>.txt` 取证 → 写 `drafts/<名字>.md`：
- **一个 subagent 只做一批，即读即写**；并发控制在 **≤5–6 个**（防 API 429）；
- `concept` 页写综合论述，`entity` 页写身份+事件+关系；
- 建页时正文中**只能把批次 TSV 里出现的名字包成 `[[ ]]`**（白名单），其余一律纯文本；
- 高频名取证封顶：首现 + 均匀采样，总量 ≤30 条；
- **只有原文逐字引用才加引号**，强调一律用粗体 `**…**`（避免下游 `sweep.mjs` 引文核验被强调语淹没）。

全部批次完成后跑**落盘对账门禁**（硬性，exit 0 才通过，缺页补建后重跑）：

```bash
node "<wiki_build_dir>/scripts/verify-drafts.mjs" <x> --vault "<vault_path>"
```

---

## 步骤 5：安置（确定性，零 LLM）

```bash
# 全量构建（wiki-build）：重写目标目录 INDEX.md
node "<wiki_build_dir>/scripts/place.mjs" <x> --vault "<vault_path>"

# 增量入库（wiki-ingest）：必须加 --append，只追加新条目，严禁抹掉既有条目！
node "<wiki_build_dir>/scripts/place.mjs" <x> --vault "<vault_path>" --append
```

---

## 步骤 6：对比页策划（主 agent 直接创作）

实体/概念页安置完成后，由**主 agent 直接识别横向可比主题**写 `wiki/comparisons/`（不派 subagent——数量少且需全局视野）：
- 数量由知识网络自然决定，有真对比维度（并置、竞争、沿革、对立）且产出新洞察才写，宁缺毋滥；
- 同步更新 `wiki/comparisons/INDEX.md`。

---

## 步骤 7：链接对账（硬性门禁，exit 0 才通过）

```bash
node "<wiki_build_dir>/scripts/linkpass.mjs" --vault "<vault_path>" --batches "<workDir>/batches" --candidates "<workDir>/linkpass-candidates.json"
node "<wiki_build_dir>/scripts/deadcheck.mjs" --vault "<vault_path>"
```

- **自动补链**：上面的批次命令会写入 Wiki。局部交叠的词保留原文。≤3 字中文名或别名前后紧贴汉字时也会跳过，防止把“神经网络”包成 `神经[[网络]]`。若出现前缀误切（如 `[[平面]]向量`），在 `<vault_path>/wiki/.linkpass-compounds.json` 加入 `{"平面": ["向"]}` 并手工修正已写入的错误链接。
- **候选复核**：在当前任务完成并释放锁前，打开 `<workDir>/linkpass-candidates.json`，只复核本次新建或更新页面中的词中保护候选。核对原文，确认在讨论目标页才手工补链，泛用词略过。剩余候选不阻塞门禁。补链后按下列命令只读复查，保留同一批次的别名。跳过 `SKILL.md` 步骤 5 中普通规模的 `linkpass` 命令。

```bash
node "<wiki_build_dir>/scripts/linkpass.mjs" --vault "<vault_path>" --batches "<workDir>/batches" --dry-run --candidates "<workDir>/linkpass-candidates.json"
node "<wiki_build_dir>/scripts/deadcheck.mjs" --vault "<vault_path>"
```

- **deadcheck**：exit 0 才算通过。有死链必须补页（含引文/frontmatter 内的死链，补占位 stub）或改写链接后重跑直至 exit 0。

---

## 步骤 8：引文核验与收尾

```bash
node "<wiki_build_dir>/scripts/sweep.mjs" <x> --vault "<vault_path>"
```

- `sweep.mjs` 将不匹配引文分为 `wikilink` / `blockquote` / `pua` / `real` 四类；**只修 `real` 真错**（写入 `rules.json` 的 `repair.repl` 后跑 `repair.mjs`），其余三类及旁批图片转写文字属预期机械噪音。
- 收尾运行 `index-audit.mjs recount` 与 `index-audit.mjs check` 更新核对根 `wiki/INDEX.md`，写 `log.md` 与 `hot.md`，最后按 SKILL.md 的工作区规则 complete，失败时 release。
