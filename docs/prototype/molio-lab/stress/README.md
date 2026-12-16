# 潮汐项目 · 四组检索对照

本轮只测 Molio CLI 的离线字面检索。八个模拟库相互独立，与 11 点的交接单模型实测分开。每组中的两个版本只改一个条件。情境为人工构造，销售建议由 Codex 参考全库撰写，未做业务盲评。浏览器回放已存的命中记录，不会在用户电脑上检索文件。

## 离线复现

在 docs/prototype/molio-lab 下使用 Node 24。重跑检索需要已构建的 @molio/cli。网页构建和浏览器测试使用 apps/web 的 fflate 和 Playwright Chromium。LAB_HOME 应指向导出的 index.html 文件。以下命令不调用模型。

```sh
node stress/run.mjs --check
node stress/build.mjs --check
node --test stress/study.test.mjs stress/browser.test.mjs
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

若另行开展模型实测，每次仅提供一个独立库的原件和 taskFor 生成的任务，不提供网页、建议稿、文件清单标签或另一组的内容。原件 ZIP 不含答复。复核时分开记载两种条件下的行动、文件路径和原句、日期与适用范围、资料不足时的处理。先检查两边各自的判断，再核对该变化的结论是否变化、该保持的结论是否保持。
