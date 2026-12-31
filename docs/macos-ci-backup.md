# PR 和 Release 的备用 Mac

默认使用 GitHub 托管的 macOS 15 ARM64。备用机仅处理 `zhuzhaoyun/Molio` 指定协作者的同仓库 PR 和单独启用的 Release Mac 冒烟测试。正式打包、签名、上传、Windows 和网页 E2E 仍由云端执行。`MOLIO_MAC_BACKUP_USER_ID` 为空时不启用备用机。

## PR 什么时候接手

1. 第一次申请云端 Mac。若 GitHub 明确报告没有分配执行机，且没有开始任何步骤，现有重试工作流再申请一次云端 Mac。
2. 再次出现同样情况时，GitHub 的第二次自动重试保留原必检名称。Ubuntu 仅从 PR 的基线提交加载只读验证程序。它不运行 PR 代码，也不能签发 Mac 测试结果。
3. Mac 登录期间，用户级服务每 90 秒查询一次 GitHub。它独立检查 PR 作者和发起者、是否同一仓库、GitHub 自动重试身份、前两次失败注解、任务步骤、分支和提交。如果一次真实测试已失败、用户取消、PR 来自外部或已经更新，备用机均不接手。
4. 宿主机获取 GitHub 当前合并提交，核对两个父提交。代码以归档形式送入一次性 macOS 15 ARM64 虚拟机，执行和云端一致的构建、测试、桌面资源校验及类型检查。只在虚拟机成功结束且版本仍一致后回报成功。
5. GitHub 验证程序只接受可信账号针对当前 PR 头提交、合并提交、运行编号及尝试次数写入的 GitHub commit status。核验通过才完成原有 macOS 必检。手动重新运行使用 GitHub 托管的 Mac。

## Release 什么时候接手

在仓库变量 `MOLIO_RELEASE_MAC_SMOKE` 设为 `true` 后，由上述账号在 main 手动发版或推送版本标签时，版本预检会记录允许备用测试。仅支持工作流提交和发布源码相同的任务。旧任务、其他分支和改用不同源码提交的任务仍走云端。

1. GitHub 明确报告 Mac 冒烟任务没分到执行机，并且没有执行任何步骤时，先自动重试一次云端 Mac。版本预检和 Windows 冒烟必须成功，打包及上传尚未执行。
2. 连续两次遇到同一分配故障时，第三次由 GitHub Actions 自动重试。Ubuntu 只负责核验。手动重跑仍请求云端 Mac。用户取消、测试失败、正式打包失败都不会自动切换。
3. Mac 服务与云端各自核对前两次记录、触发者、最新发布任务、main 或标签的提交和当前验证步骤。虚拟机离线构建未签名的应用目录，检查向量组件体积、启动应用、验证后台与网页，再用样例知识库建立索引、执行搜索。不会执行发布命令。
4. 验证程序只接受指定账号写入的 `molio/release-mac-smoke/<运行编号>/3/<发布提交>` 结果。收不到结果、检查失败、提交变化或新发版取代旧任务时不放行。云端仍须取得 Mac 才能构建正式安装包。

## 隔离范围

- 宿主机没有注册为公开仓库的 self-hosted runner，不接收任意工作流命令。测试脚本取自已审核并安装到本机的副本。
- 对外通信由宿主机执行。Tart 使用不转发流量的专用数据报套接字。虚拟机没有宿主机目录挂载、剪贴板、外网或内网访问，不接收宿主机环境变量、GitHub 凭证和签名材料。保留虚拟机内的回环网络供测试服务使用。
- 每次从专用模板克隆，限制 4 核和 8 GiB 内存。正常完成、测试失败或超时后仅删除本次创建的随机命名克隆。断电等异常可能遗留克隆，需在专用目录核对，不要执行全局清理。
- 用户登录后由本机 GitHub CLI 访问仓库，要求有读取 Actions、Checks、PR、内容及仓库变量和写入 commit status 的权限。该登录身份和本地安装目录属于信任边界。禁止向虚拟机转发令牌。请勿对外部贡献者开放。
- 离线依赖只从已审核的主分支预热。若 pnpm-lock.yaml 变更或依赖未缓存，检查会失败，必须更新模板或手动重跑云端任务。禁止临时接通虚拟机网络或跳过测试。

## 安装及验收

需要 Apple Silicon、支持来宾系统的 macOS、命令行开发工具、`/opt/homebrew/bin/node` 和已登录的 `/opt/homebrew/bin/gh`。操作只在已审查的安装目录或可信主分支执行。勿在待审 PR 中运行安装脚本。

1. 为当前用户创建权限为 0700 的独立目录，所有 Tart 命令使用相同的专用环境。下载并核验 [Tart](https://github.com/cirruslabs/tart/releases) 的官方签名和校验和后，将 `tart.app` 放在该目录。准备带有 guest agent 的 macOS 15 镜像。首次下载约 24 GiB，需另预留克隆、离线依赖和构建空间。

```sh
export ROOT="$HOME/Library/Application Support/MolioCI"
export TART_HOME="$ROOT/tart" TART_NO_AUTO_PRUNE=1 TART_NO_TELEMETRY=1
TART="$ROOT/tart.app/Contents/MacOS/tart"
"$TART" clone ghcr.io/cirruslabs/macos-sequoia-base@sha256:9221c8e58f8c16d20571fd17ea6ede7655cfb0256a9a5efc947bf81280949738 molio-sequoia
```

2. 用独立空目录、独立 HOME、Node 24 和 pnpm 11.5.0 在可信主分支执行 `pnpm install --frozen-lockfile` 和 `pnpm build`。只打包该目录下的公开工具链、pnpm 缓存、Electron 和 SQLite 预构建包。切勿打包日常用户的 HOME、登录配置、项目源文件或已有 Git 缓存。将离线归档传入 `vm.py --prepare` 创建 `molio-ci-15` 模板。可选地在 `$ROOT/baseline.git` 放置只包含公开主分支基线、具有 main 引用的裸仓库，减少重复下载。
归档根目录需要包含 kit/node/bin/node 及 kit/bin/pnpm。后者可用指向 ../pnpm/bin/pnpm.cjs 的相对链接。下面的示例只读取专门预热的空白用户目录 KIT_HOME，pnpm 的 PNPM_HOME 要设为该目录内的 pnpm。确认 SQLite 的 Node 和 Electron 两个预构建包都已缓存，且工具链与系统架构匹配。仅使用独立环境中 pnpm 成功验证当前主分支锁文件后生成的原始校验缓存，不修改凭据或校验记录。在该主分支源码根目录运行下面的打包命令。

```sh
test -n "$KIT_HOME" && test "$KIT_HOME" != "$HOME" && test -x "$KIT_HOME/kit/bin/pnpm" || exit 1
umask 077
test -s "$KIT_HOME/Library/Caches/pnpm/lockfile-verified.jsonl" || exit 1
shasum -a 256 pnpm-lock.yaml > "$KIT_HOME/kit/pnpm-lock.sha256"
COPYFILE_DISABLE=1 tar -cf "$KIT_TAR" -C "$KIT_HOME" kit pnpm/store/v11/files \
  pnpm/store/v11/index.db Library/Caches/pnpm/v11 Library/Caches/pnpm/lockfile-verified.jsonl \
  Library/Caches/electron .npm/_prebuilds
```

3. 从可信副本执行下列命令。安装程序先对指定完整提交执行一次真实离线构建，失败时不启动服务。安装会创建 `~/Library/LaunchAgents/io.molio.mac-backup.plist` 和 `$ROOT/worker`。它不会自动更新宿主脚本。

```sh
python3 -IB scripts/mac-backup/vm.py --prepare "$KIT_TAR"
python3 -IB scripts/mac-backup/install.py "$TRUSTED_COMMIT"
launchctl print "gui/$(id -u)/io.molio.mac-backup"
```

4. 确认服务正常、主分支已包含验证脚本，且本地脚本与可信版本一致后，才将 GitHub Actions 仓库变量 `MOLIO_MAC_BACKUP_USER_ID` 设为安装时显示的数值账号 ID。该变量只保存账号 ID。不要把访问令牌放入变量或启动文件。每个仓库只启用一台备用机。

## 启用 Release 冒烟

先在本机更新并核对已审核的 `worker` 副本，保留旧版以便回退。原有用户级服务会在下一次轮询时读取新版，无需新增常驻服务。使用独立的 `$ROOT/release-model` 目录，仅放置公开的 [Xenova/bge-small-zh-v1.5 固定版本](https://huggingface.co/Xenova/bge-small-zh-v1.5/tree/75c43b069aac4d136ba6bc1122f995fedcfd2781) 的 `config.json`、`tokenizer_config.json`、`tokenizer.json`、`onnx/model_quantized.onnx`。每次生成临时归档时，宿主脚本逐文件校验 SHA-256。模型或锁文件变化时先审核并更新离线依赖。

在可信副本执行下列验收，确认应用和向量检索通过后才开启仓库变量 `MOLIO_RELEASE_MAC_SMOKE=true`。置为 `false` 可单独停用 Release 备用流程，不影响 PR。

```sh
python3 -IB "$ROOT/worker/vm.py" --commit "$TRUSTED_COMMIT" --release-smoke
```

这条命令不会回传结果。也可用 `--test-archive "$TEST_TAR"` 替代 `--commit "$TRUSTED_COMMIT"` 做离线检查。排障时查看 `Verify isolated macOS smoke` 和本机 `$ROOT/logs/<运行编号>-<发布提交>.log`。

## 排障和停用

模板预热完成后，可在可信源码目录用 `git archive -o "$TEST_TAR" "$TRUSTED_COMMIT"` 和 `python3 -IB scripts/mac-backup/vm.py --test-archive "$TEST_TAR"` 在干净克隆里复查。这个命令不回写 GitHub。请用 `"$TART" list` 核对虚拟机状态。若更新模板，先停用，再保留一份回退副本并核验新模板。

查看 Actions 中的 `Verify isolated macOS result` 和对应的 commit status。它们使用运行编号和合并提交关联。详细输出只在本机 `$ROOT/logs/<run>-<merge>.log` 保存，单次上限 8 MiB，目录达到 64 MiB 后停止接新任务并需要归档。GitHub 只接收固定的状态说明。

若 Mac 休眠、离线或没有合格的本地服务，验证程序约 4 分钟未见接单记录便失败。接单后也有超时限制，未收到成功记录不会放行。可在机器恢复后手动重跑云端 macOS 检查。

停用时先清空仓库变量，等当前任务结束，再运行以下命令卸载当前用户服务。若永久停用，将对应 plist 移出 LaunchAgents，避免下次登录时启动。保留日志和模板以便核对。

```sh
launchctl bootout "gui/$(id -u)/io.molio.mac-backup"
```
