# Next.js 开发题复盘

本次复盘覆盖 `nextjs-performance` 的六次有效试验。第二轮使用原作业中有效的 pi 试验，以及 Cogent、DeepSeek Harness 的补跑。模型为 DeepSeek V4.1 Flash，思考档为 `low`。逐条核对代理记录、客户端会话用量、Harbor `result.json` 和汇总，输入、缓存和输出用量差值均为零。判分见[两轮汇总](summary.md)和[结构化记录](r1r2.json)。

## 服务启停

**已观测**。Cogent 和 pi 两轮均遇到过 `EADDRINUSE` 和退出码 143。Cogent 首轮第 37 次模型响应发起按命令行文本筛选并终止进程的操作，Bash 返回 143。第 38、39、44 次的清理分别打印出对运行该清理命令的 `/bin/bash -c` 的匹配。第 47 次留下一个 `next-server`，第 48 次检查启动日志确认端口仍被占用，第 49 次终止残留进程后，第 50 次才恢复探测。pi 首轮第 20 次也遇到端口占用，第 27 次清理退出 143。相同故障出现于两个客户端，当前证据指向这几条清理命令的选进程方式。完整差距还包括正常构建、代码修改与验证。

| 产品 | R1 / R2 含显式构建命令的调用 | R1 / R2 工具调用总数 | 两轮判分子项 |
| --- | ---: | ---: | --- |
| Cogent | 6 / 6 | 90 / 92 | 6/7、4/7 |
| pi | 6 / 4 | 41 / 55 | 3/7、5/7 |
| DeepSeek Harness | 4 / 6 | 39 / 94 | 6/7、2/7 |

构建列只统计 Bash 参数内显式出现的 `npm run build` 或 `next build`。同一次调用可同时含停止、构建和启动命令。退出码或一次调用中出现命令均不单独证明构建完成。DeepSeek Harness 第二轮另有 4 次 `job_kill`，它同样没有通过。

**源码对照**。Cogent 基线的 `src/host/runtime/bash-execution.ts` 与当前入口在 Linux 上都调用 pi 的 `createLocalBashOperations`，并复用 Bash 工具定义及截断逻辑。可见的包装差异包括 Bash 可执行文件选择、环境清理与 PATH 注入。pi 的同一执行器将进程信号映射为 shell 退出码，SIGTERM 对应 143。复盘未建立这些包装差异与该题失分之间的因果关系。[Cogent Bash 接线](../../../src/host/runtime/bash-execution.ts#L15) · [pi Bash 执行，b4afdddf44](../../../reference/pi/packages/coding-agent/src/core/tools/bash.ts#L170) · [pi 截断默认值](../../../reference/pi/packages/coding-agent/src/core/tools/truncate.ts#L11)

**已证实（隔离 Linux 夹具）**。使用本地 `node:24-slim` 镜像，在无网络、无宿主挂载的容器中复现了进程命令行匹配到自身并收到 SIGTERM、外层 Bash 得到 143，以及重复绑定端口时返回 `EADDRINUSE`。按夹具持有的服务进程句柄终止并等到进程退出后，可以在同一端口成功重启。

## 请求数、上下文与缓存

| 产品 | 计量请求 | 累计纯输入 | 每请求平均纯输入 | 缓存命中 | 未缓存输入 | 输出 | 代理单价估算 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| Cogent | 138 | 11,546,285 | 83,669 | 98.6% | 165,549 | 198,770 | $0.17824 |
| pi | 64 | 2,984,409 | 46,631 | 93.9% | 181,721 | 91,957 | $0.09084 |
| DeepSeek Harness | 114 | 10,666,676 | 93,567 | 98.2% | 196,148 | 173,468 | $0.16491 |

**已观测**。Cogent 相比 pi 的 3.87 倍累计输入可按算术拆为 2.16 倍请求数和 1.79 倍平均输入。Cogent 未缓存输入更少，估算价格约为 1.96 倍，主要差额来自输出。Cogent 两轮首请求纯输入均为 8,635，pi 均为 1,686。该差异不能直接归给某段提示词或某一工具。估算按[两轮汇总](summary.md)记录的单价。

Cogent 第二轮第 54 → 55 次请求的纯输入增加 28,875 Token。前一请求发出两次并行 Bash 调用，参数 JSON 分别为 95 和 212 字符，返回正文分别为 51,317 和 4,608 字符。字符数只描述工具结果的体积，模型输出历史等其他变化也会进入下一请求。[第二轮补跑报告](../2026-12-28_m1-low-12x3x3_nextjs-performance-r2-retry1/summary.md)

**已证实（本地回环）**。分别把两个非空测试思考块放进已结束的用户轮和仍在继续的工具轮。pi-ai 1.5.2 向回环 HTTP 服务发出的真实 JSON 中，两个块都以 `messages[].reasoning_content` 回传。合成请求有这两块时为 549 字节，移除两个测试块时为 469 字节。测试用序列化器与 Cogent、pi 两份本地实跑包中对应文件的 SHA-256 相同（`3221deb8b506eab9722d27694fc1bceb752d8786180999add590c2489ac91846`）。[pi 序列化源码，b4afdddf44](../../../reference/pi/packages/ai/src/api/openai-completions.ts#L1334)

**协议与其他参考实现**。DeepSeek 官方要求带 `tools` 的思考模式请求完整回传历史 `reasoning_content`，包括未发起工具调用的历史轮次。DeepSeek Harness 钉板 `841f76d3c` 的 OpenAI 兼容接线经 pi-ai 恢复历史签名，实跑 `0.3.0-rc.4` 的缓存包使用 pi-ai 1.12.0。ZCode 钉板 `a4b444514` 的同类接线交给 OpenAI-compatible SDK，本次 Next.js 样本只包含前三个产品。[DeepSeek 思考模式](https://api-docs.deepseek.com/guides/thinking_mode) · [DSH 回放源码](../../../reference/deepseek-harness/packages/llm/llm-pi-ai/src/replay.ts#L262) · [ZCode 接线](../../../reference/zcode/apps/zcode-cli/packages/adapters/src/model/model-execution.ts#L356)

**待验证**。这六次的代理元数据在每次请求中均记录到工具，Cogent 与 pi 的原始会话中非空思考签名均为 `reasoning_content`。历史代理未保存完整请求，请求与上游计量之间的分项成本、网关行为及缓存收益仍需实际测量。DeepSeek 的缓存按前缀匹配，移除历史字段可能同时改变后续缓存命中。[DeepSeek 缓存文档](https://api-docs.deepseek.com/guides/kv_cache)

## 后续对照

1. 冻结下一批时记录构建输入和产物摘要。本轮 Cogent 运行包的固定摘要可定位实际执行物，但包内 runner 启用了声明提交 `68b99a300ccb` 对应 runner 源码中尚不存在的 `supportsReasoningEffort` 路径。构建脚本读取 HEAD，同时拷贝本地 dist。仅用声明提交不能重新构建本轮执行物。[运行包构建脚本](../../../evals/scripts/build-cogent-linux-bundle.mjs#L119)
2. 用同一份冻结构建对照一条通用服务启停提示，要求按已记录的进程身份停止服务，等待退出并检查就绪，减少端口冲突后的盲目重试。记录重复启停、请求数、判分子项、用量和耗时。两组共同使用已修正的限时说明和原生判分。
3. 思考历史按协议完整回传。先用回环样本测量工具返回的字节量，只有拿到目标模型的实测分项用量后才给出 Token 归因。

## 本机原始记录定位

数据在 `evals/runs/harbor-retest/m1-low-12x3x3/`。代理日志按作业名，试验配置的 `base_url` 包含请求标签。Cogent 与 pi 用响应 ID 精确配对，DeepSeek Harness 按逐次输入、缓存、输出的用量组合对账。下列行号为各自客户端 JSONL 内的物理行号。

| 轮次和产品 | 作业 / 试验 | 回看位置 |
| --- | --- | --- |
| R1 Cogent | `nextjs-performance-r1/nextjs-performance__CEASiDz` | `agent/cogent-evidence/transcripts/*.jsonl` 第 119、122、124、134、142、144、146 行 |
| R1 pi | `nextjs-performance-r1/nextjs-performance__5hhT6iA` | `agent/pi/sessions/*.jsonl` 第 52、66 行 |
| R1 DeepSeek Harness | `nextjs-performance-r1/nextjs-performance__UShytYv` | `agent/dsh-events.jsonl` |
| R2 Cogent | `nextjs-performance-r2-retry1/nextjs-performance__u7tJ5Bc` | `agent/cogent-evidence/transcripts/*.jsonl` 第 81、161、166–169、180 行 |
| R2 pi | `nextjs-performance-r2/nextjs-performance__ouiKk88` | `agent/pi/sessions/*.jsonl` 第 74、84 行 |
| R2 DeepSeek Harness | `nextjs-performance-r2-retry1/nextjs-performance__kxcYfUK` | `agent/dsh-events.jsonl` |
