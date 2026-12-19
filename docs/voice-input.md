# Molio 桌面端语音输入 · 内测说明

本地离线听写，当前覆盖对话首页、全屏会话、知识库问答面板。Web 和 NAS 暂无语音入口。Windows x64 和 macOS arm64 是打包目标。当前已在 Apple Silicon 上完成自动化验证，Windows 真机、真实麦克风授权与真人听写质量仍待验证。

## 使用

1. 点击发送键左侧的麦克风。首次确认后，应用从安装包中读取词表和语音检测模型，再下载约 239 MB 的识别模型。三份文件合计约 242 MB。可以暂停、继续或转入后台。下载完毕仍需再次点击麦克风。
2. 允许访问麦克风，看到计时后开始说话。再次点击麦克风或「完成」即可转写。每段最长 30 秒，最后 5 秒有提醒。按 Esc 或右侧的「×」丢弃本段。
3. 校对文字后手动发送，也可以继续口述下一段。听写期间若编辑了草稿或移动了选区，转写结果会单独显示，点击「插入」才写入。切换会话或关闭面板会中止当前听写。
4. 右键点击麦克风或打开「设置 → 通用 → 离线语音模型」可管理模型。下载时须先暂停，再点「删除」并二次确认。清理会移除本机的模型和续传文件，所有共用该目录的版本都要重新下载。

语音采集和识别只使用内存，不把录音写进知识库或上传给转写服务。确认发送后，文本和所选引用按已有聊天逻辑交给用户选择的 AI。模型下载需要联网，模型就绪后听写无需联网。AI 对话本身仍取决于用户的运行时配置。

## 发送前校对

首次使用显示 Beta 提示。原始识别结果进入草稿后，部分同音词和产品名可能出现[本机校对建议](../apps/web/src/components/voiceSuggestions.ts)。每次点选只改本段听写里对应的一处。按 Esc、关闭建议、直接编辑或开始下一段听写都会收起旧建议。手动输入的文字和已有草稿不参与匹配。语音识别和校对都不触发发送。

例如“根据会议纪要列出代办事项”可能提示“代办事项 → 待办事项”。没有建议时仍应核对人名、技术名词、数量和否定词。规则覆盖有限，详见[本地评测及试用验收表](voice-input-evaluation.md)。

## 中断与恢复

| 操作 | 预期结果 |
|---|---|
| 下载中点「后台下载」或按 Esc | 进度卡收起，麦克风角标显示进度。点击麦克风重新展开，完成后轻提示，不启动录音 |
| 收起对话、切标签或隐藏 Mac 窗口 | 下载继续。重新打开问答面板时显示当前状态，也可到通用设置查看 |
| 下载中完全退出应用 | 重启后自动恢复已确认且仍在下载的任务。首次安装和旧版遗留的临时文件不自动联网 |
| 点「暂停」后退出 | 重启仍暂停，点击「继续下载」才会请求文件。支持断点的源会接着已落盘的字节下载，忽略 Range 的源会重新下载当前文件 |
| 断网、磁盘空间不足、文件损坏 | 状态卡显示失败原因。网络无数据 30 秒后尝试备用源，全部失败后等待手动重试，损坏文件不会进入识别流程 |
| 录音过程中按 Esc | 立即丢弃本次录音，保留草稿。不要把下载状态的 Esc 和录音状态的 Esc 混淆 |

## 波形验收

在相同设备上依次试安静停顿、轻声起句、连续讲话、单次敲击和风扇背景音。观察起音、停顿时的回落以及轻声文字是否完整。系统开启“减少动态效果”时使用音量条。每 16 毫秒计算一次显示音量，连续两帧达到阈值后起波，稳定说话时每 32 毫秒绘一根柱，约 192 毫秒无活动后清空历史。音频处理窗口不包含麦克风和屏幕延迟。显示侧滤波、均方根和自适应门限只控制波形，不改写送给转写模型的音频。附近人声、音乐和强噪声仍可能触发波形。

## 多句听写验收

在同一次录音里轻声说“请帮我总结昨天的会议内容”，停一秒后用正常音量说“第一件事是整理用户反馈”，再停一秒说“第二件事是检查项目进度”。点「完成」，检查三句是否按顺序写入、开头有无遗漏或重复。再试连续朗读、有意重复同一句、先保持安静再说话，检查有没有丢句或凭空增加文字。

## 实现与分发

- [输入框](../apps/web/src/components/ChatComposer.tsx)通过[语音钩子](../apps/web/src/components/useVoiceInput.tsx)管理选区、录音、取消和校对。Chromium 把音频转换为 16 kHz 单声道，[AudioWorklet](../apps/web/public/voice-capture.js)生成 PCM16，最多 960,000 字节。
- 桌面首版使用 [Electron IPC](../apps/desktop/src/voice/ipc.js)。仅受信任的应用主框架可调用，单窗口占用，一次授权任务只能提交一次。没有新增 daemon HTTP 路由，也不会静默切换至云端。
- [独立子进程](../apps/desktop/src/voice/engine.js)用 Silero VAD 判断是否有人声，在明显停顿处将原始录音分段，交给 SenseVoiceSmall int8 按顺序识别。首次检出人声较晚时，会检查前面是否还有轻声和停顿。单段返回空结果时会重试整段录音。超时 15 秒，闲置 60 秒后退出。启动失败不应影响键盘输入或向量检索。
- [打包脚本](../apps/desktop/scripts/prepare-resources.mjs)把 worker、sherpa-onnx-node 1.13.8 和当前平台原生包放在 `Resources/voice/`（Windows 为 `resources/voice/`），与向量检索的动态库分开。第三方声明在 [voice-licenses](../apps/desktop/voice-licenses/NOTICE.txt)。
- [模型清单及 SHA-256](../apps/desktop/src/voice/models.js)固定三份文件。主模型优先从 [Molio 阿里云 OSS](https://molio-releases.oss-cn-guangzhou.aliyuncs.com/models/voice/sensevoice-20240717-v1/model.int8.onnx) 下载，失败后依次尝试 HF Mirror 和 Hugging Face。词表和 Silero VAD 优先使用安装包内的文件，缺失或校验失败才尝试原下载源。下载使用 Electron 的系统代理设置。旧版下载失败的用户升级后可直接点「重试」，无需先删除。
- 内网可把校验一致的 `tokens.txt`、`silero_vad.onnx` 和 `model.int8.onnx` 放到用户主目录的 `.molio/models/voice/sensevoice-20240717-v1/`，无需调整知识库位置。

## 自动验证

在仓库根目录运行以下命令。Web E2E 使用独立数据目录和空闲端口。桌面测试在资源构建后会额外验证当前平台的原生依赖。

```sh
pnpm build:desktop
pnpm --filter @molio/desktop test
pnpm --filter @molio/web exec playwright test e2e/composer-voice.spec.ts
pnpm --filter @molio/web exec playwright test
```

### 带真实模型的测试

在测试目录中放置模型清单内三个文件，并从 [sherpa-onnx 官方模型包](https://github.com/k2-fsa/sherpa-onnx/releases/download/asr-models/sherpa-onnx-sense-voice-zh-en-ja-ko-yue-int8-2024-07-17.tar.bz2) 中取出 `test_wavs/zh.wav`，保留此相对路径。VAD 使用清单中固定的 Silero 5.1.2。测试脚本只读取公开样音。

```sh
export MOLIO_TEST_VOICE_DIR=/absolute/path/to/voice-fixtures
export MOLIO_TEST_VOICE_ENTRY="$PWD/apps/desktop/resources/voice/worker.cjs"
node --test apps/desktop/test/voice/*.test.js
pnpm --filter @molio/desktop exec electron scripts/voice-smoke.mjs
```

```powershell
$env:MOLIO_TEST_VOICE_DIR = "C:\voice-fixtures"
$env:MOLIO_TEST_VOICE_ENTRY = (Resolve-Path "apps/desktop/resources/voice/worker.cjs").Path
node --test "apps/desktop/test/voice/*.test.js"
pnpm --filter @molio/desktop exec electron scripts/voice-smoke.mjs
```

若要验证最终安装包中的 worker，把 `MOLIO_TEST_VOICE_ENTRY` 指向包内对应文件。[Electron 冒烟脚本](../apps/desktop/scripts/voice-smoke.mjs)用模拟设备验证 Chromium 许可回调，随后将公开普通话样音经 Web Audio、AudioWorklet、preload、IPC 和子进程转成文本。它不会访问真实麦克风，不能替代系统授权测试。

## 2026-12-16 验证记录与发布前检查

- macOS arm64，Electron 40.10.2，打包目录、临时签名、原生模块和模拟录音链路已验证。国内镜像曾返回 502，备用源实际下载成功，三个文件校验通过。纯静音和合成低幅背景噪声样本未插入文字。
- 用 macOS Tingting 合成 10 条简短问句做探索性检查，普通问句、日期和金额共 7 条保留原意。3 条专名出现「墨流 → 末流」「Codex → codeux」「Molio → mo里o」。合成器发音也会影响结果，不能据此计算真人识别准确率。校对前不自动发送，不做全局同音字替换。
- Windows x64 已核对锁文件、原生包校验值与 DLL 清单。发布前须在 Windows 和 Mac 实包分别验证首次授权、拒绝后恢复、麦克风断开、30 秒自动结束、离线多次追加、空闲释放、并发检索和键盘回退。关注 Windows 低内存机型。
- 建议至少 5 人各口述 20 条真实问题，分别记录原句、输出、是否需修改语义和专名错误。单独评估静音、环境音、中英混说及延迟。首轮目标为短问句无需改语义即可发送的比例至少 85%，10 秒录音从停止到文字出现热 P95 在 1 秒内。以上目标尚未通过真实设备和真人样本验收。
