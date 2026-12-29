# Linux 无头短命令等待时间

**已观测。** Cogent 与 pi 的热会话中位数每轮相差约 3–4 毫秒，三组的方向一致。短命令组中的差距集中在命令体之外，当前样本尚不足以定位到具体环节或说明实际任务值得优化。保留结果供追查真实等待问题时参考。

## 条件

四端各启动三次，每次在空工作区连续执行 13 条相同的 Bash 内置命令。逐条校验输出、命令内记录的退出状态和工具调用 ID，每次会话正常结束。现有隔离容器、启动配置和运行包沿用 12 月 28 日的四端诊断。用本地模拟端点发送固定调用，模型请求费用为零。[入口与配置](../../scripts/service-lifecycle/clients.mjs) · [命令及校验](../../scripts/service-lifecycle/short-bash.mjs)

## 计时结果

每格的三项依次对应三组试验，单位为毫秒。冷启动从调用启动函数到收到首个 HTTP 请求，包含夹具配置和适用端的版本查询。首条与热会话都从本地模拟响应发完计到收到下一请求头，包含 Shell 启动、执行、结果处理和请求发送。热会话排除首条，逐会话取余下 12 条的中位数。

| 产品 | 冷启动 | 首条 | 热会话中位数 |
| --- | --- | --- | --- |
| Cogent | 667 / 663 / 693 | 35.0 / 31.9 / 33.0 | 10.54 / 10.91 / 11.93 |
| pi | 572 / 546 / 564 | 19.9 / 20.3 / 19.5 | 6.42 / 7.87 / 7.86 |
| DeepSeek Harness | 1175 / 1267 / 1281 | 57.3 / 56.5 / 68.2 | 27.22 / 26.68 / 28.06 |
| ZCode | 3189 / 2947 / 2998 | 175.3 / 171.3 / 168.3 | 88.51 / 87.02 / 85.08 |

命令体由 Bash 内部的 `EPOCHREALTIME` 计时，各会话余下 12 条的中位数介于 0.025 和 0.051 毫秒。它从 Shell 已开始执行命令后计起。运行包、Node 版本和原生 Bash 装配均沿用各端配置。本实验只覆盖 Linux 无头的固定短命令。

## 复跑与原始记录

```powershell
node evals/scripts/service-lifecycle/run.mjs --probe=short-bash
node evals/scripts/service-lifecycle/run.mjs --probe=short-bash zcode dsh pi cogent
node evals/scripts/service-lifecycle/run.mjs --probe=short-bash pi zcode cogent dsh
```

三组原始记录在 `evals/runs/short-bash/` 下，按顺序对应 `2026-12-28T12-10-38.216Z`、`2026-12-28T12-11-23.755Z`、`2026-12-28T12-11-51.855Z`。每端 JSON 的 `observed.startupMs` 记录启动耗时，`observed.intervals` 记录请求间隔的起止时间，`trace` 保留命令输出及匹配的调用 ID。运行物和脚本摘要见各 JSON 的 `imageId`、`sha256` 与 `scripts`。
