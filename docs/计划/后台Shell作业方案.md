# Agent 后台 Shell 作业实施方案

> 2026-12-30 修订，**M1 受控试用验收通过，M2 已实现并完成 g74/h85/j96 复审与 K1 修复，继续默认关闭**。见[第 9 节的复验结果与待验范围](#9-m1-修复清单与复验)、[当前队列](全局架构.md#5-路线与未完成队列)和[工具系统](../模块/工具系统.md#后台-shell-受控试用)。完整桌面手测、IM3 双实例与切号、Linux arm64/麒麟 V10、发行包及付费模型收益复测仍待完成。

## 0. 先验证是否值得做

用户要能在测试运行时继续工作，也要能停掉本次启动的开发服务、用原端口重启并确认看到新页面。按[服务启停实验的结论](../../evals/reports/2026-12-28_service-lifecycle/summary.md#待验证的改进)分步决策。

| 顺序 | 要回答的问题 | 怎样决定下一步 |
| --- | --- | --- |
| 先做提示对照 | 保持现有 Bash，只提醒模型记录服务身份、核对归属、等待退出并检查新响应，能否消除重复启动和端口冲突？ | 若提示已经解决问题，且没有独立的跨回合需求，保留提示即可。若仍有无法追踪的后代，或已确认需要跨回合运行构建、测试和服务，再做 M0。 |
| M0 验证托管 | 仅用随包 Node 和系统能力，能否准确停止本次作业、释放端口并保住同名服务？ | 先跑真实进程夹具。不能可靠管理的路径暂不开放，按第 4 节判断是否值得追加验证。 |
| 验证最小功能 | 受控会话只用内存记录、显式启动、查看、停止和完成通知，能否比提示组更好地完成任务？ | 守住权限和清理边界、验证实际收益后，再做日志落盘、重启回查和完整界面。收益不稳则简化或回退。 |

**首版范围**限于受信桌面主会话。独立版和 IM3 共用 Host，显式启动的作业可以跨回合运行。「停止回复」保留已登记的作业，「停止作业」单独终止选中项。沿用前台超时终止语义，不自动转后台。只用管道，命令 stdin 为 EOF，不建设 PTY 或接管旧进程。

## 1. 实施前的基线与问题证据

| 已核实的事实 | 对实施的影响 |
| --- | --- |
| [Cogent Bash](../../src/host/runtime/bash-execution.ts#L14-L38) 在 Windows 用独占文件传输 ≥4 KiB 命令。[启动钩子](../../src/host/runtime/bash-execution.ts#L68-L107) 剥离 Bash 启动变量并调整 PATH。pi 的 [getShellEnv](../../reference/pi/packages/coding-agent/src/utils/shell.ts#L244-L255) 先复制进程环境。 | 当前前台未使用 [subprocessEnvironment](../../src/node/subprocess-environment.ts#L2-L16)。后台单独过滤，前台环境兼容性另案处理。 |
| [主子会话](../../src/host/kernel/pi-session-factory.ts#L508-L519) 共同装配 Bash。[审批入口](../../src/host/runtime/session/interaction-broker.ts#L262-L331) 对缺失静态元数据的普通工具按 `read` 兜底。 | 工具声明和执行都要限制调用来源，明确登记停止权限。 |
| [副本回收器](../../src/host/runtime/artifact-retention.ts#L52-L60) 不会清理新增的作业日志。[合成回合入口](../../src/host/runtime/session/run-coordinator.ts#L365-L376) 的来源目前固定为子智能体。 | 作业服务管理日志。只扩展 Shell 所需的来源和投递入口，保留既有的子会话队列。 |
| [Linux 服务启停对照](../../evals/reports/2026-12-28_service-lifecycle/summary.md#固定工具调用) 中，只停启动器后旧服务仍可用。两个有后台工具的客户端返回停止回执后，首次探测仍读到旧服务。 | 固定调用验证了停止请求与实际退出的差异。验收须检查进程、端口和新实例响应。 |

**Windows 局部复核**使用两种 Node 版本。在 Node 24.23.0 的测试进程中注入虚构变量 `COGENT_REVIEW_FAKE_API_KEY`，现有 Bash 可见，白名单函数将其过滤。通过现有 Bash 派生独立进程时，命令已返回 0，后代仍可存活。

再用[随包 Node 22.23.5](../../scripts/toolchain.lock.json#L3-L4) 启动一个短暂运行的启动器。启动器派生一个 1.4 秒后自行退出的 Node 进程，设 `stdio: 'ignore'`，打印 PID、调用 `unref()` 后退出。120 ms 后检查该 PID，本机 `detached: false` 组已退出，`true` 组仍存活，稍后两者均已退出。这验证了启动器退出后独立子进程仍可能存活，尚未测试后台作业的主动停止、Host 强杀或 Linux 回收。

## 2. 主流实现对照与取舍

2026-12-30 实读。主要对照本地的 [DeepSeek Harness（MIT）](../../reference/deepseek-harness/LICENSE)、[ZCode（Apache-2.0）](../../reference/zcode/LICENSE) 和 [T3 Code（MIT）](../../reference/t3code/LICENSE)。pi、DeepSeek Harness、ZCode 和 Pi-meme 的版本见 [reference.lock.json](../../reference.lock.json)。T3 Code 未列入该钉板，单独记录本地检出的 [fd46a5b5e356](https://github.com/pingdotgg/t3code/tree/fd46a5b5e356e32854e5e9e2affa10b0f0351f5f)。下列源码和上游测试只作为设计证据，未运行这些产品的整套测试。

### 2.1 作业生命周期的主参考与局部借鉴

按[多仓调研与方案取舍](../约定.md#多仓调研与方案取舍)，本模块以 **DeepSeek Harness** 为主参考。它用同一份作业记录串起启动登记、取消交接、等待和完成通知，适合 Cogent 由 Host 跨回合管理进程的目标。

| 问题 | DeepSeek Harness `841f76d3c519` | ZCode `a4b4445141eb` | T3 Code `fd46a5b5e356` |
| --- | --- | --- | --- |
| 谁持有后台作业 | [先查配额再登记](../../reference/deepseek-harness/packages/jobs/jobs-local/src/index.ts#L218-L295)。启用自动转后台时，[显式后台与前台等待](../../reference/deepseek-harness/packages/shell/tool-bash/src/index.ts#L544-L566)共用注册表，前台[等待到期后返回作业 ID](../../reference/deepseek-harness/packages/shell/tool-bash/src/index.ts#L383-L399)。 | [执行端口](../../reference/zcode/apps/zcode-cli/packages/core/src/tool/handlers/bash.ts#L209-L245) 区分显式、到时转后台和前台。[资格判断](../../reference/zcode/apps/zcode-cli/packages/core/src/tool/handlers/bash-background-policy.ts#L3-L9) 排除首词为 `sleep` 的命令。 | [Codex 适配器](../../reference/t3code/apps/server/src/orchestration-v2/Adapters/CodexAdapter.ts#L3688-L3719) 在回合结束时查询提供方的活跃终端，校正缺失完成事件的命令。实际进程由提供方管理。 |
| 如何查看输出 | [作业尾缓冲](../../reference/deepseek-harness/packages/jobs/jobs-local/src/index.ts#L35-L41)在运行时保留 256 KiB，结束后保留 16 KiB。[底层按字节读取](../../reference/deepseek-harness/packages/subprocess/subprocess-local/src/output.ts#L253-L272) 标明缺口，模型层 [job_output](../../reference/deepseek-harness/packages/jobs/tool-jobs/src/index.ts#L488-L530) 可等待并被新输入抢断。 | [TaskOutput 已标废弃](../../reference/zcode/apps/zcode-cli/packages/contracts/src/tools/task-output.ts#L12-L16)，引导按路径读取。[文件句柄直接交给子进程](../../reference/zcode/apps/zcode-cli/packages/adapters/src/exec/node-execution-adapter-run.ts#L320-L324)，[Windows 使用可写句柄](../../reference/zcode/apps/zcode-cli/packages/adapters/src/exec/bash-file-output.ts#L32-L45) 解决 MSYS 对只追加句柄的兼容问题。 | [输出面板](../../reference/t3code/apps/web/src/components/chat/CommandOutputPanel.tsx#L33-L51) 挂载期间按线程和命令订阅。[CommandOutputHub](../../reference/t3code/apps/server/src/orchestration-v2/CommandOutputHub.ts#L31-L51) 绕开常规编排事件，合并增量，慢订阅者改收最新尾部。 |
| 停止后如何确认 | [取消先进入 stopping](../../reference/deepseek-harness/packages/jobs/jobs-local/src/index.ts#L500-L509)，回执为 `requested`。[Windows 先入 Job 再恢复线程](../../reference/deepseek-harness/packages/subprocess/win32-process/src/process.ts#L498-L517)，Linux [向整个 scope 发信号](../../reference/deepseek-harness/packages/subprocess/subprocess-local/src/linux-scope.ts#L313-L346) 并[查询活态](../../reference/deepseek-harness/packages/subprocess/subprocess-local/src/linux-scope.ts#L448-L479)。 | [TaskStop](../../reference/zcode/apps/zcode-cli/packages/core/src/tool/handlers/task-stop.ts#L50-L106) 标明模型发起、限制在会话内、免审。[CLI 的 Bash 适配器](../../reference/zcode/apps/zcode-cli/packages/adapters/src/exec/node-execution-adapter-process.ts#L173-L225) 在 Windows 用 `taskkill /T /F`，POSIX 分两阶段查后代。另一个[服务层终止器](../../reference/zcode/packages/services/src/process/processTreeTerminator.ts#L184-L211)才有创建时间复核。 | [终止返回未确认时](../../reference/t3code/apps/server/src/orchestration-v2/Adapters/CodexAdapter.ts#L3645-L3686) 按线程分页复查，目标仍在就报错。[适配器测试](../../reference/t3code/apps/server/src/orchestration-v2/Adapters/CodexAdapter.test.ts#L5458-L5527) 覆盖仍运行、已卸载等结果。 |
| 完成后何时通知 | [结算分发](../../reference/deepseek-harness/packages/jobs/tool-jobs/src/index.ts#L372-L431) 跳过会话清理、模型已停及等待者已收取的事件。[主动读取](../../reference/deepseek-harness/packages/jobs/tool-jobs/src/index.ts#L526-L535)会撤回未投递通知。 | [本地命令通知](../../reference/zcode/apps/zcode-cli/packages/core/src/runtime-task/notification.ts#L129-L142) 转义并携带任务 ID、状态、摘要与输出文件引用。 | [主线程命令](../../reference/t3code/apps/server/src/orchestration-v2/Adapters/CodexAdapter.ts#L5155-L5158) 在有续跑能力时标记完成唤醒。[用例](../../reference/t3code/apps/server/src/orchestration-v2/Adapters/CodexAdapter.test.ts#L5171-L5330)覆盖只唤醒一次、用户点停只抑制目标命令。 |

ZCode 提供区分停止来源的例子，T3 Code 提供按需查看日志和核实终态的交互参考。Cogent 用可见页定时读取代替增量推送，进程归属由 Host 核验。首版沿用 Cogent 的审批与显式超时规则，舍弃主参考的超时自动转后台策略。

### 2.2 内核、其他开源客户端与官方产品说明

| 来源与证据范围 | 可核实行为 | Cogent 的选择 |
| --- | --- | --- |
| pi v1.12.0 `145f6b3a1f92`，当前内核 | [Bash 输入输出](../../reference/pi/packages/coding-agent/src/core/tools/bash.ts#L41-L99) 的 `timeout` 单位为秒，原结果要求 `exit_code`。[本地执行](../../reference/pi/packages/coding-agent/src/core/tools/bash.ts#L164-L208) 在超时或中止时杀树。[退出后的 100ms 管道空闲计时](../../reference/pi/packages/coding-agent/src/utils/child-process.ts#L16-L49) 每次收到输出都会重置。 | 保留原前台执行和结果，后台分支单独建模。管道收尾与进程退出分别确认。 |
| Pi-meme `7df034c39985` | [manage_service](../../reference/Pi-meme/packages/activities/src/agent/entry.ts#L17-L43) 要求命令保持前台运行，区分发现地址和服务就绪。[配额](../../reference/Pi-meme/packages/activities/src/server/service.ts#L95-L148) 为会话 8、全局 16。[Windows helper](../../reference/Pi-meme/packages/windows-native/native/src/process.rs#L220-L283) 创建时绑定 Job，[退出时](../../reference/Pi-meme/packages/windows-native/native/src/process.rs#L363-L404) 等活动进程数归零。 | 借鉴配额与服务就绪判断，Windows 原生方案仅作 M0 的条件备选。 |
| [Codex CLI，Apache-2.0](https://github.com/openai/codex/blob/cc8ab2ea5654c15673ca3095fee461c88429a0c3/LICENSE) · rust-v0.180.0 `cc8ab2ea5654` | [统一执行测试](https://github.com/openai/codex/blob/cc8ab2ea5654c15673ca3095fee461c88429a0c3/codex-rs/core/tests/suite/unified_exec.rs#L3398-L3477) 展示 `exec_command` 等待到期返回会话 ID，`write_stdin` 可空输入续查。[回合完成和中断用例](https://github.com/openai/codex/blob/cc8ab2ea5654c15673ca3095fee461c88429a0c3/codex-rs/core/tests/suite/unified_exec.rs#L2969-L3179) 保留长任务，显式清理或关闭时退出，这两例跳过 Windows。CLI [`/ps` 与 `/stop`](https://learn.chatgpt.com/docs/developer-commands?surface=cli#check-background-terminals-with-ps) 分别查看和清理本会话后台终端。 | 将 `wait_ms` 和命令期限分开。保留按作业停止，不引入交互式 stdin。 |
| [Gemini CLI，Apache-2.0](https://github.com/google-gemini/gemini-cli/blob/b562fd5bb55fe49ecd85f68a8d96c9e14d81f2a0/LICENSE) · v0.74.1 `b562fd5bb55f` | [Shell 工具](https://github.com/google-gemini/gemini-cli/blob/b562fd5bb55fe49ecd85f68a8d96c9e14d81f2a0/packages/core/src/tools/shell.ts#L1021-L1085) 对显式后台请求短暂等待快速结束。[执行服务](https://github.com/google-gemini/gemini-cli/blob/b562fd5bb55fe49ecd85f68a8d96c9e14d81f2a0/packages/core/src/services/shellExecutionService.ts#L1951-L2047) 按会话记历史并写日志。[无输出超时](https://geminicli.com/docs/tools/shell/) 另有设置。 | 按启动登记结果返回，不额外设观察计时器。静默的服务可能正常工作，不因无输出杀进程。 |
| Claude Code 核心闭源，仅依据[官方产品文档](https://code.claude.com/docs/en/tools-reference#background-commands)和[仓库许可](https://github.com/anthropics/claude-code/blob/main/LICENSE.md) | 支持显式后台、[部分前台命令超时后转后台](https://code.claude.com/docs/en/tools-reference#foreground-commands-that-move-to-the-background)，也能用 [Ctrl+B、`/tasks` 和输出文件](https://code.claude.com/docs/en/interactive-mode#how-backgrounding-works) 管理。主会话和前台子智能体启动的作业寿命不同。 | 借鉴独立管理入口。首版限定主会话，避免子会话结束后无人管理作业。 |
| VS Code，仅[本地集成终端文档](https://code.visualstudio.com/docs/agents/run/tools#_continue-terminal-commands-in-background) | 用户可以选择继续在后台运行，等待超时会返回已有输出。文档限定在支持集成终端的执行环境。 | 沿用工作区的只读日志标签，独立显示运行态，不建设终端。 |

Cogent 区分执行期限和等待期限。比如 `bash({ command, timeout: 60 })` 到时终止命令，`shell_output({ job_id, wait_ms: 60000 })` 到时只结束等待。自动转入会改变用户对超时和停止的预期，还要从启动起托管普通前台命令，目前缺少相应收益证据。

## 3. 工具与权限

| 调用 | 约定 |
| --- | --- |
| `bash({ command, timeout? })` | 缺省或 `run_in_background: false` 继续走 pi 前台分支，保留执行环境、进度、截断、退出码与取消行为。 |
| `bash({ command, run_in_background: true, timeout? })` | 登记后返回 `jobId`、状态、命令摘要和 cwd。已结束则直接回终态。`timeout` 仍按秒，从命令启动计时，到期停止作业，未传则无运行期限。 |
| `shell_list()` | 列出本会话活跃、清理待确认和最近 20 条终态记录。启动相同服务前先查列表。 |
| `shell_output({ job_id, offset?, max_bytes?, wait_ms? })` | 默认立即读尾部，指定偏移读已保存日志（M2 才声明 `offset`）。模型确需等结果时可用 `wait_ms` 等到作业结束或期限届满，范围 0–60 000 毫秒。取消只结束本次等待。 |
| `shell_stop({ job_id })` | 停止托管服务优先传启动回执里的完整作业 ID，避免另查 PID 发信号。已结束返回原结果，并发停止共用一次清理。4 秒内未确认返回 `stopping`，清理失败可重试。重启前核实已退出且端口空闲。 |

[工具定义](../../src/host/kernel/pi-session-factory.ts#L508-L519)按调用分支，同步[工具声明](../../src/host/runtime/tool-meta.ts#L188-L203)和工具卡。pi 的 `BashOperations.exec` 只返回退出码，后台运行中用独立结果，不能伪造 `exit_code: 0`。提示模型让被托管命令自身保持前台运行，避免再套 `&`、`nohup` 或守护模式。能继续独立工作就继续，只剩等待时可结束回合，避免 `sleep` 轮询。

### 准入与环境

- Host 按[本轮传输来源](../../src/host/host-main.ts#L599-L640)和会话身份检查，覆盖提交、续写、合成回合和 pi 实例复用。只有受信桌面主会话可用新增参数及工具。子会话、技能 fork、Guest、HTTP/WS 和外部 MCP 都不能间接获得后台能力。
- 模型的 `bash` 和 `shell_stop` 归 `exec`，计划模式拦截，其余按[既有规则](../模块/审批与权限.md#判定矩阵)审批。面板标明后台运行、命令、期限或停止目标。`shell_list`、`shell_output` 归 `read`，计划模式可查。用户在主窗点停止直接执行，所有入口都核验归属。
- **本期只给后台设置环境白名单**。从宿主配置解析受信解释器后，用 `subprocessEnvironment` 生成子进程环境，共用前台的工具链路径、工作区 PATH、语言、临时目录、启动钩子清理和长命令传输。禁止回填宿主整表。审批通过后才写文件或启动，长命令文件在 Bash 读完或启动终止后清理，不能随作业 ID 返回提前删除。
- 前台若要收紧继承范围，单独核验 `JAVA_HOME`、`CARGO_HOME`、`GOPATH`、`VIRTUAL_ENV`、`SSH_AUTH_SOCK`、代理及证书等兼容性。pi 的 [`exposeSessionEnvironment`](../../reference/pi/packages/coding-agent/src/core/tools/bash.ts#L235-L260) [默认开启](../../reference/pi/packages/coding-agent/src/core/tools/bash.ts#L297-L307)，本期不修改。后台不主动注入 pi 会话元数据，也不承诺与前台继承的自定义变量完全一致。

## 4. 托管与停止

### 4.1 交接点

每个 Host 维护一张作业表。作业归属由 Host 确定，绑定当前实例及账号、主会话、工作区代次和唯一 `jobId`。只允许通过作业 ID 控制，禁止按名称、端口、客户端 PID 或历史 PID 认领。M1 只用内存，M2 在启动前先保存记录，保存失败则拒绝启动。

1. 审批通过后按本轮和工具调用 ID 去重，先占名额并登记启动中的记录，再启动进程。每会话最多 8 项、每 Host 16 项，启动中和清理未确认的都计入。超限直接拒绝。
2. **登记成功即完成交接**。接好输出与退出监听、确认托管后，在同一同步段复核是否已取消或换代，将作业标为运行中并解除本轮取消监听。此前取消或失败，回收已启动的进程和文件，清理未确认时仍保留记录和名额。此后即使工具回执丢失，也能从列表找到并停止。快速退出按实际结果结算一次。
3. 停止请求先标 `stopping`。根进程先退也要检查并清理受管后代，不能以退出码、管道关闭或发出信号作为清理成功的依据。清理确认后释放名额，按原原因记 `exited`、`failed`（含超时）或 `stopped`。无法确认时记 `cleanup_failed`，保留可用句柄和重试入口，身份失效后禁止向裸 PID 补杀。

### 4.2 M0 的平台验证与成本上限

下表记录 M0 的验证顺序。普通后代残留和 Host 强杀用例促使 M1 采用每作业一个监督脚本（`src/host/runtime/shells/supervisor.ts`），Linux 使用 Node 进程组，Windows 使用随包 Python 与独立 Job Object。没有新增原生编译步骤。发行验收仍需覆盖[独立版](../../packaging/pack.config.json#L4-L12)和 [IM3](../../scripts/plugin/docker-build.mjs#L7-L8) 的 Windows x64、Linux x64 和 arm64。

| 平台 | 先验证 | 失败时怎么办 |
| --- | --- | --- |
| Linux | 用 [`detached: true`](https://github.com/nodejs/node/blob/v22.23.5/doc/api/child_process.md#L914-L929) 建独立进程组。向持有且仍可核验的组发 `SIGTERM`，1 500 ms 后对剩余成员发 `SIGKILL`，核实组内进程退出。 | 独立组能在 [Host 进程组被清理](../../src/electron/main/host/process-lifecycle.ts#L25-L36)后继续运行。若仅缺 Host 断线清理，再试用随包 Node 运行的轻量脚本监听独立控制管道关闭，实测额外进程开销。首版不维护 systemd、subreaper、pidfd 多套后端。 |
| Windows | 先测现有[根进程存活时按树停止](../../src/electron/main/host/process-lifecycle.ts#L17-L24)的办法，使用 `taskkill /T /F`，核验本次进程身份及退出。根已退出时禁止拿旧 PID 再试。 | 若启动器先退、普通后代残留或 Host 强杀用例不通过，才评估一个[独立 Job Object](https://learn.microsoft.com/en-us/windows/win32/procthread/job-objects) 方案。验证创建时纳管、嵌套 Job、最后句柄关闭和活动进程归零。结果用于另行决策，不默认增加 helper。 |

[随包 Node 的 libuv](https://github.com/nodejs/node/blob/v22.23.5/deps/uv/src/win/process.c#L69-L96) 允许后代脱离其全局 Job，[默认只给非 detached 的直接子进程分配 Job](https://github.com/nodejs/node/blob/v22.23.5/deps/uv/src/win/process.c#L1082-L1101)。Linux 目标是 [glibc 2.28](全局架构.md#2-平台边界与理由)，[glibc 2.36 才加入 pidfd 系列封装](https://github.com/bminor/glibc/blob/glibc-2.36/NEWS#L20-L26)，内核能力还需单独核验。不能把新系统上可用的接口当作发行前提。

**放行边界**限定为由作业启动且留在托管范围内的进程。另建会话、主动脱离或委托系统服务管理器的进程不承诺回收，须用反例查明边界，不能声称所有后代均已退出。若普通构建或服务出现残留、误杀、退出无法确认，或必须提高系统基线，暂停该路径，保留现有前台行为。若确需原生程序，先单独说明语言、依赖、包体与构建耗时增量、签名许可及双形态分发验证，评审后再决定是否引入。

### 4.3 会话边界

- 停止回复中止当前回合和未登记的启动，保留已登记作业。切换聊天、移窗和重载只改变展示。归档关闭准入并停止作业，恢复时不自动重启。
- [回退](../../src/host/runtime/session/rewind-coordinator.ts#L115-L134)前要求先结束活跃作业。只过滤被丢弃回合创建的作业，后续查阅或停止不会改变创建归属。[换根或移除项目](../../src/host/runtime/session/manager.ts#L777-L822)时有活跃或清理未确认的作业就拒绝交接，成功提交后移除旧工作区的作业记录与通知。仅改名或提交失败保留原状态。
- [删除会话](../../src/host/runtime/session/store.ts#L192-L252)先提交删除标记。无法确认进程退出时，资源清理暂缓，[删除回执](../../src/host/rpc/session.ts#L186-L197)带回 `cleanupPending` 和诊断。Host 退出或 IM3 切号、卸载时并行停止，遵守[会话 5 秒](../../src/host/runtime/session/manager.ts#L1597-L1625)、[断管 7 秒](../../src/host/host-main.ts#L703-L711)、[主壳 8 秒](../../src/electron/main/host/manager.ts#L588-L609)的现有期限，清理失败向上报告。
- [本轮改动列表](../模块/本轮改动列表.md)仍按回合冻结。提示跨回合写入可能未计入启动回合，不能让常驻服务阻塞回合结束。

## 5. 日志与历史

**M1 只在内存保存最近 256 KiB 输出**，结束后保留 16 KiB 摘要，按会话保留最近 20 条终态。只在受控测试会话中使用，Host 退出后不保留记录。试用不依赖磁盘回读、地址识别或新工作区标签。

**M2 增加历史回查**。每会话一个目录 `<hostRoot>/shells/v1/<sessionId>/`，一个 `index.json` 和每作业一个 `<jobId>.log`。Host 生成并校验 ID，拒绝链接越界，文件用 `wx` 独占创建，POSIX 目录 `0700`、文件 `0600`，Windows 使用当前用户私有目录。沿用会话单写者和临时文件替换方式，只在启动、状态变化和淘汰时更新索引。保存脱敏摘要、启动回合、起止时间和退出信息，不保存通知队列。

- **写入**按 Host 收到的顺序合并 stdout/stderr。单作业只保存最前 16 MiB，内存另保留最新 256 KiB。写满、写入持续落后或磁盘故障时停止落盘，标明截断或错误，继续排空管道。结束后沿用 M1 的尾部摘要。
- **读取**省略 `offset` 时返回内存尾部快照，缓存不可用时返回文件末尾并注明来源。指定 `offset` 只读已写入文件的连续字节，返回 `nextOffset`。非法偏移拒绝，文件未生成、已清理或截断时明确说明。两种读取都带状态、`truncated` 和日志可用性。`max_bytes` 默认 16 KiB，上限 64 KiB，按 UTF-8 完整字符分页。超限后文件尾可能早于实际结束，界面明确提示，不拼接中间缺失的内容。
- **保留**按数量控制，每会话最近 20 条终态记录，Host 最多保留 64 份已结束日志。在结算和启动时按最旧优先清理，跳过活跃作业、清理待确认项和正在读取的文件，失败或占用时下次重试。日志被淘汰时摘要注明已清理。无需按每次写入维护会话和全局字节账本。
- **重启**保留已确认终态，旧非终态标 `lost`，只读展示已有日志，不自动重启、不按旧 PID 杀进程。索引损坏保留诊断，不能据此删除未知文件。按作业 ID 通过 `shell_output` 读取，避免依赖 Host 私有路径。现有 Bash 和文件工具仍有各自的访问范围。

## 6. 完成通知

只在当前 Host 内保存 Shell 待送结果和唤醒次数。按 `jobId` 区分待送、投递中和已处理，避免读取与自动通知同时发送。M1 重启后保留已写入对话的消息来源，不重放事件，内存作业列表清空。M2 才提供重启后作业回查。原有子会话的队列及持久化规则保持不变。

- 自然完成、失败或超时先更新列表。本回合的正常退出可随[已经确定的下一步请求](../../src/host/runtime/session/manager.ts#L1904-L1917)带入，复用子会话已有的工具批次边界。其余结果等[回合收尾](../../src/host/runtime/session/manager.ts#L1550-L1558)后再检查。空闲时将待送的 Shell 结果合成一次通知。子会话通知优先，不抢占当前回复，不合并两类来源。
- 快速退出、`shell_list`、`shell_output` 或 `shell_stop` 已带终态时，按[工具系统的确认规则](../模块/工具系统.md#后台-shell-受控试用)去重。仅收到 `stopping` 时仍需告知最终结果。不能依据模型的自然语言总结或 Bash 的命令、输出猜测作业已经结束。
- 用户点停作业只更新界面，停止原因随下一次已有的受信模型请求带入，禁止自行重启。归档、换根、删除、退出和切号清理不触发唤醒。清理失败时仅在控制渠道仍可用的情况下提供重试。
- 两次受信用户输入间 Shell 最多触发 5 次合成回合。达到上限、停止回复、[压缩熔断](../../src/host/runtime/session/run-coordinator.ts#L670-L676)或自动投递失败后，等[下一次受信用户输入实际发送](../../src/host/runtime/session/run-coordinator.ts#L581-L590)再带入。合成回合不能解除暂缓，失败不反复自动重试。

给[现有合成回合](../../src/host/runtime/session/run-coordinator.ts#L365-L420)增加独立的 Shell 来源，按来源分开处理失败交还、[历史回合边界](../../src/host/runtime/message-projection.ts#L281-L312)和用量。提醒只带作业 ID、状态、耗时、退出原因和查看指引，按[宿主提醒](../../src/host/runtime/prompts/reminders.ts#L41-L56)封装。命令文本和日志都按不可信数据处理，不内联到提醒，不凭文本前缀认领用户授权。

## 7. 桌面交互

M1 的[会话状态浮窗](../../src/renderer/src/features/home/SessionStatePopover.tsx#L149-L212)已有「后台进程」。仅有作业时也显示入口，列出命令摘要、状态和独立停止钮。停止中防重复点击，失败显示原因，失联后隐藏停止钮。M2 再增加耗时、只读日志标签和预览入口。

- **状态**通过 `shell.list` 获取，合并 `shell.updated` 事件与 `shell.stop` 回执，过期列表不得覆盖较新状态。`shell.stop` 仅接受会话和作业 ID。没有桌面启动 RPC，启动始终经过 Bash 审批。
- **日志**打开时立即调用 `shell.output`。仅在页面可见、正在跟随且作业运行时，上次请求完成 1 秒后再读最新一页。暂停跟随时可手动翻阅已保存日志。隐藏、关页、断线或切号时停止刷新，终态再读一次。重新显示时先取快照，迟到回包核对文档、实例、Host 代次和当前作业。整个过程不调用模型。
- **预览**只在读取尾部快照时去掉 ANSI，用简单匹配提取本地 HTTP(S) 地址。只展示确认属于 `localhost`、`127.0.0.1` 或 `[::1]` 的主机与端口，`0.0.0.0` 转回环。拒绝含凭据的地址，去掉路径、查询和片段。用户点击后按现有浏览器策略复核内部端口再打开。显示候选地址不代表服务已就绪，仍需核对预期响应。
- **访问边界**沿用[受信主窗请求](../../src/electron/main/ipc/engine.ts#L26-L55)，将 `shell.*` 纳入[主窗顶层校验](../../src/electron/main/ipc/files.ts#L15-L26)。[方法表](../../src/protocol/method-access.ts#L1-L17)中仅设 `rendererAllowed: true`，省略 `httpScope`，Host 仅接受 stdio。[事件表](../../src/host/http/guest-access.ts#L6-L28)标为 `desktop`。不广播日志正文，主窗异步返回前复核调用身份。

Host 作业管理归 `src/host/runtime/shells/`，协议归 `src/protocol/shells.ts`。独立版与 [IM3](../模块/IM3插件接入.md#入口与进程归属)共用界面与服务。只有实际出现可见延迟或重复读取开销，且调整轮询仍不够时，才评估增量推送。

## 8. 验收与停止条件

以下为各阶段验收条件。M0、M1 已有进程回归和真实模型对照，尚未完成发行验证。按[验证范围](../约定.md#14-验证范围)选择检查，涉及构建配置、依赖或全局改动时跑完整四关。

### 先比较用户收益

按[评测蓝图](Cogent-harness-benchmark蓝图.md#2-怎么查)固定起始项目、输入、权限、模型、思考档和预算。先在同一构建中比较原提示与改进提示，两组都准确说明超时语义。若进入后台试验，保留较好的提示作为基线，仅增加显式后台能力。横向评测仍平等对照四端，付费实跑按原有预算约定另行确认。

用「启动服务、改代码、重启并验证新页面」及未见变体核对误杀、残留、端口冲突、重复启动与最终交付。对跨回合需求另测「长测试期间完成独立修改，再收取结果」。记录实际请求、总耗时、费用和返工，复测普通短命令。仅减少端口冲突不能证明整题提分。若出现越权、误杀、受管进程残留或超时清理后仍有写入，停止放行。收益不稳或相邻任务退化时优先简化并复测。

### 如果继续实施

| 阶段 | 验收重点 |
| --- | --- |
| M0 进程验证 | 参考[现有夹具](../../evals/scripts/service-lifecycle/fixture.mjs#L41-L54)，分别在 Windows 和 Linux 上启动目标与同名旁路。覆盖根先退、后代持管、延迟退出、忽略终止、正常关停及强杀 Host，另测主动脱离的反例。由外部观察者核实受管进程退出、端口释放、原端口新响应和旁路存活，分别记录普通路径及无法保证的场景。 |
| M1 受控试用 | 真实 Host 加回环模型验证审批、工具声明、前台兼容、后台变量过滤、长命令、配额竞争、交接前后取消、快速退出、停止重入、超时与尾部截断。受控测试提供独立停止入口。覆盖读取与通知竞态、停止后不唤醒、熔断暂缓和子会话同时完成。再做真实任务对照。 |
| M2 历史、桌面与发行 | 验证文件上限、淘汰、写盘失败、重启只读和通知不重放。Web 和真实 Electron 验证列表、停止失败重试、仅可见时刷新、慢请求不重叠、断线重载和终态补读。验证跨会话、子会话、网络和其他窗口不能读取或停止作业，回退、归档、换根、删除、IM3 移窗及切号不泄漏。Windows/Linux CI 复跑进程用例，独立版和插件包验证目标机兼容。 |

**桌面手测**可在会话 A 启动测试和开发服务。登记后停止回复，确认服务仍在，测试完成不自行唤醒。再次发送消息，确认只收到一次结果。用会话 B 尝试读取或停止 A 的作业应被拒绝。回到 A 重载日志，单独停服务并在原端口重启，核对新响应。最后检查切号隔离和重启后的只读记录。

## 9. M1 修复清单与复验

**2026-12-30 受控试用验收通过。** 下表 10 项及复核发现的 4 项产品问题和 1 项测试清理问题已修复。第 9 节正式回归 6 个文件 59 项通过，另有上下文、转录、用量等相邻回归 11 个文件 133 项通过。保留试用开关和现有托管边界。

- Linux 单独终止监督器后，目标命令仍可能继续执行。已验证启动回执给出完整作业 ID 和防止重复执行的警告，运行中失联保留名额并报告诊断。失联测试的有限时长命令自行退出。
- 针对[来源镜像写入失败](../../src/host/kernel/pi-session-factory.ts#L266-L291)，分别验证随用户输入带入的提醒和自动通知。关闭并重建会话管理器后，两者都从正文恢复来源，回环请求中各保留一条，用户发言计数正确。
- 回退第二轮查阅或停止操作后，第一轮的作业仍可读取。浮窗验证了旧列表晚到、中间事件先到、终态事件优先三种顺序。

### 修复前的复现与回归标准

Linux 用隔离容器和真实进程。Windows 用实际作业服务、会话管理器和回环模型，压缩及落盘故障在指定步骤注入。界面用 jsdom 模拟 RPC，尚未验证 Electron 真窗。下文的作业服务、监督器分别指 `src/host/runtime/shells/service.ts` 和同目录的 `supervisor.ts`。

| 编号 | 复现与影响 | 修复后应看到的结果 |
| --- | --- | --- |
| P1-1 启动确认前监督器失联 | Linux 暂停 Host 读取 fd 3，等命令写下启动标记，只终止该监督器。作业服务 `handleSupervisorGone` 把未读到 `started` 当成未启动。作业记为 `failed`、名额释放、`stopParentForDelete` 返回成功，命令约 0.9 秒后仍写入。 | 区分明确创建失败与已派发但结果未知。处理完最后的控制帧再裁决。能安全确认归属就回收，无法确认时保留 `cleanup_failed`、名额和清理诊断，阻止会话资源清理成功。保留 ENOENT、EACCES 不占名额的回归。 |
| P1-2 运行中失去停止能力 | Linux 收到 `started` 后只终止监督器，普通命令继续写入。`onCleanupFailed` 正确保留名额，但未通知空闲会话，连续两次停止都只读到同一退出错误。界面仍提示重试。 | 有有效控制渠道才执行重试。失去控制时明确告知用户作业可能仍在运行、哪些操作受限。对原本允许通知的意外失联交付一次异常结果，遵守暂缓、用户点停及生命周期清理规则。不得按旧 PID、端口或名称补杀，不得用释放名额掩盖残留。 |
| P1-3 项目换目录后仍收到旧结果 | 仅绑定项目的会话在根 A 结束一项作业，暂缓通知，成功切换到根 B。新回合仍能列出、读取 A 的作业，还收到 A 的待送提醒。见[项目交接](../../src/host/runtime/session/manager.ts#L768-L807)。 | 换根或移除项目提交成功后，旧作业、待送通知和迟到的列表回包不得进入新工作区。保留历史聊天与原转录锚点。只改项目名、换根提交失败均保留原状态。仍有活跃或清理未确认的作业时继续拦截换根。 |
| P1-4 提醒尚未写入就被当成已读 | 分别准备一个失败结果和一条用户主动停止提醒。在下一次桌面输入前，让[追加提醒](../../src/host/runtime/session/run-coordinator.ts#L572-L600)首次写入前抛错。`takeHostPrefix` 已写 `done` 或 `userStopNoticeSent`，再发消息两类提醒均消失。 | 按实际提交的每条提醒确认。未提交的保留到下一次受信输入，已提交的不重复。补两条中第二条失败、取消、HTTP 插入和超过历史上限的用例。用户点停不得自行触发模型请求。 |
| P2-1 手动压缩后通知滞留 | 用闸门挂起 `pi.compact`，放行后台命令使其失败，再让压缩正常返回。状态仍为 `pending`，手动调用 `routeIdle` 才能收到。见[压缩收尾](../../src/host/runtime/session/run-coordinator.ts#L911-L947)。 | 释放压缩预约后按已有优先级重新检查，符合条件的通知自动送达一次。压缩中断、手动停止、熔断时保持原暂缓语义。子会话同时完成时先处理子会话，不丢 Shell 结果。 |
| P2-2 回退误删更早的作业 | 让回环模型在连续两轮复用同一工具调用 ID，分别启动并停止不同作业。只回退第二轮，第一轮作业也从列表消失。见[回退计划](../../src/host/kernel/transcript-rewind.ts#L76-L85)和作业服务 `onParentRewound`。 | 按被移除的作业 ID 或回合与调用组合匹配。较早作业仍能查，第二轮作业及其通知消失。回退失败不丢记录。 |
| P2-3 停止操作缺少反馈 | [浮窗](../../src/renderer/src/features/home/SessionStatePopover.tsx#L257-L294)连续点击发出两次 RPC。模拟只返回成功回执、没有状态事件，仍显示运行中。请求拒绝时无提示。只有清理失败项也显示「运行中 1」。 | 每项在途只发一次，及时显示停止中。使用有效回执或重新读取，防旧回复覆盖新状态。失败可见，区分可重试和已失联。运行数单列，停止中和清理失败不算运行中。 |
| P2-4 上下文明细多算用户轮次 | 两次真实输入之间加入一条随下一次请求带入的 Shell 提醒。聊天历史有两条用户消息，[上下文明细](../../src/host/runtime/context/view.ts#L301-L325)实时与回放都显示三轮。 | 以结构化来源识别前置及同轮提醒，归入已有回合或系统提醒。真实用户手输 `[cogent:shell]` 仍算用户输入。单独发起的合成回合保留来源，分别核对聊天、上下文明细和用量。 |
| P2-5 工作区快照在同一回合内移位 | 绑定桌面标签快照，后台命令正常退出，在下一批工具结果后合入提醒。回环请求中快照从消息下标 2 移到 7，跟在提醒后。[工作区投影](../../src/host/runtime/workspace-context/status.ts#L190-L205)把最后一条内部消息当作真实用户输入。 | 工作区快照始终跟随本轮原始用户消息，核对合入前后的实际请求正文及消息顺序。保留用户同前缀文本。未做缓存消融，不归因费用变化。 |
| P2-6 超长执行期限立即触发 | 启动 `sleep 0.4; echo finished`，传 `timeout: 2592000` 秒。作业服务 `start` 直接设置超过 32 位有符号整数范围的毫秒定时器，Node 将其改为 1 毫秒，作业报超时。 | 按实际到期时间分段计时，或在启动前明确拒绝无法支持的值。测定时器上界两侧、正常短超时和不传期限，不改变 `wait_ms` 的等待语义。 |

### 已观测的模型行为与待验证项

以下三项属于后续收益评估，本次复核未调用付费模型。原始批次与判分见[后台 Shell 实测记录](../../evals/reports/README.md#按问题查证据)。第二轮的长测试和跨回合用例早于最后的提示与通知修订。

- **服务就绪等待。** 最终版完成的三次服务任务全部按作业停止且无额外回复，其中两次共出现四次等到期的 `shell_output`。服务仍在运行时应优先探测目标响应。对照就绪耗时和最终交付时间，保留对确实需要等进程退出的测试任务的支持。
- **长测试和跨回合。** 长测试三次都用了后台，两次在测试期间改完两个文件。另一次第一个文件早约 53 毫秒写完。跨回合三次都收到提醒并回读结果，只有一次首回合结束时作业仍在跑。用可控文件信号验证真实跨回合，再用自然任务看能否更早交付。不要为了命中计时窗口强制等待或提前结束回合。
- **成本与相邻场景。** 第二轮九对任务都完成，前台组 43 次请求，后台组 78 次。旧版含重复通知。用当前构建、相同题面和模型复测服务、独立修改、跨回合、普通短命令及未见变体。分列业务成功、误杀或残留、重复回复、请求、耗时与估算费用。鉴权中断单列，不将旧版差额外推为当前开销。

### 复验入口

正式回归沿用以下命令，新增用例归入对应测试目录。正常停止、强杀 Host、单独失去监督器三类路径分别验，外部观察延迟写入、目标端口和同名旁路。只看作业状态不足以判断进程退出。

```powershell
node tests/run-tests.mjs run tests/host/runtime/shells/ tests/renderer/features/home/session-state-popover.render.test.tsx tests/integration/background-shell.test.ts
```

待验范围还包括 Electron 真窗、IM3 双实例与切号、Linux arm64 与麒麟 V10、独立版和插件发行包。按第 8 节区分 M1 回归和发行验收。涉及真实模型的重测沿用本专项授权与[评测入口](../../evals/README.md#后台-shell-三场景对照)，保留原始记录。
