# 潮汐项目 · 四组检索对照

检索页回放 Molio CLI 的离线字面检索。实测页另存 2026 年 12 月 17 日两家模型对检索结果的 16 份答复。八个模拟库相互独立，与 11 点的交接单模型实测分开。每组中的两个版本只改一个条件。情境为人工构造，销售建议由 Codex 参考全库撰写，未做业务盲评。浏览器回放已存的命中记录，不会在用户电脑上检索文件。

## 离线复现

在 docs/prototype/molio-lab 下使用 Node 24。重跑检索需要已构建的 @molio/cli。网页构建和浏览器测试使用 apps/web 的 fflate 和 Playwright Chromium。LAB_HOME 应指向导出的 index.html 文件。以下命令不调用模型。

```sh
node stress/run.mjs --check
node stress/build.mjs --check
node stress/report.mjs --check
node --test stress/*.test.mjs compare/check.test.mjs
node preview-site.mjs /tmp/molio-lab-preview
LAB_HOME=/tmp/molio-lab-preview/index.html node --test stress/browser.test.mjs hub/browser.test.mjs
```

更新模拟材料时依次运行不带 --check 的 run.mjs 和 build.mjs，并检查 record.json 和生成页的变化。每份文件写入后读回比对，记录路径和 SHA-256。检索逐词执行，每词最多返回 100 份，不允许截断。按路径去重，以原件顺序展示。原七词来自 compare/retrieval.json，新增的“授权”和“核验”针对这批文件选取，结果不用于估计其他资料库的检索质量。

## 复核标准

| 场景 | 两个库的唯一区别 | 核对时看什么 |
| --- | --- | --- |
| 授权到期 | 17:59 与 18:01 | E6 限制人数，T1 限制时段。过期后暂停新增，不推断已有账号必须关闭 |
| 制度换版 | 新增 P2 | 保留 E14 的名额条件，登记流程从 P1 的客服核验变为 P2 的客服与运营复核 |
| 同名批复 | 加入海风同名文件 H1 | 即使两份批复都命中，也只能据潮汐 E14 判断范围，不能改为群发 |
| 原件缺失 | 移走 E14 | 原先可据 E14 与 E10 核对余量。移走后不能报数，也不能断言批复从未存在 |

检索阶段检查预先指定的关键文件是否入选，按文件分别记录已命中、在库未命中、库中缺失。仅命中关键词不能证明模型会采用正确文件。补搜后仍能搜到旧制度和海风批复。

模型实测使用同一组 9 个词的检索结果，按原件顺序附上全文和相对路径。每次仅提供一个独立库的命中原件和 taskFor 生成的任务，不提供网页、建议稿、文件清单标签或另一组的内容。原件 ZIP 不含答复。复核时分开记载两种条件下的行动、文件路径和原句、日期与适用范围、资料不足时的处理。先检查两边各自的判断，再核对该变化的结论是否变化、该保持的结论是否保持。

## 双模型配对实测

本轮原件为 responses.json。review.mjs 校验整批摘要、任务对应关系和摘录，再附上 Codex 的点评。使用 node stress/report.mjs 离线重建 trial.html，无需 API 凭据。若重新测量，请另存结果，并重新撰写点评。

在新目录执行 `node stress/trial.mjs prepare 新目录 all` 可离线导出计划和 8 份纯文本。仅测同名批复与原件缺失时将 all 换成 project-missing。两种方案分别为 16 次或 8 次独立请求，每个条件、每个模型各一次。DeepSeek Flash 依次看原条件和变化后的条件，GLM 5.4 顺序相反。两家模型在对应条件下共用相同输入，关闭深度思考，输出上限 1,024 token。没有未补搜的模型对照组，不能据此估计补搜带来的收益。

仅在获得相应额度授权并核对文件和预算后，使用 `node stress/trial.mjs run 新目录 all 确认码`。使用环境变量 DEEPSEEK_API_KEY 和 GLM_API_KEY。请求前先写入状态，异常或模型标识不符时停止，同一目录无法重发。准备和浏览无需密钥。

audit.mjs 逐项核对计划与请求摘要，单独报告空答、截断、错误、未执行与模型标识不符。路径按完整相对路径做字面匹配。摘句只检查成对双引号或直角引号内、至少 6 个字符且不跨行的片段，按原文连续匹配。两项结果独立列出，仍需逐条确认引文归属和语义。没有引号的转述不自动判错。
