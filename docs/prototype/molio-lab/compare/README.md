# 潮汐复审会交接单 · 2026-12-16

小样本对照，输入只含 E1 至 E13 虚构原件。人工预选 7 个词，Molio CLI 离线字面检索取并集，保留原顺序。筛选组去除两份财务文件，未使用会后文件或交接单。每家各读一轮两种输入，顺序相反。未新增模型排名。网页的编辑点评由 Codex 阅读后撰写，原始结果未修订。

在 docs/prototype/molio-lab 目录使用 Node 24。检索复现需要已构建的 @molio/cli，网页测试使用项目的 Playwright Chromium。

```sh
node compare/prepare.mjs --check
node compare/build.mjs --check
node --test compare/check.test.mjs compare/browser.test.mjs
```

只需查原答时打开 compare/responses.json。查看可见文本的 SHA-256、五项复核维度和逐字匹配逻辑可读 build.mjs、protocol.mjs、check.mjs。每次构建均核对原答摘要，旧点评不能自动用于新的答复。正式交付前要由业务负责人确认日期和授权范围。

若另行授权新的一轮，先运行 `node compare/run.mjs prepare 新目录`，逐字检查两份输入和 plan.json。仅 `node compare/run.mjs run 新目录 确认码` 消耗额度，需要配置 DEEPSEEK_API_KEY 与 GLM_API_KEY。输出上限每次 2048 token，共 4 次，输入另计。脚本不会自动读账户配置，网络故障后不重试。历史实验只使用本目录存档，重跑请另存新结果。
