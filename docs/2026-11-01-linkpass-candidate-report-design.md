# linkpass 漏链候选上报 + 构建内漏链复核 —— 设计说明

> 日期：2026-11-01（2026-12-20 对齐 wiki-* `2.8.1` 精简结构）。对应 wiki-* 五件套 2.8.1。前置文档：`2026-09-16-linkpass-cjk-guard-design.md`（词中保护与坏尾巴清理）。

## 问题

词中保护（≤3 字中文名前后皆汉字则跳过）解决了"切错词"，但跳过的是该名字在本页的**唯一链接机会**——跳过的出现里混着真漏链：专名被当作讨论对象时（「以某人为案例」「他提到某人推崇」），前后也都是汉字，机械规则分不出「词中片段」和「实质提及」。

「这里指不指那个页面」是语义问题。分词器、检索打分等无语义工具都答不了；让机械脚本追求零漏链，只会在错链和漏链之间反复权衡。因此按能力分工：

- **机械层（linkpass）**：保证不切错词（已有），并把"看不懂所以跳过"的出现**如实上报**，不隐瞒、不自行裁决；
- **语义层（构建 agent 为主，巡检 agent 兜底）**：构建时拿候选清单按上下文终审——该链的直接补上，不该链的略过；老库由 wiki-lint 巡检兜底。

## linkpass 侧：候选上报

- 运行报告的 stderr 元数据新增 `cjkGuardSkipped`：本次运行被词中保护跳过的首次出现条数（含 vault 自报 `.linkpass-compounds.json` 命中的）。不加任何开关也始终统计。
- 新参数 `--candidates <file>`：把完整候选清单写成 JSON（自动建父目录，**`--dry-run` 下也导出**——这是主要用法：不改任何页面就能拿到复核输入）。

```json
{
  "cjkGuardSkipped": 1,
  "candidates": [
    { "file": "wiki/concepts/读书笔记.md", "surface": "心理", "target": "心理", "context": "…前 30 字 心理 后 30 字…" }
  ]
}
```

- 每条候选 = 某页某名字的首次出现被跳过（即"此页不会为此名建链"），`context` 为出现点前后各 30 字（换行折叠为空格，**不越过 frontmatter 边界**——那几行不是正文，只会给复核者添噪音），供复核时不必逐个打开文件。
- **长名覆盖的不上报**：复用既有 `inLongerName` 规则过滤（含本页自名或位置上被更长名字覆盖，如 宝玉 在 贾宝玉 里）。候选判定排在「属于更长名字」判定之后，否则每个提及长实体的页面都会给复核者报一条幽灵候选。
- **空 Wiki 一致性**：无页面早退时同样输出 `cjkGuardSkipped: 0`，若传了 `--candidates` 则写出空候选文件 `{ "cjkGuardSkipped": 0, "candidates": [] }`。
- **候选不是错误**：重跑会稳定报出同一批候选（跳过处不被改动，幂等性不变）。清单不需要清零，以复核结论为准。
- 只上报 CJK 词中保护跳过。英文单词内部、保护区（已有链接/引文/代码块等）内的出现不属于"待复核的潜在好链接"，不上报。

## 何时复核：构建内为主，巡检兜底

- **构建内（主战场，硬性）**：`wiki-build` 步骤 5（普通规模导出到 `<vault_path>/.molio/wiki-build/linkpass-candidates.json`）或超长管线 `references/large-source.md` 步骤 7（导出到 `<workDir>/linkpass-candidates.json`，完成后步骤 5 勿再重复运行不带 `--batches` 的 `linkpass`），构建结束前主 agent 复核**本次构建涉及的页面**的条目——确认在讨论目标页面就手工补链，泛用词略过；复核后重跑 linkpass → deadcheck。剩余未补候选不阻塞构建，汇报里写明复核数与补链数。
- **巡检兜底（wiki-lint）**：`wiki-lint` 标准检查步骤第 2 步子命令 `# 5)` 使用独立文件名 `<vault_path>/.molio/wiki-build/lint-linkpass-candidates.json`（避免覆盖构建期尚未复核完的清单），用 `--dry-run --candidates` 导出全库清单，复核老页面和历史构建留下的条目；lint 只出「建议补链」，不直接改页面正文。
- **`#492` 存储清理兼容**：`.molio/wiki-build/linkpass-candidates.json` 与 `lint-linkpass-candidates.json` 为可覆写单文件报告，不会被 `#492` 误删或阻塞清理，但会被 `scanLegacy` 计入 `retained`；`<workDir>/linkpass-candidates.json` 不经 `capture` 登记、不会被误删或计入 `retained`，会随 job 目录保留。

这样新产生的漏链在构建当场处理完，不会攒到下一次巡检；lint 负责长期积压。

`wiki-build` 步骤 5 与 `references/large-source.md` 步骤 7 同步注明：候选交主 agent 在构建内复核，不要为了零漏链在对账步骤乱补；多源文件连续构建时留到最后一次统一复核。

## 刻意不做的

- **不引入分词/检索库做自动裁决**：实验表明泛用词（技术、学习类）占分歧的大多数，自动放行会造成链接洪水；用户词典抬词频还会制造假切分。分词至多是候选生成器，终审必须是看得懂上下文的 agent。
- **不做"不自动建链名单"机制**：复核结论目前只落在 lint 报告里；若日后同一批泛用词反复占用复核精力，再考虑把结论持久化为 vault 侧名单。

## 测试

`apps/daemon/test/tools/wiki-build-link-reconcile.test.ts` 新增「CJK-guard candidate reporting」十条：

1. `--dry-run --candidates`：元数据计数正确、导出文件内容（file/surface/target/context）正确、页面逐字节未动；
2. 不带 `--candidates`：计数仍在、stdout 有提示、不落导出文件；
3. `--no-cjk-guard`：恢复包裹、候选计数为 0；
4. 短名被更长名字覆盖并建链（宝玉 / 贾宝玉）时不再上报幽灵候选；
5. vault 自报 `.linkpass-compounds.json` 命中的前缀误切（心理学）计入候选；
6. 候选 `context` 从正文起，不含 frontmatter；
7. 空 Wiki 早退时同样输出 `cjkGuardSkipped: 0` 并写出空候选文件；
8. `context` 折叠 CRLF 换行时不残留 `\r`；
9. `--candidates` 缺少路径参数时返回退出码 2；
10. `--candidates --dry-run` 返回退出码 2，且不改写页面、不创建 `--dry-run` 文件。
