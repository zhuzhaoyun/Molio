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
- **默认保留 7 天**：刚跑完的目录保留，方便回头查 debug 日志。过期判定取目录顶层与其直接子项 `mtimeMs` 的最大值：Windows NTFS 与 POSIX 的目录 `mtimeMs` 均只反映直接子项增删/重命名，不反映子文件原地修改；检查直接子项可降低误删活跃目录的风险，但更深层子目录内容变更仍无法覆盖。使用 `--days=0` 或极小值前，请确认无正在运行的 E2E 进程（尤其是固定名复用目录 `molio-e2e-fixture-vault`）。
- **`--days=0` 对未来时间戳目录的保留行为**：脚本按 `(now - latestMtimeMs) / DAY_MS < keepDays` 判定保留，因此即使传入 `--days=0`，`mtimeMs` 晚于当前时间的目录仍会被保留。
- **跳过占用或无权限目录时不改变退出码，仍以 0 退出；非法参数或无法读取临时目录时以 1 退出**。Windows 上 daemon 尚未释放文件句柄时删除会 `EBUSY`/`EPERM`（提示可能占用/只读，且可能已部分删除），`EACCES` 提示权限不足，汇总输出为「跳过 N 个（未删完或无权限）」。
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
| 非 `molio-e2e-` 前缀的同级目录 | 未被触碰 |
| `--days=0` | 两者都删除 |
| `--dry-run` | 只打印清单，目录仍在 |
| `--days=abc` | 报错，退出码 1 |
| `pnpm clean:e2e -- --dry-run` | 正常执行（修复了 `--` 透传问题） |

## 范围

只新增清理脚本与一条 npm script，不改动 `apps/web/playwright.config.ts` 的数据目录策略，不引入 `globalTeardown`，不动 CI 工作流。
