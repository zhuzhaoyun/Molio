# Molio Lab 离线原型

从 [Molio Lab 首页](../../../apps/landing-page/lab/index.html) 进入[企业决策](../../../apps/landing-page/lab/decision.html)、[个人写作](../../../apps/landing-page/lab/writing.html)、[史料研究](../../../apps/landing-page/lab/research.html)或[模型评测](../../../apps/landing-page/lab/models.html#q09)。每份预览直接取自对应实录导出的 Markdown，评测矩阵取自 issue-01.js 的逐题判定。

在本目录运行 `node hub/build.mjs` 更新首页。三期来源记录、稿件或模型快照变化后都需重建。用 `node hub/build.mjs --check` 验证当前产物，用 `node --test hub/browser.test.mjs site.test.mjs writing/browser.test.mjs decision/browser.test.mjs` 检查浏览器交互。导出离线预览时运行 `node preview-site.mjs /path/to/export`，解压 Molio-Lab.zip，从 lab/index.html 进入。原评测链接中的 #q01 至 #q10、#try01 至 #try10、#method 会转向 models.html 并保留位置。矩阵链接在题号后附组号，依次为直接作答、整句检索、拆词检索。

新模型复测请从[评测操作手册](评测操作手册.md)开始。在仓库根目录执行 `pnpm lab replay` 可离线重算两套真实试卷，`pnpm test:lab` 可验证计分、请求保护和官网报告。下文的模拟成绩仅用于原型演示。

直接用浏览器打开 [完整原型](../2026-12-15-molio-lab.html)。这个单文件包含界面、品牌图标、插画与模拟成绩，不需要启动服务。

- 首页「体验项目问答」打开预写的知识库问答。点「加入后续 4 份文件」，再点「E6 决议 02」核对原文，最后点「存入示例库」并打开笔记。示例笔记只在当前页面保留，下载 Markdown 可永久保存。
- 三个场景都能下载独立示例库。解压后在 Molio 打开对应文件夹，向整库提问。知识库中只有原始材料。先完成问答，再把导出的笔记放回该目录，避免答案提前进入上下文。
- 项目问答使用演示展示资料变化、引用与存回笔记的步骤。真实模型结果见下方史料专题。页面下方可进入独立短答评测，企业评测对照卷只替换 E6，切到 E09 可核对历史判断。
- 「模型对比」可选不同模型或同系列版本。分项数字按自身标准列出失分题，题格显示严格通过情况。
- 「能力分析」按领域切换，点击右侧的能力条可以查看对应例题。
- 「版本演进」的松石 1.2、2.0 同分，新增通过和退步各两题。
- 复现只使用实验页「复现题目」给出的提示词。评测方法页提供的下载包包含参考答案。

## 维护

在本目录运行以下命令。浏览器测试需要项目现有的 Playwright 与 Chromium。

```sh
node build.mjs
node --test prototype.test.mjs evidence.test.mjs grounding.test.mjs ../../molio-bench/bench.test.mjs
```

编辑本目录的源文件后重新构建。构建脚本读取 [Molio Bench 试卷](../../molio-bench/README.md)，将人工构造的答卷交给现有评分器，再将判分结果内嵌到离线原型。更新试题后需要同步审校短标题、解析和模拟错答。没有接入模型提供方、用户资料、线上统计或发布服务。

## 史料专题 01　魏徵碑

首页「本期实录」或地址片段 `#study` 打开专题。专题使用实际检索记录，独立于模拟模型分数。网页的图和时间线由选定的事件记录生成，不代表客户端自动提取的效果。

- 数据源为 [JY0284/zizhitongjian](https://github.com/JY0284/zizhitongjian) 的 data.json。输入文件指纹和检索卷号在 chronicle-run.json 中。没有把原书或白话译文打包进原型。
- 在项目根目录构建 @molio/cli 后，回到本目录运行 `node research.mjs /path/to/data.json`。它会校验 Git blob，在系统临时目录另建 Molio 离线库、检索、读回、验证摘句及编年位置，写入 23 篇笔记并重新读取。控制台打印实验库路径。此命令复核已选材料，不会自动重新撰写报告或修改用户原库。
- 运行 `node build.mjs` 重新生成 Lab。可传入一个已有输出目录，另外生成默认打开专题的离线页面、报告与专题 ZIP。正式发布前应独立审校史实和异文。

## 史料检索和同卷实测

- `#study?tab=4` 对照整卷和分段两套本地检索记录。`#study?tab=5` 查看模型直接阅读摘句的实测，点击题号与原句下方的检索入口可回放同一条材料的搜索。模型收到了全部摘句，两个试验相互独立。题号和检索样本号分别编号，靠引文对应。
- `retrieval.mjs` 依赖已构建的 daemon、可用的 SQLite 原生模块、已安装的 Molio 本地向量模型及与原实验一致的输入文件。脚本在系统临时目录另建库，不读取个人知识库。要复核现有记录，运行以下命令。去掉 `--check` 会写入相应的 JSON 文件。

```sh
node retrieval.mjs /path/to/data.json --check
node retrieval.mjs /path/to/data.json --split --check
node --test evidence.test.mjs
```

整卷共 294 个文件，每个文件对应一卷，卷号命中即可确定文件中含有已核对的目标句。分段后共 3,075 个文件，须确认返回文件既来自该卷又含目标句。两次均取前五个文件，同一卷的不同文件不合并。原文短语由已知目标选择，日常问法没有做实体扩展、关键词抽取或模型改写。仅反映选定题目下内置检索函数的效果，不能外推到问答系统。初次记录只保留整卷序列，复跑核对结果一致，记录中缺失的分块覆盖信息可从复跑控制台查看。

`evidence.mjs` 生成试卷、参考判断和最少引文集合。`answers.json` 保存 2026-12-15 两轮共五份 API 返回的可见答卷、实际模型标识、停止原因、时间与用量。两家均使用其官方 Anthropic 兼容接口，在配置的 base 后加 `/v1/messages`，协议版本 `2023-06-01`。每次只发送一个 user 消息，内容为 `prompt` 原文，另指定 `model` 和 `max_tokens`。无系统消息、工具或自动重试。首轮输出上限 4,096，本地超时 120 秒。首轮结束后才决定第二轮上限 16,384、本地超时 300 秒，并增测 GLM 5.4。推理与采样使用各服务默认值，缓存、分词、时延等不可直接等同。未记录费用。

判分规则在首次调用前确定。每题判断正确且引用集合恰好匹配为严格通过。对缺题、格式错误和截断单列状态，缺测不用于推断阅读能力。第 06 题额外引用 S09 属于相关材料，按本卷要求扣严格分，不能称为虚构引用。第 02 题考查未指明告发者与排除特定告发者之间的差异。样本小、未独立复核，不能做版本排名或推断 Molio 增益。网页只回放结果和离线判分，无需凭据，不会重新发起请求。

## 问答对照　GLM 5.4 读库前后

打开 `#study?tab=6`。建议先看第 9 题的三份答案，点「查检索过程」查看本题送入模型的段落，再把含底本与原答的 Markdown 笔记保存到自己的专题库。第 3 题展示候选排序变化，第 8 题展示同卷其他问题带来的资料。这个页面不发起任何在线请求，也不会写入个人知识库。

本次另出 10 道短答题，取材仍为前一专题的 10 个段落，不能当作独立新语料。每个条件一次性发送十题。判断正确、卷号匹配和逐字引文单独校验，允许没有材料的模型凭记忆回答。底本以公开数据的 original 字段为准，个别条目含现代汉语。按汉字匹配时不计标点，不做繁简转换。引文须连续 6 至 32 字且含参考短答案。所有计分仅针对事先选定的底本、段落与短答案，不是对其他版本的学术判断。

1. 直接提问使用相同问卷，不附加资料。
2. 整句检索把问号之前的文字交给 Molio daemon 的 `searchVaultFiles`，混合检索返回 5 卷。脚本按字面重合度选出两段。
3. 拆词检索额外提取问句中连续的双字组合。每个组合在 Molio 全文检索最多取 100 卷，与整句结果合并。使用同一段落排序与预算，不手工指定实体、答案或目标卷。拆词和选段属于实验脚本，未修改正式搜索或客户端问答。

每个段落最多 350 个 UTF-16 代码单元，超长段落窗口步长为 270。对问句去重后的连续一、二、三、四字组合，按段内是否含有依次加 1、12、24、36 分。按分数降序、卷号行号位置升序排列。每组将选中的片段去重，按卷号和位置合并，允许跨题读到材料。资料覆盖数按卷、行和答案检查，直接召回数仅看本题两段。借用别题片段会同时拉高模型核证表现和卷内资料覆盖，逐题独立验证仍有必要。

### 复现和审计

在本目录运行，依赖同上。`--check` 重建两种检索、核对所有片段和送入模型的内容指纹，不会调用云端模型。去掉此参数会写入检索记录。运行时在系统临时目录建立仅包含公开底本的索引。

```sh
node grounding-search.mjs /path/to/data.json --check
node --test grounding.test.mjs
node build.mjs
```

- `corpus.mjs` 校验源文件并分卷。`grounding.mjs` 固定题目、模板与排序规则。`grounding-grade.mjs` 在调用前固定参考答案和评分。`grounding-context.json` 保存检索材料与提示词指纹。`grounding-run.json` 保存参考段落、两轮全部请求的可见答卷与用量。`grounding-result.mjs` 复核指纹并重算分数。
- 页面可以下载每份试卷和 JSON 记录。记录含参考答案，复测时仅将试卷全文作为一条 user 消息发出。使用智谱官方 Anthropic 兼容 Messages 接口，模型 glm-5.4，版本头 2023-06-01，无工具、历史、系统指令或自动重试。两轮同题、同材料，每轮按直接、整句、拆词的顺序各请求一次。首轮首个请求截断后决定补测，两轮有时间重叠。结果分轮展示。
- 首轮默认推理配置，输出上限 16,384 tokens。补测三组均发送 `thinking.type = disabled`，上限 2,048 tokens。服务响应仍带 thinking 类型标记，无法从该标记断言模型实际使用了何种计算模式。仅处理可见答卷。每次超时 300 秒，只报告 API 端到端请求耗时。未核验实际费用。
- 网页展示研究原型，尚未验证未知领域、逐题隔离、重复运行时的表现。检索片段来自原始分卷，人工题库与既有研究成果没有进入检索索引。


## 知识工作研究实录　2026 年 12 月 16 日

第一期进入 lab/research.html，问答实验位于 lab/models.html#q09。研究实录的静态页面由 field 的源文件生成。网页搜索只覆盖原文卡和研究笔记，不向服务发请求。

复核时在本目录使用 Node 24 和已构建的 @molio/cli。底本同上。每次运行 field/run.mjs 会在系统临时目录新建独立实验库并打印路径，不会注册到用户的库。只在刻意更新记录时去掉 --check。脚本验证已选材料与预先写好的解读，不自动生成历史结论。

```sh
node field/run.mjs /path/to/data.json --check
node field/build.mjs --check
node --test field/study.test.mjs site.test.mjs
```

按顺序运行 `node field/build.mjs /path/to/export` 与 `node preview-site.mjs /path/to/export` 会重建官网研究页并导出 Markdown、研究笔记 ZIP、检索记录与带官网精选的离线预览。写回后同一短语命中多个文件，部分由文件名和内部链接造成。不能据此声称检索算法提升或独立证据增加。


## 第二期个人写作实录　2026 年 12 月 16 日

在本目录运行。使用 Node 24、已构建的 @molio/cli 和 apps/web 的依赖。浏览器测试需要 Playwright Chromium。

```sh
node writing/run.mjs --check
node writing/build.mjs --check
node --test writing/study.test.mjs writing/browser.test.mjs
```

也可向 run.mjs 传入第一期导出的魏徵碑研究库.zip。未给 ZIP 时从 field/record.json 和上期生成器复原同样的九篇笔记。两种输入均核对九个 SHA-256。另取 2026-10-24 之前及当天官网文章中正文的 p 段落，按标题、链接、段落生成 Markdown。行号对应生成后的文件。脚本每次在独立临时库运行，结束后清理本次临时目录。复跑核对检索、引文和已写好的稿件，不调用模型重新创作。只有刻意更新实验记录时才去掉 --check。

执行 `node writing/build.mjs /path/to/export` 再运行 `node preview-site.mjs /path/to/export`，导出本期写作库、单篇 Markdown、记录、三期官网预览和模型对照页。写作库只带四份来源摘录、新稿与下一篇选题。浏览器试写只处理用户明确选择的文件或内置摘录，换文件或恢复示例时清空之前的选择和草稿。

## 第三期企业知识库实录　2026 年 12 月 16 日

环境要求同第二期。在本目录执行以下命令。复跑只使用独立临时库，不触及用户库或付费模型。

```sh
node decision/run.mjs --check
node decision/build.mjs --check
node --test decision/study.test.mjs decision/browser.test.mjs
```

`decision/case.mjs` 沿用企业案例 E1 至 E8 的虚构原文，按本期情节增加评审纪要、回访、复测、讨论稿、会议邀请和签字决议。不改旧评测题或答案。四次导入后的原件数是 5、9、13、14。每轮检索后，从原始材料中复核交接单所引文件，落盘后另起进程查回所有版本。命中文件数包括文件名或正文的字面命中，不能视为有效批复数。检索、读写和日期隔离可复跑，决策判断与消息草稿由 Codex 根据给定情节撰写。更新材料或交接单时先运行 `node decision/run.mjs`，检查记录变化再重建网页。

执行 `node decision/build.mjs /path/to/export`，再运行 `node preview-site.mjs /path/to/export`。输出四份按时点截取的纯原件 ZIP、四版交接单、完整复盘库、提示词、检索记录和含三期网页的离线预览。完整复盘库含已写好的结论，不用于盲测。
