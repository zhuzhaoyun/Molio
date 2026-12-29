# E2E 临时数据目录清理

> 对应：仓库清理（无对应 issue）。起因是清理本地 `.doc` 备份时发现系统临时目录里堆着两百多个 E2E 数据目录。

## 背景

`apps/web/playwright.config.ts` 每次运行都用 `mkdtempSync` 在系统临时目录建立 `molio-e2e-daemon-<端口>-XXXXXX` 数据目录（内含测试用的 `app.sqlite`、`config.json` 与 debug 日志）。这是有意的隔离设计——让 E2E 不读写用户真实的 `~/.molio`。

但配置里只有创建、没有清理：跑一次留一个，跑挂的那次也留。2026-11-17 实测，本机 `%TEMP%` 下：

- `molio-e2e-daemon-*`：76 个，98 MB（Playwright daemon 数据目录，最早的 10-06）
- 其余 `molio-e2e-*`：158 个，约 126 MB（各 web/desktop E2E spec 创建的临时 vault/fixture 目录，如 `molio-e2e-graph-*`、`molio-e2e-fixture-vault`）

目录里全是一次性测试数据，删掉不影响任何真实知识库。问题是只增不减，而且这些目录不在仓库里，`git status` 看不见，没人会想起来清。

## 方案

新增 `scripts/clean-e2e-temp.mjs`，并在根 `package.json` 增加入口：

```bash
pnpm clean:e2e                 # 删除超过 7 天的 molio-e2e-* 目录
pnpm clean:e2e -- --days=0     # 全删
pnpm clean:e2e -- --dry-run    # 只列清单
```

行为约定：

- **只匹配 `molio-e2e-` 前缀**，同目录下别人的东西不碰（实测机器上还有 `dsws-dsh-e2e-*` 等其它项目残留，也不清理 `molio-graph-*`、`molio-ctx-*`、`hermes-e2e-backup-*` 等非该前缀目录）。
- **跳过符号链接 / NTFS Junction**：使用 `lstatSync` 判定，避免跟随链接目标。
- **默认保留 7 天**。文件原地修改不会更新父目录时间。脚本逐层检查目录和文件的 `mtimeMs`，任一项在保留期内就保留整个目录。过期目录的年龄按最近一次修改计算，大小在同一次遍历中统计。
- **检查不完整就跳过**。读目录或获取子项状态失败时，跳过整个候选目录并报告原因，继续处理其他目录。扫描和删除之间仍可能有并发写入，建议在 E2E 停止后清理。
- **`--days=0` 仍保留未来时间戳**。只要树中有一项的修改时间晚于清理开始时间，就保留整个目录。
- **跳过个别目录时仍以 0 退出**。汇总会列出检查或删除失败的数量。Windows 上占用或只读可能导致 `EBUSY`/`EPERM` 和部分删除。参数非法或无法读取系统临时目录时以 1 退出。
- **忽略 `--` 透传分隔符**：pnpm 会把 `--` 原样透传（`pnpm clean:e2e -- --dry-run` 收到 `["--", "--dry-run"]`），脚本将其作为分隔符忽略。
- **参数校验**：非法参数（如 `--days=abc`、`--days=`）或重复指定 `--days=` 均报错并以 1 退出，避免把「什么都没做」或「误全删」当成成功。
- 说明：macOS 上个别硬编码 `/tmp/molio-e2e-mw-*` 的 spec 不在 `os.tmpdir()`（`/var/folders/...`）内，本次不改动对应 spec。

## 为什么不做 globalTeardown

两个原因：

1. 跑挂那次的目录是排查材料（trace、debug 日志），自动删会把现场毁掉；
2. Windows 上 daemon 进程可能仍持有 sqlite 句柄，teardown 里的删除大概率失败——把「跑完了」变成「清理报错」，得不偿失。

清理时机交给使用者或未来的定时任务，脚本本身不绑定 Playwright 生命周期。

## 验证

在独立 scratch 目录充当 `TEMP` 的条件下逐项验证（不触碰真实临时目录）：

| 用例 | 结果 |
|---|---|
| 10 天前的目录 + 刚建的目录，默认 7 天 | 前者删除、后者保留 |
| 10 天前的目录，深层笔记刚被原地改写 | 预览和实际清理均保留，笔记过期后可删除 |
| 无法列出深层目录 | 整个候选目录跳过，其他过期目录照常清理 |
| 目录里有指向外部的符号链接或 Junction | 不读取或删除链接目标 |
| 非 `molio-e2e-` 前缀的同级目录 | 未被触碰 |
| `--days=0` | 两者都删除 |
| `--dry-run` | 只打印清单，目录仍在 |
| `--days=abc` | 报错，退出码 1 |
| `pnpm clean:e2e -- --dry-run` | 正常执行（修复了 `--` 透传问题） |

## 范围

只新增清理脚本与一条 npm script，不改动 `apps/web/playwright.config.ts` 的数据目录策略，不引入 `globalTeardown`，不动 CI 工作流。
