# Linux 服务停止与重启的四端对照

**决定。** 先保留 Cogent 前台超时终止的语义。优先验证一项小改动，让模型按本次启动的服务身份停止、等待退出、按响应内容确认新实例已就绪。单独评估显式后台作业，避免把超时自动转后台和显式托管绑定在一次实验里。尚无真实任务收益证据。

## 原题与反证

**已观测。** [Next.js 开发题](../2026-12-28_m1-low-12x3x3_r1r2-summary/r1r2.json)的六次有效尝试均在时限内结束，用量完整，整题均未通过。按 R1、R2 顺序记录，耗时取 Harbor `agent_execution`，请求数取按试验标签核对的代理记录。ZCode 没有参加这批，下面仅纳入离线工具实验。

| 客户端 | 判分子项 | 请求数 | 耗时（秒） | 两轮失败项 |
| --- | --- | --- | --- | --- |
| Cogent | 6/7、4/7 | 74、64 | 861.43、877.37 | 首轮调度首屏。次轮库存导出、拣货评分、运输 ETA |
| pi | 3/7、5/7 | 35、29 | 837.44、657.50 | 首轮上述四项。次轮调度首屏、运输 ETA |
| DeepSeek Harness | 6/7、2/7 | 37、77 | 456.47、1000.90 | 首轮调度首屏。次轮上述四项和异常解决响应 |

Cogent、pi 两轮都出现了端口冲突及 143。DeepSeek Harness 两轮工具结果均未见这两个报错，但只有第二轮用了后台作业。首轮未用后台工具也能避开报错，第二轮用了仍有五项业务检查未过。不能据此把请求数差额或整题失分归给进程管理。

从汇总的 `job`、`trialDir` 定位 `evals/runs/harbor-retest/m1-low-12x3x3/jobs/<job>/<trialDir>/`。判分读 `verifier/ctrf.json` 的 `results.tests` 及 `reward.txt`。按试验目录后缀和 JSONL 物理行号回看以下记录。

- Cogent 的 `agent/cogent-evidence/transcripts/*.jsonl` 中，`CEASiDz` 第 60、119–120、142 行以及 `u7tJ5Bc` 第 81、161 行记录端口冲突或信号退出。
- pi 的 `agent/pi/sessions/*.jsonl` 中，`5hhT6iA` 第 52、66 行和 `ouiKk88` 第 74、84 行有相同现象。第二轮保留原作业中有效的 pi，其余两端取补跑。
- DeepSeek Harness 的 `agent/dsh-events.jsonl` 中，`UShytYv` 第 111 行用 shell 启动。第二轮 `kxcYfUK` 第 67、69 行请求后台运行，109–110 行请求取消，252–253 行查询，257–262 行再次请求取消，276 行读取输出。

## 固定工具调用

**已证实，限此夹具。** 真实无头客户端分别在相同镜像的独立 Linux 容器内执行。模型由[回环脚本](../../scripts/service-lifecycle/session.mjs)代替，按各端实际工具字段发固定调用，并核对回传 ID。无公网、宿主挂载和付费请求。模拟用量不计费。只测试工具语义，不测模型选命令的概率或 Next.js 提分。

[测试服务](../../scripts/service-lifecycle/fixture.mjs)用一个启动进程派生 HTTP 监听进程，另有同名服务占用另一端口。目标收到 SIGTERM 后延迟 450 毫秒关闭。由回环脚本独立检查进程、端口、响应身份及文件。四端都得到相同的三个结果。

1. 仅匹配清理 shell 自身的命令行。四端都匹配到自己的命令文本。为避免误伤，只对该 shell 自身发 SIGTERM。各端反馈形式不同，搜索数字 143 会漏掉部分同类行为。
2. 只停启动进程并确认它已经消失。派生服务仍返回旧身份，立即重新绑定报 `EADDRINUSE`。这是复现残留的负对照。
3. 改用监听进程自报的 PID 并核对命令行后停止。首次探测仍收到旧响应，等到端口拒绝连接且进程退出后，再启动的新实例均返回新身份。同名旁路服务仍然可用。此处使用隔离夹具的 PID 文件，不能直接作为产品跨会话进程授权依据。

| 真实入口与回执 | shell 自匹配后的模型可见结果 | 显式后台作业 | 1 秒前台超时后 | 长输出可见部分 |
| --- | --- | --- | --- | --- |
| [Cogent 冻结包](cogent.json) | 143 | Bash 未暴露该参数 | 未见延迟写入 | 尾部 |
| [pi 1.5.2](pi.json) | 143 | Bash 未暴露该参数 | 未见延迟写入 | 尾部 |
| [DeepSeek Harness 0.3.0-rc.4](dsh.json) | SIGTERM | `job_kill` | 转后台，发生写入 | 尾部 |
| [ZCode 0.18.4](zcode.json) | 仅见匹配标记 | `TaskStop` | 转后台，发生写入 | 头部 |

**回执与退出。** DeepSeek Harness 返回取消请求已提交，ZCode 返回停止成功。两端用作业 ID 停止时，收到回执后第一次 HTTP 探测仍能读到旧服务。稍后启动进程与监听进程都退出，原端口重启成功。见 `trace` 的 `call_8`、`call_9` 和 `observed.nativeImmediateOwner/nativeTreeExited/nativeRestarted`。未提供同类入口的两端只做共同的 shell 对照。

**超时与输出。** 慢命令启动后 2.4 秒才写入，四端设置等价的 1 秒前台等待，返回后再等 2.7 秒查文件。详见 `trace` 最后一条、`returnedBeforeEnd`、`lateWrite`。不要把前台返回直接视为任务已终止后重试写操作。另用 `tee` 保留 75,624 字节标准输出，经客户端返回的路径再次调用工具逐字节比对，四端都有完整副本。DeepSeek Harness 另给的格式化文件与原始流不同。见 `longOutput.files[].identical`。

## 接线及复跑边界

- Cogent 在[会话工厂](../../../src/host/kernel/pi-session-factory.ts#L450)装配 [Bash 包装](../../../src/host/runtime/bash-execution.ts#L15)，复用 pi 的执行和截断。运行物以 `cogent.json` 中的归档摘要为准，单靠 runner 声明提交无法复建。
- pi `b4afdddf44e0` 的 [Bash](../../../reference/pi/packages/coding-agent/src/core/tools/bash.ts#L125) 创建进程组，超时走[组终止](../../../reference/pi/packages/coding-agent/src/utils/shell.ts#L252)。
- DeepSeek Harness `841f76d3c519` 的 [Bash 参数](../../../reference/deepseek-harness/packages/shell/tool-bash/src/index.ts#L426)和[作业分支](../../../reference/deepseek-harness/packages/shell/tool-bash/src/index.ts#L544)区分显式后台、前台等待和未能登记时的处理。
- ZCode `a4b4445141eb` 在 [Bash](../../../reference/zcode/apps/zcode-cli/packages/core/src/tool/handlers/bash.ts#L210) 判断后台资格，由 [TaskStop](../../../reference/zcode/apps/zcode-cli/packages/core/src/tool/handlers/task-stop.ts#L50) 请求停止。参考仓用于理解设计，不能替代实跑包的行为证据。

在仓库根使用 Node 24、Docker Linux 容器、本机已有 `zcode-probe-cache:local` 镜像和 [运行包缓存](../../README.md#离线运行依赖缓存与脱离会话托管)。[启动脚本](../../scripts/service-lifecycle/run.mjs)只读本地镜像和归档。[四端配置](../../scripts/service-lifecycle/clients.mjs)采用各自无头权限模式，pi 使用缓存包的 Node 22，其余为 Node 24。各客户端配置和运行时差异保留，不单独归因于某行源码。

```powershell
node evals/scripts/service-lifecycle/run.mjs
```

新结果写入 `evals/runs/service-lifecycle/<UTC 时间>/`。本次为 `2026-12-28T08-48-00.184Z`。四份 JSON 保留镜像、客户端归档、容器脚本摘要、探测结果和工具返回节选。此实验没有 Harbor 判分，不能并入原题的通过率。

## 待验证的改进

先用同一构建、模型和预算做一项提示对照。要求服务启动时记录身份，停止前核实归属，等待进程退出并验证新服务的实际响应。两组都用正确的限时说明。固定原题和未见变体，记录误杀、残留、端口冲突、重复构建、实际请求、耗时与业务判分。若仅减少冲突而业务失分不变，单独调查页面加载和交互验证。

若仍有无法追踪的子进程，再评估按会话持有的显式后台作业。验收需覆盖拒绝跨会话停止、区分停止请求与最终退出、取消后的进程树清理、无关同名进程存活、延迟退出、日志回读和 Windows 行为。保留前台超时终止，避免写任务在用户以为已经停止后继续执行。此项涉及进程生命周期和权限，实施前另行评审。
