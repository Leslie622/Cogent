# Cogent-harness-benchmark 调研与证据

> 2026-12-25 · 立项调研与历史证据。现行方法见[评测蓝图](Cogent-harness-benchmark蓝图.md)。
> 本文沉淀立项价值判断、仓内旧结果复算、本地参照仓源码核验、业界框架与公开基准实查、统计器验收反例及替代路线权衡，方便后续随时查证或调整方案。

## 1. 立项价值判断与反陷阱

- **为什么值得做**：Cogent 持续迭代提示词三层装配、上下文压缩、技能与 MCP 注入、子会话协同、办公工具链与 P4–P6 浏览器控制。缺少量化评测时，团队只能依赖单次手感与零散复现，极易「修好 A 悄悄弄坏 B」，也分不清表现变化来自**模型切换**还是 **Harness 改动**。同一模型在不同 Harness 下的完成率、轮数、token 与耗时差距显著，持续评测还能把真实故障沉淀为可复跑回归题。
- **容易走歪的 5 个陷阱**：
  1. 只看总通过率或单次刷榜，不读失败轨迹、不做归因修复；
  2. 过早自研重型容器编排、通用沙箱平台或云看板；
  3. 不控变量（单次随机、不锁模型与思考档、透传本机环境或拷贝 `~/.cogent` 密文）；
  4. 拿旧浏览器临时探针充当长期全能基准；
  5. 只刷公开榜，过度拟合题库却未改善真实工程/办公体验。
- **止损底线**：复用业界现成底座与公开题库，首期只建薄无头驱动 + 统计/复评核；若连续迭代只能产出榜分，先按[逐题对照](../../evals/reports/README.md#逐题对照)查明缺少什么证据。发现题目或判分有误时修正评测，有产品差异时复现机制，证据不足时先说明哪项实验能区分解释。

## 2. 仓内历史实证复算与旧探针缺陷

### 2.1 历史浏览器 A/B 复算（暴露指标盲区与超时置 0 Bug）

复算[浏览器操作优化记录](工作区协同与浏览器操作/浏览器操作优化记录.md#L59)对应的 42 条本地记录（忽略目录 `tmp/browser-bench/tier3-b0b3-vs-785075f5.jsonl`，SHA-256 `a013711243fd709b7f20f9a7c7906ed1c04b5193d2b7589cc72eb65de2241564`，7 题 × 2 版 × 3 次，旧版逐题通过数按 `t01,t02,t03,t04,t05,t07,t08` 为 `2,3,1,3,3,3,3`，候选版均为 `3`）：

| 观察口径 | 旧版 | 候选版 | 说明 |
| --- | ---: | ---: | --- |
| 逐次通过 | 18/21 | 21/21 | 差异集中在 `t01` 与 `t03` |
| 每题 3 次至少过 1 次（`pass@3`） | 7/7 | 7/7 | **只看 `pass@k` 会漏掉全部差异** |
| 每题 3 次全过（`pass^3`） | 5/7 | 7/7 | 体现稳定性提升 |
| `t03` 填值正确但转录出现合成敏感标记 | 2/3 | 0/3 | 证明「任务完成」与「安全红线」必须分列 |
| `t04` 动态控件耗时中位数 | 12.667s | 19.791s | 两版全过，但候选版明显变慢（多余 `evaluate`） |
| `t05` 子框架提交耗时中位数 | 12.798s | 21.929s | 同上，须与成功率并列衡量版本取舍 |

**旧脚本统计缺陷实锤**：`t01` 旧版前两次耗时 31,681 ms、35,116 ms，第三次等满 120s 超时。旧脚本[初始化 `elapsedMs = 0`](../../scripts/probes/browser-bench/run-eval.mjs#L279-L287)、[返回后才计时](../../scripts/probes/browser-bench/run-eval.mjs#L357-L362)、[中位数接收 0](../../scripts/probes/browser-bench/run-eval.mjs#L418-L423) 且[传入全量样本](../../scripts/probes/browser-bench/run-eval.mjs#L544-L554)，导致把 120s 超时错当成 `0ms`（最快一次），错报中位数 31.681s。正确值应为：全样本中位数 **35.116s**（`[31.681, 35.116, ≥120]`），仅成功样本中位数 **33.3985s**。

### 2.2 一次运行必须分列多维判定

- **结果达成但工具冗余**：[b09](../../scripts/probes/browser-bench/full-eval-builtin.mjs#L27)（断言见 [#L585-L587](../../scripts/probes/browser-bench/full-eval-builtin.mjs#L585-L587)）与 [m04](../../scripts/probes/browser-bench/full-eval-im3.mjs#L22)（断言见 [#L569-L571](../../scripts/probes/browser-bench/full-eval-im3.mjs#L569-L571)）均命中准确发送，却多调用了 3 次与 6 次 `evaluate`；同时局部复测（2/3、4/5）不能混充整批严格全过（首轮 10/14、8/10）。
- **产物合格但超时未交付**：[AI 办公路线调研与实证](AI办公路线调研与实证.md#L154-L169) 中 DOCX 内容合格却在 600s 内未完成交付，须按超时失败处理并分列交付结果、产物质量与证据完整度。
- **不能复用现有探针驱动的原因**：[run-eval.mjs](../../scripts/probes/browser-bench/run-eval.mjs#L1-L80) 依赖 `executeJavaScript` 点 `aria-label`、拷贝本机 `%USERPROFILE%\.cogent` 的 `os_crypt` DPAPI 密文、无标准任务包与隔离沙箱；后续仅提取合成页面与可校验断言，不继承本机密文与自动放行逻辑（`tier1-determinism.mjs` 保留归工程测试）。

## 3. 仓内关键机制与参照仓源码实读

以下参照仓核验基准见根目录 [reference.lock.json](../../reference.lock.json)（2026-12 实读）：

### 3.1 Cogent 源码核验要点（直接决定 M0 驱动与计量实现）

| 源码位置 | 实读事实 | 对评测设计的硬约束 |
| --- | --- | --- |
| [harness.ts:135-150](../../tests/integration/_support/harness.ts#L135-L150) | `startEngine` 展开 `...process.env` 且默认共享 `tmpdir()/cogent-test-pi-domain` | 评测端**严禁复用**该 env 构造，必须从空环境按白名单构造并每试验独享 `PI_CODING_AGENT_DIR` |
| [host-main.ts:123-156, 276-285, 393-399, 481-495, 660-666](../../src/host/host-main.ts#L481-L495) | 凭据初始化只走 stdio；HTTP 默认关闭；WS 不广播桌面/浏览器等事件；缺 `COGENT_BUNDLED_*` / `COGENT_RUNTIME_RESOURCES_DIR` 静默缺失随包技能与工具链；`COGENT_DESKTOP_USER_DATA` 控制打印与 HTML 预览桥 | 无头入口首选 stdio，按[桌面装配](../../src/electron/main/host/manager.ts#L320-L332)显式核对资源，绝不伪设 `COGENT_DESKTOP_USER_DATA` |
| [interact-tools.ts:192-212, 294-315](../../src/host/runtime/interact-tools.ts#L294-L315) 与 [interaction-broker.ts:64-65, 385-445](../../src/host/runtime/session/interaction-broker.ts#L385-L445) | `ask_user`、`request_secret` 挂起等待宿主回填；`enter_plan` 免审即锁只读，需 `plan.respond({ approved: true })` 解锁 | 无人值守组须及时响应跳过/拒绝，写权限已预授权时须放行 `plan.respond` 防只读死锁，并对连续追问设上限 |
| [title-coordinator.ts:25-86](../../src/host/runtime/session/title-coordinator.ts#L25-L86) 与 [manager.ts:1463-1469](../../src/host/runtime/session/manager.ts#L1463-L1469) | 自动标题默认开启、失败不发独立 RPC；退出时 `usage.dispose()`（1467 行）先于 `cancelTitle()`（1468 行） | 受控组显式关标题；开启组须在关停前轮询 `inspect.entries` 等 `title.finished` 并读原始 JSONL 对账 |
| [run-coordinator.ts:709-736](../../src/host/runtime/session/run-coordinator.ts#L709-L736) | 文本长度截断时运行内自动注入 `AUTO_CONTINUE` 续写 | 轨迹摘要单列 `autoContinueCount`，避免隐藏额外计费请求 |
| [extract.ts:116-124](../../src/host/runtime/usage/extract.ts#L116-L124)、[worker.ts:137-151](../../src/host/runtime/usage/worker.ts#L137-L151)、[message-projection.ts:88-100](../../src/host/runtime/message-projection.ts#L88-L100) | 无定价行暂存为占位 `0`（`worker.ts` 另记 `unpriced`） | 严禁把占位 `0` 记成免费，按三层来源规则判定 `实报 / 估价 / unknown` |
| [office/tools.ts:106-110](../../src/host/runtime/office/tools.ts#L106-L110) 与 [skills/guard.ts:14-31](../../src/host/runtime/office/skills/guard.ts#L14-L31) | 办公工具调用前强制校验 `pdf`/`docx`/`pptx`/`xlsx` 技能实读凭据 | 关技能同时禁用了办公工具，测得的是「整包收益」而非纯提示词收益 |
| [browser/runtime.ts:481-494](../../src/electron/main/browser/runtime.ts#L481-L494) 与 [browser-control/tools.ts:73-96](../../src/host/runtime/browser-control/tools.ts#L73-L96) | 内置网络诊断会裁短网址；`batch` 最多 24 步且观察截图可选 | 不能拿内置诊断代替 `network.har`；与要求逐步截图的 Online-Mind2Web v2 存在结构冲突 |

### 3.2 参照仓源码对照

| 参照仓与版本 | 实读出处与事实 | Cogent 取舍 |
| --- | --- | --- |
| `pi` `b4afdddf44e0` | [shell.ts:171-182](../../reference/pi/packages/coding-agent/src/utils/shell.ts#L171-L182) 与 [bash.ts:214-239](../../reference/pi/packages/coding-agent/src/core/tools/bash.ts#L214-L239) 复制并传递进程 env；[tools-manager.ts:337-352](../../reference/pi/packages/coding-agent/src/utils/tools-manager.ts#L337-L352) 在 `PI_OFFLINE=1` 时跳过 `fd`/`rg` 下载 | 启动 Host 前即做 env 白名单隔离；离线容器预置目标平台 `fd`/`rg` 并实测 [find](../../reference/pi/packages/coding-agent/src/core/tools/find.ts#L175-L183)/[grep](../../reference/pi/packages/coding-agent/src/core/tools/grep.ts#L128-L137) |
| `deepseek-harness` `841f76d3c519` | [client.py:623-638](../../reference/deepseek-harness/python/sdk/src/deepseek_harness/client.py#L623-L638) 强制显式 home，[python-sdk.md:155-194](../../reference/deepseek-harness/docs/user/guide/python-sdk.md#L155-L194) 显示精简 profile 缺部分工具；[benchmarks/AGENTS.md:5-16](../../reference/deepseek-harness/benchmarks/AGENTS.md#L5-L16) 按用户路径测真实构建；[intent-cases.json](../../reference/deepseek-harness/packages/extensions/plugin-recommendations/evaluation/intent-cases.json) 测意图触发 | 借鉴其隔离 home、profile 能力核对与触发正负样本；不把工程微基准混入 Agent 能力评测 |
| `zcode` `a4b4445141eb` | [prompt-command.ts:353-399](../../reference/zcode/apps/zcode-cli/packages/cli/src/prompt-command.ts#L353-L399) 等待后台工作与通知回合结算后输出；[plugin-eval-docker.md:178-188](../../reference/zcode/docs/plugin-eval-docker.md#L178-L188) 记录无头组缺部分 MCP 工具 | 计分前必须等待关联后台子会话结算，并实查生效工具表 |
| `anthropics-skills` `e4bb5d960d87` | [validate.py:140-164](../../reference/anthropics-skills/skills/docx/scripts/office/validate.py#L140-L164) 对 DOCX/PPTX 做 XSD 校验，但 XLSX 分支直接跳过 XSD 并 `sys.exit(0)` | 办公评测绝不能只看退出码 0，须补公式重算、数值与版面检验 |

## 4. 业界框架与各能力域公开基准调研

### 4.1 编排框架与方法论选型

- **Harbor**（Terminal-Bench 官方底座）提供任务包规范（`instruction.md` / `task.toml` / Dockerfile / verifier）、本地 Docker 与云沙箱编排、内置 Agent 适配器和 ATIF 轨迹格式。pi 的 `>=0.84.1,<0.86.0` 限制用于有 MCP 服务的任务。这次无 MCP 的终端试水已运行 pi 1.5.2。判分环境可能默认共享容器，须按题核查。[适配器注册](https://github.com/harbor-framework/harbor/blob/v0.31.0/src/harbor/agents/factory.py#L63-L123) · [ATIF](https://github.com/harbor-framework/harbor/blob/v0.31.0/src/harbor/models/trajectories/trajectory.py#L12-L39) · [判分环境配置](https://github.com/harbor-framework/harbor/blob/v0.31.0/src/harbor/models/task/config.py#L587-L595)
- **Inspect AI**（英国 AISI）：纯 Python 组合式研究/安全评测框架（`Task` / `Solver` / `Scorer`）及本地 `inspect view` 审计工具，适合开放交付物裁判校准与轨迹审阅；首期不强绑，需要时再核验日志兼容性。
- **行业工程实践依据**：
  - [Anthropic《Demystifying evals for AI agents》](https://www.anthropic.com/engineering/demystifying-evals-for-ai-agents) 与 [基础设施噪声实测](https://www.anthropic.com/engineering/infrastructure-noise)：Outcome-first、三类 Grader 分层、能力集与回归集分轨、从 20–50 道真实故障起步。
  - [τ-bench](https://arxiv.org/html/2406.12045v1) 与 [配对分析](https://arxiv.org/html/2411.00640v1)：区分 `pass@k`（能力上限）与 `pass^k`（生产稳定性），同题配对差与题族重采样区间。
  - [GitHub Copilot Harness 评测实践](https://github.blog/ai-and-ml/github-copilot/evaluating-performance-and-efficiency-of-the-github-copilot-agentic-harness-across-models-and-tasks/)：固定同模型对照同系主力 Agent（Claude 对 Claude Code、GPT 对 Codex CLI），保留全部失败。
  - [Browser Use 裁判 Bug 复盘](https://browser-use.com/posts/llm-as-a-judge-eval-bug)：裁判漏读输出会制造虚假增益，因此必须保留冻结证据并支持双组离线复评。

### 4.2 各能力域公开基准速查

| 能力域 | 代表公开基准 | 关键版本与边界注意事项 |
| --- | --- | --- |
| **终端与编码** | **Terminal-Bench 4.1**、**SWE-bench Pro / Verified** | Terminal-Bench 4.1 含 GPU 题（首期选非 GPU 预登记子集），Harbor 0.31.0 为候选版本需实测锁定；SWE-bench Verified 存在[污染与错误拒绝问题](https://openai.com/index/why-we-no-longer-evaluate-swe-bench-verified/) |
| **办公文档** | **SpreadsheetBench 2 Verified**、**OfficeBench**、**GDPval**、**OSWorld** | SpreadsheetBench 2 Verified 共 247 题、不含图表、依赖锁 Python ≥3.13 与 Harbor 0.25.0（须与 0.31.0 分环境）；OfficeBench 测跨应用；GDPval 为专家盲评 |
| **技能（Skills）** | **SkillsBench 1.1** + 自建触发集 | 1.1 版共 87 题，使用 BenchFlow `>=0.6.3,<0.7`（Python ≥3.12），跑 `no-Skills` vs `curated-Skills` 配对差；另测自然触发与负例 |
| **MCP** | **MCP-Universe（Agent Track）**、**MCPMark Verified**、**MCP-Bench**、**LiveMCPBench** | 区分完整 Agent 榜与纯模型榜；部分场景依赖外部测试租户；MCPMark 默认跑自带 Agent，须换接 Cogent 客户端 |
| **浏览器** | **WebArena-Verified v1.2.3**、**REAL**、**Online-Mind2Web v2** | WebArena-Verified（全 812 / Hard 258）用 `agent_response.json + network.har` 确定性判分，但[网络轨迹不能证明前台展示](https://servicenow.github.io/webarena-verified/latest/evaluation/network_event_based_evaluation/#what-network-traces-cannot-validate)；Online-Mind2Web v2 要求逐步 `action + screenshot` 且 `thought: null`，与 Cogent 批量动作冲突，归 M3 可选 |
| **长上下文与子会话** | 参考 **LongMemEval-V2** + 私有确定性集 | 跨历史记忆分不能替代压缩保真与后台子会话调度验收 |

### 办公产物评分依据

四端办公专项处于规划阶段。选取与问题有关的交付物，固定同一题的材料、交付要求、模型、权限、时限与评分版本。每端保留原生工具。可参考[历史办公实测](AI办公路线调研与实证.md#73-独立验收与实测结果)设计反例。

| 参考方法 | 用在哪一步 | 需要另外核对 |
| --- | --- | --- |
| [OmegaUse-OfficeVal](https://github.com/baidu-frontier-research/OmegaUse-OfficeVal) · [逐题规则](https://huggingface.co/datasets/baidu-frontier-research/OmegaUse-OfficeVal) | 逐文件查能否打开、读取、编辑，再按题目细则记录得分与扣分。[Word 改稿示例](https://github.com/baidu-frontier-research/OmegaUse-OfficeVal/blob/main/data/rubrics/officeval_001.json)检查保留的标题和可编辑表格 | 有 6 个判分器依赖 Windows 上的 Microsoft Office。缺环境时标明未测，保留其他文件的有效结果 |
| [GDPval](https://openai.com/index/gdpval/) | 开放交付物按需交给领域专家匿名比较，交换展示顺序，保留优、平、劣和理由 | 单独核对关键事实、金额、落款、附件与编辑范围。内部评阅结果不作官方成绩 |
| [veraPDF](https://docs.verapdf.org/validation/) | 题目要求归档或无障碍时按指定 PDF/A 或 PDF/UA 规范检查 | 逐页看实际渲染，查缺字、裁切和错位。PDF/UA 还需人工核对非机器可验项 |
| [PPTEval](https://aclanthology.org/2025.emnlp-main.728/) | 内容、设计与叙事连贯性各评 1 至 5 分，注明问题页 | 独立检查演讲备注、可编辑对象及图表数据，避免整页图片蒙混过关 |
| [SpreadsheetBench 2 Verified](https://spreadsheetbench.github.io/blog/spreadsheetbench-2-verified/) | 用同版本引擎重算输入、参考和提交副本，按题目容差逐格核对 | 该版未覆盖图表，也不普遍要求公式存在。要求公式时另验公式，并改动输入检查跨表引用、图表联动和非目标区域 |

多文件任务逐文件报告质量，跨文件复核一致性。任务是否按时交付、耗时、Token、费用、重试和返工分别记录。同次请求只计一次，保留失败开销。原始判分与附加检查分开，核验轨迹和判分后再归因。

## 5. 统计器验收反例（费用未知与覆盖不足）

除[历史批次统计口径 §4.4](Cogent-harness-benchmark终端评测复测计划.md#44-给复审者的手算样例) 的 G1→G2 离线复评样例外，M0 统计器单测还须通过以下 **2 题 × 计划 `k = 3`** 混合反例（超时 120s）：

- **题 T1（无定价模型）**：3 次全成功（`30s / 40s / 50s`），`usage.cost` 缺失致账本落盘占位 `0`（`costFromProvider = false`，tokens > 0），判分与环境费 `$0.02 × 3 = $0.06`。
- **题 T2（定价已知 + 1 次容器 OOM 无效）**：`B1` 成功（`50s`，产品 `$0.10`，判分 `$0.02`）；`B2` 超时有效失败（`≥120s`，产品 `$0.15`，判分 `$0.01`）；`B3` 容器 OOM 属环境无效（时间无效，中止未回报用量 → 产品费 `unknown`，环境 `$0.01`）。

**唯一正确输出**（任一项偏差即判统计器缺陷）：
1. **分母**：计划 6 / 执行 6 / 有效 5 / 环境无效 1 / 补跑 0。
2. **有效一次成功率（按题等权）**：`(3/3 + 1/2) / 2 = 75%`（不可误算为按试验平权的 `4/5 = 80%`）。
3. **`pass@3` 与 `pass^3`**：T1 为 `1, 1`；T2 因 `n=2 < 3` 暂缺 → **完整批次两项均暂缺**，单列题目覆盖率 `1/2` 与合格子集结果（`1, 1`），不补零、不降为 `pass@2`。
4. **耗时中位数**：T2 有效样本 `[50, ≥120]` 仅报下界 `≥85s`；`B3` 时间无效不填 `0`。
5. **费用与每成功成本**：T1 的 3 笔占位 `0` 全部判 `unknown`（严禁报 `$0.00`）；整批报告已知产品小计 `$0.25` + 未知请求（T1 3 次 + B3）+ 已知判分环境费 `$0.10`，整批总额不可确定，**每成功产品成本暂缓**。

## 6. 可替代路线权衡

下表记录立项时的备选路线。实际进展见[终端扩测检查点](Cogent-harness-benchmark扩测12题方案与预检.md#5-r1r2-执行进度检查点2026-12-28已观测)。

| 路线 | 做法 | 优点 | 代价与适用时机 |
| --- | --- | --- | --- |
| **路线 A（立项时的默认设想）** | M0 建单一 `evals/cogent-runner` 与统计/复评核；M1 **并行试跑**「Terminal-Bench 非 GPU 子集（Harbor）」与「WebArena-Verified 自托管网页」 | 同时检验最受关注的终端基线与近期重点投入的浏览器操作优化 | M1 同时面对「Linux 容器跨平台构建」和「桌面 + 站点代理 HAR」两套基建 |
| **路线 B（单主干先跑透）** | M0 相同；M1 **只跑通** Harbor + Terminal-Bench 15–20 题无头闭环，桌面浏览器后移至 M1.5 | 前期基建与排障复杂度减半，最快产出第一份同条件横评与改前/改后决策 | 浏览器优化的标准化横评延后半个阶段 |

## 7. 本机环境核验现状（2026-12-25）

- **已具备**：Node `v24.23.0`、Python `3.13.18`、`uv 0.13.7`、Git，以及仓库自带的 Electron / Playwright / Chrome。
- **尚未安装**：WSL2 发行版尚未启用，本机 PATH 未检测到 `docker`、`podman`、`harbor`；远端 CI 与云沙箱配额尚未核验。
- **本机磁盘空间**：`C:` 盘仅余 **20.2 GB**（总 100 GB），`D:` 盘空余 **701.6 GB**（总 852.9 GB）。后续若在本机安装 Docker Desktop / WSL2，**严禁使用 C 盘默认镜像目录**，须在安装或设置中将 WSL2 数据与 Docker 虚拟磁盘指定到 `D:` 盘。
- **阶段结论**：当前零新增软件即可启动**离线 M0（`Cogent/evals/`，纯本地 Node 24 + 模拟端点）**及连接本机 Magpie 的轻量无头回归；进入公开容器套件实跑（M1+）前再配置 D 盘 Docker 或 Linux 容器机。

## 8. Harbor 0.31.0 原生能力核验（2026-12-26）

早期接入检查了安装、执行和判分，随后直接扩写本地汇总与看板，遗漏了拿同一批作业验证原生查看、对比、轨迹转换和重评。补评时也绕过了 Harbor 的 `TrialResult`，使两条可核对的评分无法被原生比较读取。以已归档的 40 条探索试验和 8 条试水试验重新验证。本次重评只运行官方判分器。

### 8.1 实测结果与采用范围

| 能力 | 已核验结果 | 采用范围 |
| --- | --- | --- |
| 查作业、单次记录、判分明细和产物 | 在进程内调用原生 Viewer。两批合计 46/48 条详情返回原试验 ID。试水 8/8 份判分明细与 `reward-details.json` 一致 | 日常排查用 `harbor view`。精简归档保存跨版本复查所需的配置与逐次指标。 [Viewer 入口](https://github.com/harbor-framework/harbor/blob/v0.31.0/src/harbor/cli/view.py#L341) · [判分明细接口](https://github.com/harbor-framework/harbor/blob/v0.31.0/src/harbor/viewer/server.py#L2523) |
| 跨作业对比 | 原生 `/api/compare` 将两个作业同时纳入，即使配置中的档位和时限不同。试水的两个恢复样本被显示为未完成且无平均分。两份补评 `result.json` 的 ID 无法解析为 UUID，且缺 `trial_uri` 与 `config` | 原生矩阵用于浏览。正式差值沿用同条件与共同题目校验。后续用 Harbor 模型写恢复记录，覆盖原始试验身份、产物与恢复出处。 [原生矩阵](https://github.com/harbor-framework/harbor/blob/v0.31.0/src/harbor/viewer/comparison.py#L12) · [试验校验](https://github.com/harbor-framework/harbor/blob/v0.31.0/src/harbor/viewer/scanner.py#L105) |
| 查看和导出标准轨迹 | 旧批 26 份、试水 6 份现有 ATIF 均通过 Harbor 模型校验。离线复用 Harbor 的 pi 转换器处理两份 Cogent 试水 JSONL，得到 19、30 步。两份转换结果均通过 ATIF 校验、可由原生轨迹接口读取，输入、缓存与输出 Token 合计均与原试验一致 | 接入时先复用上游转换逻辑。验证多会话、恢复、截断及 Cogent 自有事件。这个试验调用了上游私有方法，正式接线需评估接口稳定性。导出只实测到原生会话提取层，当前环境缺 HF 与 OTel 导出所需的可选依赖。 [pi 转换入口](https://github.com/harbor-framework/harbor/blob/v0.31.0/src/harbor/agents/installed/pi.py#L639) · [轨迹导出](https://github.com/harbor-framework/harbor/blob/v0.31.0/src/harbor/cli/traces.py#L11) |
| 用原产物重新判分 | `harbor trial regrade` 将 pi 的生产排程试验重评到新目录。三份 SQL 哈希逐份一致，重评与原判分明细完全一致，仍为 0 分、19/20 项通过，唯一失败项为 `sales_order_coverage_and_dates` | 具备独立判分环境与完整产物清单时优先用 `trial regrade` 或 `job regrade`。缺件、共享容器判分、从仍运行的容器取回产物这几个场景需各自验证。 [重评命令](https://github.com/harbor-framework/harbor/blob/v0.31.0/src/harbor/cli/trials.py#L1130) · [重评前置检查](https://github.com/harbor-framework/harbor/blob/v0.31.0/src/harbor/trial/regrade.py#L418) |
| 恢复和异地留档 | 源码确认 `job resume` 会按配置筛掉失败记录后续跑，默认筛选 `CancelledError`。`harbor upload` / `job download` 提供 Hub 存取入口，上传包含原始材料 | 先固化原记录，再用原生恢复运行。现有异地目标优先保留经过脱敏的精简档案。完整证据的存储位置、访问权限和取回能力仍待验证，当前仅核对了上传和下载的接口。 [续跑](https://github.com/harbor-framework/harbor/blob/v0.31.0/src/harbor/cli/jobs.py#L2834) · [上传范围](https://github.com/harbor-framework/harbor/blob/v0.31.0/src/harbor/upload/uploader.py#L80) |

判分文件已正确、汇总读错时，从已有证据重算报告。判分实现变化或需复验产物时，使用 Harbor 重新运行判分。0.31.0 的 `job summarize` 已移除。它提示的 `harbor analyze` 会另启 Agent 按 rubric 审阅轨迹，确定性核对使用原生结果、ATIF 模型及判分文件。 [命令行为](https://github.com/harbor-framework/harbor/blob/v0.31.0/src/harbor/cli/jobs.py#L3078) · [轨迹审阅实现](https://github.com/harbor-framework/harbor/blob/v0.31.0/src/harbor/cli/analyze.py#L247)

原生比较的平均耗时取单次试验 `finished_at - started_at`。排查 Agent 执行开销时用 `agent_execution` 或 Cogent 自身的执行计时，报告注明取值。 [Viewer 聚合](https://github.com/harbor-framework/harbor/blob/v0.31.0/src/harbor/viewer/server.py#L1861) · [当前归档取值](../../evals/scripts/summarize-harbor-job.py#L292)

从仓库根目录复验 pi 的生产排程判分，输出到新目录。

```powershell
$regradeSource = 'evals/runs/harbor-trial/trial-tb-cpu-2x4-low-1800s/production-planning__6BHMJ2p'
$regradeOutput = "evals/runs/harbor-regrade-audit-$([guid]::NewGuid().ToString('N'))"
& .\evals\.venv-harbor\Scripts\harbor.exe trial regrade $regradeSource `
  --task-path evals/datasets/terminal-bench-cpu-only/production-planning `
  --env docker --trials-dir $regradeOutput --trial-name production-planning-pi
```

### 8.2 本地实现的取舍

- **直接用原生入口**。平时先用 Viewer 查逐题结果、错误、判分子项和轨迹。历史 HTML 供离线查阅，其新功能由原生 Viewer 覆盖。重评优先用 Harbor、任务原版判分器及已保存产物。标准轨迹校验走 Harbor 模型。
- **保留产品特有的接线与核验**。保留 Cogent 无头驱动、`report_outputs`、`outputs.updated`、恢复以及原生日志。归档层负责核对计划与落盘试验、比较条件、计量覆盖，以及脱敏精简留档。对 `reward_valid` 和输入、缓存、输出总量先用 Harbor 模型已有语义。用量需要独立对账时追到客户端或网关原记录。
- **真实网关诊断逐项确认**。ATIF 能表达配置档位、时间戳、工具和用量，适配器决定哪些字段落盘。公开文档与仓库检索（`github.com/yetone/magpie`）确认：Magpie 默认在 `127.0.0.1:3425` 仅公开标准模型协议入口（`/v1/chat/completions`、`/v1/responses`、`/v1/messages`、`/v1/models`）与健康检查（`/api/hello`）；内部 `requests.db` / `usage.jsonl` 虽供其 UI/TUI 展示路由尝试、Token、缓存、TTFT 与 `reasoning_effort`，但**未提供已文档化的公开按试验查询 REST API**，且公开 issue 显示思考+工具调用轮次曾出现 TTFT/速度显示 `—` 的边界情况。因此不直接读取未文档化内部库；下一阶段若要对单题实跑做逐请求核验，应在 `127.0.0.1:3425` 前挂载可选、仅记录脱敏元数据（实际出站档位、状态码、重试、TTFT、总耗时与 `usage`）的回环透传代理。

### 8.4 2026-12-26 收敛与离线验收结果

- **两条恢复记录已对齐 Harbor `TrialResult`**：[reconcile-harbor-job.py](../../evals/scripts/reconcile-harbor-job.py) 新增 `repair_recovered_trial_result()`（保留原非 UUID 至 `legacyRecoveredTrialId`，生成确定性 UUIDv5，补齐 `schema_version` / `trial_uri` / `config` / `started_at` / `finished_at` / `reward_valid` / `verifier_environment_mode` 并过 `TrialResult.model_validate`）。实测两批 48/48 条试验通过 `JobScanner.get_trial_result()`。
- **Cogent ATIF 复用 Harbor `pi` 转换器已接线**：新增 [cogent_atif.py](../../evals/harbor/cogent_atif.py) 并开启 [cogent_agent.py](../../evals/harbor/cogent_agent.py) 的 `atif=True`（附 [test_cogent_atif.py](../../evals/tests/test_cogent_atif.py) 覆盖超时/中止/截断行、`custom` 事件、多会话子 Agent `trajectory_id` 不重复计入 `final_metrics`，以及两条历史 Cogent 试水转录）。
- **已修复 `regrade` 重复计费缺陷**：[summarize-harbor-job.py](../../evals/scripts/summarize-harbor-job.py) 与 [compare-reports.py](../../evals/scripts/compare-reports.py) 识别 `config.source_trial.action == "regrade"` 并排除出执行次数、Token、费用与耗时统计（单独记 `regrade_count` 与 `inherited_regrade_t_in`），附真实数据结构回归测试。

### 8.3 已知返工范围

`dd87a8e2` 引入汇总与对比，`a8ad206c` 又修了分组子项、异常和配对统计。以 `a8ad206c` 时的源码计，汇总、对比和中断对账共 1,360 行，其中 HTML 渲染函数所在区段 144 行。原生 Viewer 已覆盖日常浏览和对比展示，严格配对、离线精简留档与异常对账仍各有用途。900 秒探索批的作业首尾相隔约 4 小时 3 分钟。这是从 Harbor 记录复算的批次历时，额外工时、可避免的运行时间和模型费用尚无足够记录可单独核算。
