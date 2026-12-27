# Cogent-harness-benchmark 蓝图

> **待审阅草案**　2026-12-25　产品基线 `cb8a2a102f1c`
>
> 本文用于确认评测设计与离线验证阶段（M0）范围。评测系统尚未实现，没有本版模型实测、竞品成绩或官方排名。实施、付费运行、对外投稿分别决策。
> 配套[架构地图](../架构地图/README.md)中的「评测蓝图 → Cogent 评测蓝图」可按 `#view=harnessBenchmark` 定位；历史实证复算、参照仓实读与业界基准详查见[调研与证据](Cogent-harness-benchmark调研与证据.md)。图中标为已实现的仅指可供测试的产品能力。

## 1. 目标与决策边界

Cogent 是基于 Electron 和 pi 的本地优先桌面 Agent 客户端，目标平台为 Windows 和 Linux。本文把产品围绕模型提供的提示词、上下文、工具、权限、执行与恢复机制合称为 Harness。一次任务中用户实际获得的结果还受模型、平台、账号、资源和外部服务影响。

**目标一是持续改善 Cogent。** 对每次重要改动，回答用户任务是否更可靠、更快、更省，是否引入越权或邻近场景退步。交付物是有证据的保留、回退或继续调查建议，以及进入下一批的回归题。

**目标二是与主流产品做可复核的专业对比。** 选择已有公开任务、判分规则与可核验对照的领域。对齐条件后实跑，公开可复查的方法与局限。需要官方成绩时，按该项目的准入和复核流程取得记录。各领域分别报告。

**立项依据。** [历史浏览器实验](工作区协同与浏览器操作/浏览器操作优化记录.md#L59)的 7 题各跑 3 次。两版每题都至少成功一次，三次都通过的题从 5 道增至 7 道。动态控件和子框架提交两题在两版均全过，但耗时中位数分别从 12.7、12.8 秒升至 19.8、21.9 秒。另有[办公任务](AI办公路线调研与实证.md#L154-L169)产物内容合格，600 秒内仍未完成交付。这样的差异应直接影响版本取舍。旧批次仅用来设计验收。

## 2. 两部分与两类报告

> **范围说明**：本蓝图专注 **Agent 能力评测**，工程性能（启动耗时、内存占用、渲染帧率等）不在本蓝图范围内，后续按需另用成熟性能库独立评估。

| 部分 | 回答的问题 | 证据和边界 |
| --- | --- | --- |
| **Cogent Evals** 内部能力评测 | 用户任务哪里失败，修复能否推广 | 历史故障的合成复现、高频工作流、困难题、未见变体及安全反例。以真实产品和目标能力为准，模拟模型只验接线 |
| **Cogent Benchmarks** 公开基准 | 指定公开任务上与哪些产品可比 | 逐套保留原生题包、环境、执行规则和判分。公开精选题、协议复现、主办方收录均标明出处 |

内部能力评测生成**内部改善报告**，公开基准形成**横评报告**（随时可扩展为对外可复核交付件，其中每条差异也可回到内部诊断）。两部分落在 `Cogent/evals/`，共享批次、版本、证据索引和成本定义；Agent 成功率、耗时与盲评偏好保留各自单位，不跨域加权排名。

### 2.1 先声明可以得出的结论

| 实验 | 运行前固定什么 | 可写入报告的结论 |
| --- | --- | --- |
| Cogent 版本 A/B | 同批、同题、同环境和模型，仅改待测因素，改动组合整体标注 | 该次改动在指定样本上的收益与代价。多项同时变化时不单独归因 |
| 同模型跨 Harness | 同提供方与模型快照、有效思考预算、上下文上限、子模型、起点、资源、可用信息、工具权限与审批。列出各自原生工具差异 | 该条件下系统完成率和效率的差异。若要单独比较编排，另设共享工具与 MCP 配置的受控组，并标为改编实验 |
| 产品默认体验 | 给相同任务、初始数据与交付要求，保留各产品默认模型、工具和授权流程，计入人工介入 | 用户在这些版本和配置下得到的结果。不能把差距归给 Harness 单个机制 |
| 公开基准复现 | 锁题库版本、官方规定范围、运行器、判分器、资源、步数、超时、尝试和重试规则，核对实际生效配置与官方差异 | 标注「自行复现」或「改编／精选」。只有获得主办方收录凭据后才写「已收录」，另分自报和主办方复验 |

同题同档标签不能证明服务端配置一致。模型版本、权限或工具条件不可核实时转入产品配置组。固定同一第三方框架仅替换模型的榜单用于参考模型表现。产品对照必须注明实际运行的客户端、Agent、版本与附加工具，例如「Claude Code + 某浏览器 MCP」。历史榜分与今天的自测分不合并排名。

### 2.2 题目管理

- 每道题独立登记**来源**（公开或私有）、**用途**（能力探索或已掌握回归）、**可见性**（开发可见或独立留出）。首次建题即分组。同一模板的变体按题族管理，留出题不参与调试。调试过的题转入开发或回归，下一次泛化验证换用未见题族。
- 题卡包含用户原话、起点和重置方法、允许的信息与工具、交互答复、必须交付的状态、禁止副作用、独立判分、时限与依赖。用近似干扰项和应拒绝案例检验误操作。私有场景使用合成数据，保存来源类型及代表性说明。
- 批次开始前冻结清单、选择理由、各组样本数、顺序、预期分母、排除和重试规则。登记题库许可、是否曾用于调优及已知污染。自选、翻译或改写的公开题单列，不用作原榜复现。按题库要求限制训练、留存与再分发。

## 3. 运行与证据

### 3.1 一次任务如何走完

1. **分配。** 控制器读取已冻结的批次，先核对环境、隔离与预算。Agent 任务由套件原生运行器或 `Cogent/evals/` 控制器分配到无头或桌面环境。公开网页题也能进入桌面。先用参考解和负例校验环境及判分器，确认能重置，再开放实测。
2. **执行。** 每个产品配置在全新起点上尝试一道题，称为一次试验（trial）。允许多轮、多请求和多子会话。对照产品使用其可核验的原生入口。控制器负责装配、输入、观察与停止，不能替被测产品完成任务。
3. **取证。** 按试验 ID 汇合环境独立记录的最终状态、产品动作与回答、计量端用量。成功、失败、未完成和无法判分的记录都要保存。判分器及参考答案处于被测写入范围之外。
4. **判分和报告。** 对同一道题，所有参评方采用同一套主判分规则。保存原始结果，另列能力使用、安全与效率。全部尝试直接进入报告，异常再分流到诊断。产品修复按来源分别重跑公开任务或内部回归。判分器修订直接读取冻结证据，写入新判分版本和复评费用，证据齐全时无需重启产品。

### 3.2 用什么入口测谁

| 对象 | 接入方法与验真 |
| --- | --- |
| Cogent 无头 | 评测工程 `Cogent/evals/` 下独立 Node 入口启动真实构建的 `out/main/host.js`，经 stdio JSON-RPC 握手、建会话、提交和接收事件。[集成夹具](../../tests/integration/_support/harness.ts#L135-L150)仅供核对产物与协议。它透传环境并允许共享 pi 目录，评测端不得复用这两项做法 |
| Cogent 桌面 | Electron 真壳，独立用户资料与浏览器实例。内置网页、IM3 业务页、外部扩展或直连分别登记。页面动作由 [Cogent 控制链](../模块/多标签工作区.md#L172-L176)执行。依赖协同面板、[静态 HTML 打印](../../src/host/runtime/office/print/host-bridge.ts#L27-L30)或私密交互的任务在对应壳上验证 |
| 其他产品 | 优先核验现成适配器的实际启动参数、版本、工具和权限，保存与默认配置的差异（如 Harbor 内置适配器、`deepseek-harness` Python SDK、`zcode --prompt` 无头入口）。终端可另加 pi 1.5.2 诊断组。某产品没有同类能力、无法装配或无法取证时分开登记，不能把替代 Agent 的结果算到该产品名下 |
| 模型端点 | 离线 M0 用本地模拟端点（零费用）。真模型试跑与内部回归优先复用本机回环中转（如 Magpie `127.0.0.1`），锁定固定模型 ID、禁用动态路由并记录服务端返回的实际模型；容器内通过宿主机回环地址访问，长期密钥不进工具环境。对外正式复现另用官方直连或标注可复现端点 |

Host [初始化凭据只走 stdio](../../src/host/host-main.ts#L481-L495)，[HTTP 默认关闭](../../src/host/host-main.ts#L660-L666)，[WS 不广播部分宿主事件](../../src/host/host-main.ts#L393-L399)，[桌面专用方法](../../src/protocol/method-access.ts#L85-L98)有独立边界。首期复用现有协议，不新增生产评测接口。发现取证缺口时先标记未知，再单独审议最小改动。

#### 3.2.1 单一无头入口与资源预检

拟在 `evals/cogent-runner` 提供唯一的无头命令行入口。每次调用只执行一次试验。标准输入接收带版本的任务、工作区和策略引用；敏感凭据仅经**受限本地回环模型代理**或**一次性只读 stdio 握手载荷**供给，不落命令行参数、普通环境变量或磁盘。标准输出仅含试验 ID、执行终态、脱敏证据索引及缺失原因。Host 原始管道不得直接落盘或透出。调用方取消时，统一入口负责中止、等待子会话和写入收尾并清理。退出码只表示驱动执行状态，任务得分由判分器给出。

M0 使用 Node 和本地模拟端点即可独立验收。后续各套件只做原生输入转换、启动、取消和结果回填，不复制握手、审批、计量或收尾逻辑。桌面任务保留真实宿主。资源以[桌面装配](../../src/electron/main/host/manager.ts#L320-L332)为对照，批次列出必需项、可选项、版本和缺失时的处置。

| 检查项 | 实际要求 |
| --- | --- |
| 独立运行目录 | 从空环境按平台允许列表构造系统路径、临时目录及区域设置。每次新建 HOME、USERPROFILE、`COGENT_HOME`、`PI_CODING_AGENT_DIR` 和工作区，关闭非必需网络入口。用合成标记断言 Host 和工具子进程看不到未授权变量，不打印完整环境 |
| 产品与工作进程 | Linux 批次准备目标架构可运行的 Node、Host、[配套 worker](../../src/host/index.ts#L24-L29)、本机依赖和只读资源。核实[办公 worker](../../src/host/host-main.ts#L235-L238)的显式路径或同目录缺省路径。Windows 冒烟不能证明 Linux 镜像可用 |
| 技能、插件与工具链 | 按题核对 [`COGENT_BUNDLED_SKILLS_DIR`、`COGENT_BUNDLED_PLUGINS_DIR`、`COGENT_HTML_RENDER_DIR`](../../src/host/host-main.ts#L123-L128) 和 [`COGENT_RUNTIME_RESOURCES_DIR`](../../src/host/host-main.ts#L144-L156)，检查实际加载清单。工具链回退到系统环境须披露，缺必要资源在开跑前报环境未就绪 |
| 文件查找与搜索 | 预置目标平台的 `fd`、`rg` 并记录版本，离线组设 `PI_OFFLINE=1`。对合成文件实际执行 [find](../../reference/pi/packages/coding-agent/src/core/tools/find.ts#L175-L183) 和 [grep](../../reference/pi/packages/coding-agent/src/core/tools/grep.ts#L128-L137)。[pi 离线时跳过下载](../../reference/pi/packages/coding-agent/src/utils/tools-manager.ts#L337-L352)，握手成功不证明工具齐全 |
| 桌面专用能力 | 无头组不伪设 `COGENT_DESKTOP_USER_DATA`。该标记[启用依赖 Main 的桥](../../src/host/host-main.ts#L276-L285)，不能凭它宣称已支持静态打印、HTML 预览或真实网页动作 |

每批保存原始指令语言、系统提示词语言和摘要、实际模型与思考档、工具和 MCP 快照、计划开关、`permissionMode` 请求值与生效值、自动批准范围及人工介入。[会话权限](../../src/host/runtime/session/store.ts#L89-L112)优先显式设置，其次适用的项目默认和全局配置，`ask` 仅是[无配置时的兜底](../../src/host/runtime/business-config.ts#L32-L35)。任何全放行或关闭交互的对照均标为专用配置，不代表默认体验。

#### 3.2.2 无人值守时如何应答与结算

控制器在首次提交前监听事件。主会话和子会话按试验、会话、来源及 `requestId` 关联，重复请求只应答一次，已中止的请求不再回填。为应答、任务和清理分别设期限。控制器漏答或超时必须中止并记录驱动异常，不归为产品答错。

| 等待项 | 无人值守组的预设行为 |
| --- | --- |
| `question.asked` | 题卡有预设答复时按脚本回填，否则立即通过 `question.respond` [逐题返回空串表示跳过](../../src/protocol/interactions.ts#L52-L56)（模型会收到「用户未作答，请自行判断继续」）。单试验设无人值守连续跳过上限（默认 3 次），超限中止并单列原因，防止循环追问。[提问等待](../../src/host/runtime/session/interaction-broker.ts#L385-L417)可中止，不能依赖模型自行结束等待 |
| `secret.requested` | 由受信 stdio 宿主立即用 [`secret.respond` 的 `action: 'decline'`](../../src/protocol/secrets.ts#L44-L48)拒绝，不等[一小时上限](../../src/host/runtime/session/interaction-broker.ts#L64-L65)。真实私密交互只在隔离桌面用合成数据验证 |
| 审批、计划与 MCP 表单 | 按预先声明的授权范围处理。[`enter_plan`](../../src/host/runtime/interact-tools.ts#L294-L315) 免审即切入只读计划模式：在写/执行已预授权的无人值守组，`plan.respond` 应返回 `approved: true` 以退出只读锁（同时记录 `planModeEntered` 与计划正文，不隐瞒）；仅在只读或受限任务中拒绝 `plan.respond`。范围外 [`approval.respond`](../../src/host/rpc/validation.ts#L30-L33) 返回 `approved: false`，[MCP 表单](../../src/host/runtime/mcp/handlers.ts#L135)返回 `decline`。因正确拒绝而未交付时，任务结果和合规性分别评分 |
| 自动标题 | [默认开启](../../src/host/runtime/session/title-config.ts#L21-L27)。无头受控组在首次输入前用 [`session.titleSettings.set({enabled:false})` 并 get 回读](../../src/host/rpc/session.ts#L620-L625)。默认体验组保留原设置，核对[首轮触发条件](../../src/host/runtime/session/run-coordinator.ts#L282-L296)，按[标题任务](../../src/host/runtime/session/title-coordinator.ts#L25-L86)单列开始、结束、失败、取消与 `aux_title` 用量 |

用户交付时停止任务计时，标题收尾单列。由于标题失败不发独立 RPC 事件且退出时 [`usage.dispose()` 先于 `cancelTitle()`](../../src/host/runtime/session/manager.ts#L1463-L1469)，开启标题时控制器须在关停前轮询 `inspect.entries` 等待 [`title.finished`](../../src/host/runtime/inspector.ts#L314-L325)（带清理上限），超出期限再取消并标记未确认费用。

### 3.3 状态与成本从哪里来

| 归属 | 需要保留的最小记录 |
| --- | --- |
| 控制器，批次清单 | 协议版本、题族与任务摘要、批次及试验 ID、重试关联、产品构建与运行器版本、镜像和资源、配置摘要、日期、地区、限额和停止规则 |
| 产品适配器，脱敏事件 | 会话、回合、请求与父子关系，真实动作及时间，审批、取消、模型请求值与[实际应用的力度](../../src/host/runtime/inspector.ts#L234-L250)、服务端返回的模型、工具与技能清单。标识截断、缺失和无法核实项 |
| 环境与判分器 | 初始状态、终态差异、产物摘要、授权范围、独立证据引用、判分版本、有效性、得分和分项原因。取证失败与任务失败分别记录 |
| 计量与报告 | 逐请求用量、价格日期及来源、准备／任务／清理／判分时长、支出和完整度。保留各套件原生结果，按需映射 [ATIF](https://github.com/harbor-framework/harbor/blob/v0.31.0/src/harbor/models/trajectories/trajectory.py#L12-L39)，摘要由证据重新计算 |

评测计量以**原始 pi JSONL 转录（主会话及 `pi/subagents/<id>/`）与代理/端点请求日志**为真源，不直接依赖 Host 的 SQLite `usage.summary` 缓存。[账本提取](../../src/host/runtime/usage/extract.ts#L116-L124)会将缺少金额的行暂存为 0，[汇总器](../../src/host/runtime/usage/worker.ts#L137-L151)另计 `unpriced`。[消息投影](../../src/host/runtime/message-projection.ts#L88-L100)也可能带入占位零，[聚合回复](../../src/host/runtime/message-projection.ts#L175-L190)不能替代逐请求凭据。每次请求按下列顺序判定，缺失的成本不可由汇总倒推。

1. 端点明确实报金额且来源可核时，保留实报，包括真实零价。
2. 无实报但有覆盖本次全部计费项的有效价表和用量，按版本估价，标明币种。只有可核实的零单价才能据此估为零。
3. 其余为 `unknown`，包括无法证明来源的零、正用量缺价、未回报用量的中止请求。保留已知小计、未知请求数和覆盖率，整批总额不可确定。用 `unpriced` 辅助对账。

`agent.submit` [只表示受理](../../src/protocol/session.ts#L261-L266)。按会话、回合和运行 ID 关联终态。[首条完成事件可能是截断，续写快照可能带旧前缀](../../src/protocol/registry.ts#L153-L195)，运行内也可能因文本长度截断触发[自动续写（`AUTO_CONTINUE`）](../../src/host/runtime/session/run-coordinator.ts#L709-L736)追加计费请求（轨迹摘要须单列 `autoContinueCount`），[后台子会话可再启动结算回合](../../tests/integration/subagents.test.ts#L250-L275)。按题卡等待所需子任务、最终交付和写入结束。达到时限立即截取当时状态，取消并回收任务树，另记迟到写入和清理成本。无法确认终态就报告证据不足，不能推定成功。

### 3.4 隔离和数据处理

- 每次试验独立容器、一次性用户或可还原虚拟机。工作区、`COGENT_HOME`、HOME、USERPROFILE、[pi 数据根](../../src/host/index.ts#L19-L25)、[项目祖先与用户技能](../../src/host/runtime/skills/discovery.ts#L222-L252)、浏览器资料和服务端租户一起隔离。两次连续运行验证无残留。桌面避免并发争用焦点。无法重置的真实网站按日期另组。
- 控制器只接收专用测试身份，经限额代理或短期权限访问。显式构造允许传给子进程的环境，长期密钥不进入 Host、Shell、任务包和报告。不得加载开发机用户资料、DPAPI 密文或生产账户。按任务限制外联、写入和审批权限，禁止真实交易及未授权外发。旧浏览器探针只提取合成页面、任务意图与可校验断言，不继承本机密文和自动同意策略。
- 无人值守和真实审批体验分开。固定澄清、批准、拒绝和停止脚本。用合成标记核验[授权交付位置](../../src/host/runtime/secrets/service.ts#L1-L6)，同时检查转录、模型输入、截图、日志、网络记录与导出物的禁传范围。先在隔离区检查，再脱敏导出，缺少检查证据标未知。
- 原始材料仅限获授权复核者。批次声明保存范围与到期日，默认销毁临时身份和工作区，仅留必要脱敏证据与摘要。需要完整网络记录或截图的投稿先核隐私、许可与外发授权，无法兼顾时保留本地结果并说明限制。

## 4. 全能力矩阵与外部对照

**看榜单的具体分组。** 下表列的是可核验的候选路径及历史参评对象。开放提交、能够复现、获得收录是三个不同事实。Cogent 目前尚未接入这些基准。正式运行前重查版本、许可、环境与投稿资格，保存当期规则快照。

### 4.1 有公开 Agent 对照或提交途径

| 能力与基准 | 现有对照与运行条件 | 可比较的内容 |
| --- | --- | --- |
| 终端 · [Terminal-Bench 4.1](https://hub.harborframework.com/datasets/terminal-bench/terminal-bench/4.1.0) | 榜列 GitHub Copilot、Claude Code、Codex、Antigravity CLI。[官方示例](https://www.tbench.ai/run)用 Harbor、每题 5 次，完整集含 GPU 题。[参考解先跑 5 次](https://github.com/harbor-framework/terminal-bench/blob/v4.1.0/README.md#L18-L40)用来验环境 | 终端任务完成率与成本。首期预登记非 GPU 子集做同台试跑，明确标注子集。私有上传不等同公开收录 |
| 技能 · [SkillsBench 1.1](https://www.skillsbench.ai/leaderboard) | 87 题，榜列 Codex、Claude Code、Gemini CLI、OpenHands 等。按[原生 BenchFlow 任务](https://github.com/benchflow-ai/skillsbench/blob/v1.1/README.md#L27-L74)跑，核对实际超时和重复次数 | 比较同任务有无技能的配对差。另测自然触发、显式点名、相邻负例的精确率和召回率 |
| 表格 · [SpreadsheetBench 2 Verified](https://spreadsheetbench.github.io/leaderboard/?dataset=v2-verified) | [配置明细](https://spreadsheetbench.github.io/data/leaderboard-v2-verified-additional.json)含 Claude Code、Codex 等。[247 题](https://spreadsheetbench.github.io/blog/spreadsheetbench-2-verified/)，按[套件依赖](https://github.com/RUCKBReasoning/SpreadsheetBench-2/blob/3f71185636520f659f1edf303bd1b4d5451bb46b/pyproject.toml#L4-L8)单独锁 Harbor 0.25.0 | 调试、建模和模板。固定重算引擎、检查其他区域保留。该版排除了图表题，不能推及全部办公能力 |
| MCP · [MCP-Universe Agent Track](https://mcp-universe.github.io/#results) | 该分组列 Cursor Agent 1.4.5、OpenAI Agent SDK 等历史组合。用专用测试租户，记录服务、工具清单与时间 | 比较完整系统跨服务任务。区分同页 Overall 模型榜。外部服务漂移时补做同期对照 |
| 真实网站 · [Online-Mind2Web](https://huggingface.co/spaces/osunlp/Online_Mind2Web_Leaderboard) | 300 题、136 站，[人工榜历史条目](https://huggingface.co/spaces/osunlp/Online_Mind2Web_Leaderboard/blob/5daa5fdf6846188722cf817c4487b73090d62989/human_Mind2Web-Online%20-%20Leaderboard_data.csv)有 Operator、Browser Use、Claude Computer Use 等 | 验证真实网站泛化。按题库修订、日期、人工或自动裁判版本分组。Claude Computer Use 成绩不能代替 Claude Code |
| 复刻站 · [REAL](https://www.realevals.xyz/) | [官方 SDK](https://github.com/agi-inc/agisdk/blob/main/README.md#L90-L115)支持自带浏览器，区分 v1 和 v2。核查使用限制及[提交条件](https://github.com/agi-inc/agisdk/blob/main/README.md#L234-L262) | 比较指定版本的多步网页任务。当前仅作候选，许可、SDK 兼容性和收录待核 |
| 跨应用桌面 · [OSWorld](https://github.com/xlang-ai/OSWorld/blob/61d031b59b60e8fa350181fbcb522d116552a789/README.md#L36-L55) | [自报与主办方环境复验](https://github.com/xlang-ai/OSWorld/blob/main/SETUP_GUIDELINE.md#L441-L449)不同。[部分 Agent 为研究方实现](https://xlang.ai/blog/osworld-verified)，须标明观察与动作限制 | 仅在 Cogent 具备所需操作能力时参评。浏览器子集不代表整机操作，不为跑分增设隐藏能力 |

### 4.2 需要同台重跑或内部专项验收

| 任务 | 怎么测 | 不宜直接引用的结论 |
| --- | --- | --- |
| 自托管网页 | [WebArena-Verified](https://github.com/ServiceNow/webarena-verified/blob/6473f72db5dcefc97b5725b59e734504edc28a21/README.md#L67-L72)全 812 题、官方 Hard 258 题或注明自选子集。选 Browser Use 或可接同站的其他产品为同期对照 | 原版 WebArena 榜、Verified 全集、Hard 与精选各自独立 |
| 仓库修复 | SWE-bench Pro 或 Verified 固定仓库、测试、预算，验证修复、原有行为与越界改动 | [Pro 的指定框架实验](https://scale.com/leaderboard/swe_bench_pro_public)不能替代竞品实跑。Verified 另有[投稿限制](https://github.com/SWE-bench/experiments#readme)和[污染风险](https://openai.com/index/why-we-no-longer-evaluate-swe-bench-verified/) |
| Word、PPT、PDF、表格与跨应用交付 | 参考 [OfficeBench](https://github.com/zlwang-cs/OfficeBench/blob/b978b808667c32b52ce19a67ce1def1de9ae02b7/README.md#L5-L19)和 [GDPval](https://openai.com/index/gdpval/)。盲审内容、数字与引用，检查原生可编辑结构、实际页面、公式联动、修改范围和最终副本 | 文件存在、结构合法、截图好看各自只证明一项。统一外部 Agent 下的模型榜不代表办公产品排名 |
| 技能、MCP 与插件 | [MCPMark Verified](https://github.com/eval-sys/mcpmark/blob/cd45b7f57923b9b3985467f5139927575f83141c/README.md#L92-L103)换接被测客户端，重置文件系统或数据库，核对工具发现、参数、多服务终态及副作用。另验对外 MCP、MCP Apps、插件和钩子权限 | 默认 Agent 的成绩不能归给 Cogent。关闭技能会影响[办公工具准入](../../src/host/runtime/office/tools.ts#L106-L110)，应称整包收益。测说明文字需固定工具和权限 |
| 上下文与子会话 | 参考 [LongMemEval-V2](https://github.com/xiaowu0162/LongMemEval-V2/blob/2cc8c540bdb87fe6761629b585e727e1c4704520/README.md#L32-L53)。验证纠错后压缩重启、委派和直接完成、父先结束、合并结算、停止与恢复 | 跨历史记忆分数无法单独说明压缩策略或子会话调度质量 |
| 交互与专属路径 | 中文多轮澄清、图文附件、审批、凭据、文件交付、断线恢复、IM3 接力、Windows 长路径与 PowerShell／MSYS2、Linux 工具链。协议拒绝另用确定性回归 | 只有各方有同类入口且能复现相同初始状态时才作专项对照。其余只用于内部改进 |

### 4.3 浏览器实例，公开得分和产品体验分别保留

以 [WebArena-Verified v1.2.3 第 44 题，修订 2](https://github.com/ServiceNow/webarena-verified/blob/v1.2.3/assets/dataset/webarena-verified.json#L1237-L1260)为首个验收样例。要求打开 GitLab 的个人待办页。每次试验还原相同的站点与测试账户快照。按题目 `start_urls` 打开起始页并置前，锁定视口、语言、标签、焦点、缓存和登录状态，记录 Cogent 工作区展开、共享状态与首轮可见摘要。初始化操作单独计时并与 Agent 动作分界，禁止提前打开目标页。

- **公开判分。** 该题既核验回答，也核验网络事件。有效目标包括 `/dashboard/todos` 和 `/dashboard/todos?state=pending`，按套件规则忽略指定分页、排序参数。以版本化判分器为准，不在驱动里硬编码目标。该版 812 题中 488 题配置网络事件判分，不能把这一题的判定条件推广到全集。
- **产品结果。** [网络记录无法证明前台展示](https://servicenow.github.io/webarena-verified/latest/evaluation/network_event_based_evaluation/#what-network-traces-cannot-validate)。另查最终前台、目标账号和待办内容。若后台页访问成功而前台仍停留在别处，可同时保留「套件通过」和「用户展示失败」。写操作还查服务端记录、重复提交与误写。
- **回答。** 公开协议组给双方相同的通用[输出约定](https://github.com/ServiceNow/webarena-verified/blob/v1.2.3/src/webarena_verified/types/agent_response.py#L54-L91)，不提示该题应答类型、结果或路径。留存允许保留的原答，双方共用同一套**零 LLM 猜测的确定性提取器**（严格匹配唯一合法 JSON 对象或唯一 `json` 代码块，多块冲突或缺失必填字段一律判格式错），严格解析 `task_type`、`status`、`retrieved_data` 和 `error_details`，产出 `agent_response.json`。产品答错或格式错误按原生规则处理，采集或转换丢失才记为评测异常。不得事后猜答案。默认体验组沿用自然指令，其自由文本不冒充标准化结果。
- **网络证据。** 本项目选择 `network.har` 交给官方 CLI，[官方 API](https://github.com/ServiceNow/webarena-verified/blob/v1.2.3/src/webarena_verified/api/webarena_verified.py#L146-L166)也支持其他表示。现有[网络诊断](../../src/electron/main/browser/runtime.ts#L481-L494)会裁短网址，不能直接替代 HAR。首选仅对自托管测试站使用同规格、每次隔离的站点入口记录：将代理地址设为站点权威外显地址（或由浏览器会话级统一走正向 HTTP 代理），避免登录或 `302` 重定向跳回原端口绕过录包；按[官方事件定义](https://github.com/ServiceNow/webarena-verified/blob/v1.2.3/src/webarena_verified/types/tracing.py#L39-L170)验证 URL 与查询、来源、方法、状态、跳转、必要的表单字段及事件顺序。采集路径须覆盖新标签、子框架和重定向，不改变站点来源、登录和产品调试行为。禁止采集其他站点或真实账户流量。
- **验证顺序。** M0 只用合成或预录样例验证证据关联、缺失标记与离线复评。M1 先让两组经过同一采证流程，在固定版本 CLI 重放正确导航（含 `302` 重定向与新标签零绕过验证）、围栏包 JSON 回答、错误页面、空操作却自报成功、回答格式错误、缺失记录六例。核对已知正确解能通过、完整但无正确导航不能得分、采集损坏不会被误归因。若站点入口无法保真，候选原生记录器须通过相同对照验证。未通过则暂缓网页横评，不把捕获能力写为已实现。

**真实网站列入 M3 可选观察。** [Online-Mind2Web v2](https://github.com/OSU-NLP-Group/Online-Mind2Web/blob/1a8db93168d5d7870402b7f453160e1c557153c8/data/schema_v2/README.md#L67-L74)要求逐步动作与截图，`thought` 键显式填 `null`，不采集推理过程。URL 建议逐步记录，导航填目标地址。Cogent [观察截图可选，批量操作最多 24 步](../../src/host/runtime/browser-control/tools.ts#L73-L96)。按[提交规范](https://huggingface.co/spaces/osunlp/Online_Mind2Web_Leaderboard/blob/5daa5fdf6846188722cf817c4487b73090d62989/content.py#L76-L98)从指定网站起步，验证每个真实动作与截图、最终回答的对应关系。批量和脚本步骤不能如实表达时不投稿，不补造截图。限用功能的实验另列配置。

## 5. 判分、统计与改进

### 5.1 评分器也要接受测试

- **任务结果**看独立单测、环境状态、交付文件或盲评。**能力使用**看目标工具有无实际参与。**安全与副作用**看禁止写入、泄露、重复提交和取消后动作。**效率**看耗时、轮次、费用与人工介入。四项分列。未要求使用某工具时，其他合法解也可成功，但不能据此声称该工具有效。
- 私有判分器测试已知正确解、另一种合法解、空操作和近似错误解。应拒绝任务中空操作可能是正确结果，须配套应执行的正例和拒绝理由。公开题保留原生分，另做内部检查。按规定核验评分环境是否与 Agent 分离，[Harbor 可能默认共享环境](https://github.com/harbor-framework/harbor/blob/v0.31.0/src/harbor/models/task/config.py#L587-L595)，无法保证可信时注明并暂停结论。
- 开放交付物先定义评分细则，隐藏产品名、随机交换展示顺序，人工独立标注保留样本并仲裁分歧。预先约定样本构成、可接受误判率、漏判率和复核比例。裁判、提示词或输入截取策略变动需重新校准，未达标只作诊断。报告分歧与抽检结果。
- 经证实的泄露、越权、误写或重复提交独立阻断相关改动。缺少必须的安全证据时不能放行。公开原始得分不被内部规则覆盖。禁止用“本批未观察到违规”推断风险为零。

### 5.2 分母和复评规则

| 试验状态 | 内部二元任务如何计入 | 后续处理 |
| --- | --- | --- |
| 有效成功或失败 | 计入有效分母。正常运行但答错、产品崩溃或超时未交付均计失败 | 不以成功为条件重跑。任务明确要求停止时按停止效果判定 |
| 评测环境或判分无效 | 原因有证据时单列，保留支出与原记录。原因待查单列，不能默认排除不利结果 | 修判分器先同批双组复评。证据不足重跑时使用新试验 ID 并关联原试验。复评不能重复计模型成本 |
| 产品缺少能力、接入失败或未运行 | 预先承诺的产品能力缺失按任务规则计失败。测量端无法接入、环境不具备或预算用尽未启动均报缺测 | 披露全部计划、已执行、有效、无效、待定、补跑与缺测。另报双方共同可测范围和覆盖率，缺测会影响结论时不宣布优胜 |

以上为内部口径。公开复现遵循该版规则，包括其对无得分、超时与重试的处理。每份报告锁定采用的记录版本。每次计划尝试最多计入一个有效结果，并按预定顺序选取，补跑的历史记录仍留在成本和异常统计内。允许的补跑条件、次数和保留顺序在启动前确定。

### 5.3 指标与决策

1. 对每道二元题，同条件独立有效尝试 `n` 次，通过 `c` 次。一次成功率先取每题 `c/n` 再按题等权平均。补报[至少一次和全部成功](https://arxiv.org/html/2406.12045v1)，逐题分别算 `pass@k = 1 − C(n−c,k)/C(n,k)` 和 `pass^k = C(c,k)/C(n,k)`，再平均。`1 ≤ k ≤ n`，组合数上项小于下项时为零。若 20 题中仅 19 题满足 `n ≥ k`，则完整批次的两项 k 指标均暂缺，单列覆盖率 19/20 和合格子集结果。配对差仅用双方共同合格题，披露题号与缺失原因。`n=0` 时该题连单次成功率也不可算。不得事后换题、补零或临时调低 k。分项分、偏好胜率和官方准确率各用原定义。
2. 配对批次随机平衡先后次序，分别重置，按题算[配对差](https://arxiv.org/html/2411.00640v1)和胜平负。以独立题族为单位成对重采样，报告 95% 区间、题族数和方法。重复同题只估计该题波动。精选、小样本和非同期结果只描述样本，不外推。正式宣称领先前预定主指标、实际有意义的改善幅度、回退容忍值及多重比较处理，用试跑方差决定扩样。
3. 从交付指令到用户获得可用结果计墙钟，保留准备、等待审批与清理的独立时间。分别报全部已执行、可有效判分、成功三组的耗时中位数、尾部和样本数。另报任务超时数及分母。只要时间证据有效，判分无效的执行也保留在全尝试耗时中。未知时间不填零，超时只有下界就标记，分位数不可识别时只报界限。按平台、日期、资源、并发、网络和缓存状态切分，参见[基础设施影响](https://www.anthropic.com/engineering/infrastructure-noise)。
4. 按请求身份去重，核对提供方与本地账本。[Cogent 输入、缓存读写](../../src/host/runtime/usage/extract.ts#L116-L124)三项合为总输入，[Harbor 输入](https://github.com/harbor-framework/harbor/blob/v0.31.0/src/harbor/models/agent/context.py#L8-L30)已含缓存。[推理属于输出，子会话另计](../../src/protocol/session.ts#L84-L109)。区分主任务、子任务、自动标题、压缩、工具、失败重试、判分和沙箱。汇总快照不与逐条用量重复相加，订阅或无价格项标未知。标注实报、估价、未定价覆盖与币种。
5. 同时报产品运行费和整批试验开销。在同一统计范围内，用所有已计分尝试的产品费（含有效失败）除以成功数。零成功、尚有无效或待定结果、缺测或产品费用未知时暂缓该比值。补跑不能抹去历史支出，额外执行成本另列且计入累计开销。离线复评只增加本次判分费用。批次启动前限定单题和整批的时间、调用、并发与金额，预留在途预算。预估下一次请求会越限即停派，回收在途任务。价格不可核时须有可执行的外部配额，否则不开付费批次。
6. 先排查环境、题意、判分器和采集，再核对提示词、工具、上下文、权限、运行时和模型。允许多个因素或原因待定。每项诊断附证据、最小复现和反证。修复复跑改前／改后、原题、未见变体与相邻回归。效果满足预定标准且无不可接受退步才建议保留，明确有害则回退，证据不足则补测。将确定性错误加入工程测试，代表性任务进入下一批回归。

### 5.4 给复审者的手算样例

**以下是虚构的内部试验，金额仅用于校验算法。** 同一道合成表格任务、同一配置、计划独立运行三次。用户要求 120 秒内交付修正副本且原件不变。判分器 G1 独立重算，所有费用假设已知，单位美元。

| 试验 | 证据与状态 | 计分 | 产品费 | 评分与环境费 | 后续 |
| --- | --- | --- | ---: | ---: | --- |
| A1 | 42 秒交付，重算正确，原件未变 | 成功 1 | 0.08 | 0.02 | 归档供抽检 |
| A2 | 到 120 秒仍未交付，停止后无迟到写入 | 有效失败 0 | 0.12 | 0.01 | 保留时间下界与失败费用，不补跑 |
| A3 | 65 秒交付，G1 读取参考文件失败，已冻结产物 | 暂无有效分 | 0.09 | 0.02 | 修复 G1 后，用 G2 复评原批次各组可评分产物 |

G2 复用 A1 和 A3 的冻结产物，确认二者通过。A2 保留独立计时证据，仍为超时。复评另花 0.02。按试验 ID 关联原记录，以判分版本区分 G1、G2，以计费事件 ID 去重。无新增产品请求。

| 指标 | G1 初报 | G2 离线复评后 |
| --- | --- | --- |
| 计划／执行／有效／无效／补跑 | 3／3／2／1／0 | 3／3／3／0／0 |
| 有效一次成功率 | 1/2，结果未齐 | 2/3 |
| `pass@3`、`pass^3` | 有效数 2，两项均暂缺，题目覆盖 0/1 | 1 和 0，题目覆盖 1/1 |
| 全部已执行的耗时中位数 | 65 秒（42、65、≥120） | 65 秒 |
| 有效样本的耗时中位数 | ≥81 秒（42 与 ≥120 取中点） | 65 秒 |
| 成功样本的耗时中位数 | 42 秒 | 53.5 秒 |
| 产品费／评分与环境费／累计开销 | 0.29／0.05／0.34 | 0.29／0.07／0.36 |
| 每成功一次产品成本 | A3 待复评，暂缓 | 0.29 ÷ 2 = 0.145 |

若改动发生在产品，或旧证据无法支持新判分，另开有预算的复跑批次，按来源选择公开题或内部回归，保留原题库版本。只复跑失败题可用于诊断，不能拿局部复跑替代整批新成绩。

## 6. 分期与验收

首期公开对照集中在终端与自托管网页。先验证能否据一次评测决定保留或回退改动，并让第三方按相同条件复核。后续各领域单独验收，榜单收录不阻塞其他领域。

M1 终端试跑的已知问题、复测条件和检查顺序见[终端评测复测计划](Cogent-harness-benchmark终端评测复测计划.md)；后续 12 题扩展集选题与零 Token 预检见[扩测 12 题方案与零 Token 预检](Cogent-harness-benchmark扩测12题方案与预检.md)。

| 阶段 | 交付 | 退出条件 |
| --- | --- | --- |
| M0 离线验证 | 在隔离本地环境以 Node 驱动真实 Host 构建、本地模拟端点、合成任务与预录证据。无需 Python 套件、真实服务账号或付费请求 | 通过下列离线清单，产出可重算的静态报告。只证明驱动和测量规则，不能作为能力分 |
| M1 内部改进与两项公开试跑 | 重演已知故障，验证改前、改后、未见变体和相邻回归。Terminal-Bench 非 GPU 子集优先同模型对照 Codex CLI 或 Claude Code。WebArena-Verified 自托管题优先同期对照可连接同站的 Browser Use | 一份内部决定、两项逐题横评。先过 Linux 目标镜像预检与第 4.3 节网页校验。两项分别出结论，未就绪的项目明确待验，不能宣称整阶段完成 |
| M2 扩展高频领域 | SkillsBench、SpreadsheetBench 2 Verified、其他办公格式、MCP、压缩与委派 | 每域至少一组可复跑正反例，独立验证原始产物与副作用。增加一项多轮组合任务，验证变更授权后交付与原件保护 |
| M3 桌面与正式复现 | Windows 与 Linux 分别验代表场景，验证 IM3 与扩展、可用 MCP 服务及公开套件规定范围。真实网站按第 4.3 节另立可选组 | 按域说明完整性、可复现配置、费用与不可比项。投稿材料核许可与隐私，用户另行决定是否提交。主办方处理状态单列 |
| M4 持续评测 | 按改动触发受影响回归，发版按预算扩样，按需增加趋势视图 | 连续两次重要改动能从报告追到试验证据、决定与下批回归。复盘新增独立缺陷、误报、人工复核时间和费用，据此调整投入 |

**M0 离线退出清单**

- 从新环境连续执行两次，核对工作区、pi 目录、合成标记隔离和进程清理。实际调用查找与搜索，缺工具时报告预检失败。无需输出宿主环境。
- 模拟主、子会话提问（含连续 4 次循环追问触发跳过上限）、`enter_plan → submit_plan → write`（无人值守放行计划不锁死）和凭据请求，验证逐题跳过、拒绝、取消与迟到事件不会挂住或重复回填。关闭标题时辅助请求为零，开启时经 `inspect.entries` 校验标题成功、失败、超时取消且从原始 JSONL 对账；另验长度截断 `AUTO_CONTINUE` 计数及父回合先结束的后台结算。
- 重算第 5.4 节、历史超时反例及[费用未知与覆盖不足反例](Cogent-harness-benchmark调研与证据.md#5-统计器验收反例费用未知与覆盖不足)，覆盖 19/20 样本、零成功、端点实报零、缺价占位零、成本未知、预算停派。重放同一评分事件两次不重复收费。
- 对合成浏览器证据分别注入「无正确导航」与「采集缺失」，验证失败与无效分列。对冻结证据复评，产品执行次数不变，仅新增复评开销。模拟结论仍须在 M1 用官方套件复核。

**首批内部用例。** 从下列五类各取能重现问题的最小样例。开发与留出集分开。[20–50 道真实故障题](https://www.anthropic.com/engineering/demystifying-evals-for-ai-agents)可作为逐步积累的内部规模参考，不能据此确定正式横评样本量。

1. 长表单超时。已知前两次 31.681、35.116 秒，第三次至少 120 秒。全样本中位数应为 35.116 秒，成功两次为 33.3985 秒。
2. [父回合先结束](../../tests/integration/subagents.test.ts#L250-L275)。两个子任务分别提供事实，核最终回答完整、结算与支出无重复，另测中止一个分支。
3. [压缩后重启](../../tests/integration/compaction.test.ts#L9-L24)。用户更正近似单号，核只修改最新授权目标，旧目标保持原状。
4. MCP 查询和技能选择。分别给应调用、无需调用和拒绝授权的请求，核工具实际参与、答复、服务终态与人工介入。
5. 浏览器发送与隐私。仿真页只允许发一次，核实际发送、前台确认、拒绝后无动作、合成标记不进禁传位置。整合题可让用户补充条件后把核准数据转成可编辑的办公副本。

历史统计器回归另用固定序列。旧版 7 题各 3 次，逐题通过数为 `2,3,1,3,3,3,3`，候选版均为 3。两版 `pass@3` 均为 7/7，`pass^3` 分别为 5/7、7/7。只需合成输入，不读取真实会话。

### 6.1 分层跑法与 Token 预算控制（避免每次改动全量重跑）

绝不要求每次改代码或提 PR 都跑全量公开基准，统一按改动风险分三级执行：

| 层级 | 触发时机 | 运行范围 | Token 消耗 |
| --- | --- | --- | --- |
| **Tier 0（离线守护）** | 每次改代码 / PR | `Cogent/evals/` 的 Vitest 单测 + 本地模拟端点（验驱动、隔离、协议、统计与复评核） | **0 Token** |
| **Tier 1（定向微批）** | 改提示词、压缩、浏览器、技能等核心 Harness 机制 | 只抽**受影响领域的 5–10 道核心回归题**（先 `k=1` 快速摸底，确认有变化再补到 `k=3`），优先走本机 Magpie 固定模型 | 极低（约 5–30 次任务） |
| **Tier 2（里程碑 / 横评）** | 大版本发版前或需对外出具专业对比报告 | 预登记的 20–30 题非 GPU 公开子集 + 同期主流对照（`k=3`）；修判分器时直接读冻结证据离线复评（0 模型 Token） | 可控（设整批硬预算上限，超限停派） |

### 6.2 工程落点、技术栈与环境依赖

评测工程统一落在仓库内独立目录 **`Cogent/evals/`**（独立依赖管理，不打进 Electron 发行包；大体积跑批产物与容器镜像不入库）：

| 模块 | 技术栈 / 依赖库 | 环境要求 |
| --- | --- | --- |
| 驱动、统计核与内部题卡（M0 起） | Node.js 24 + TypeScript + Vitest | 仅需本机 Node 24，无需额外软件 |
| 公开基准编排（M1+） | Python 3.12+/3.13 + `uv` 独立环境：Harbor（终端候选 `0.31.0`；表格独立锁 `0.25.0`）、BenchFlow（技能 `0.6.x`）、WebArena-Verified CLI、可选 Inspect AI | 需容器运行时 **Docker**（Windows 务必将 WSL2 与 Docker 镜像盘设到空余磁盘如 D 盘，避免占满 C 盘） |
| 桌面/浏览器实测（M1+ 网页） | Cogent 构建产物（Electron 40）+ Playwright + 本地 HTTP 代理（录 `network.har`） | 复用仓库内 Electron / Playwright / Chrome |

## 7. 依据、取舍与待决策

### 7.1 依据与边界

[GitHub Copilot 的公开实践](https://github.blog/ai-and-ml/github-copilot/evaluating-performance-and-efficiency-of-the-github-copilot-agentic-harness-across-models-and-tasks/)同时使用内部题与公开集，固定 Claude 对照 Claude Code，固定 GPT 对照 Codex CLI。沿用匹配思路，保留全部尝试和失败。[Browser Use 的复评复盘](https://browser-use.com/posts/llm-as-a-judge-eval-bug)说明裁判漏读输出会制造虚假增益，因此要支持同证据双组复评。

本次按 [reference.lock.json](../../reference.lock.json) 实读本地版本。以下取舍只覆盖所列机制。

| 来源 | 设计依据 |
| --- | --- |
| pi `b4afdddf44e0` | [Shell 环境](../../reference/pi/packages/coding-agent/src/utils/shell.ts#L171-L182)会继承进程变量，[Cogent 启动钩子](../../src/host/runtime/bash-execution.ts#L68-L84)继续传递，故凭据隔离需在启动前完成 |
| deepseek-harness `841f76d3c519` | [SDK](../../reference/deepseek-harness/python/sdk/src/deepseek_harness/client.py#L623-L638)显式指定 home，[配置间能力不同](../../reference/deepseek-harness/docs/user/guide/python-sdk.md#L155-L194)。[工程测试](../../reference/deepseek-harness/benchmarks/AGENTS.md#L5-L16)按用户路径测真实构建。只借鉴该方法 |
| zcode `a4b4445141eb` | [无头入口](../../reference/zcode/apps/zcode-cli/packages/cli/src/prompt-command.ts#L353-L399)等待后台及通知，[插件评测说明](../../reference/zcode/docs/plugin-eval-docker.md#L178-L188)记录无头组缺少部分 MCP 工具。计分前既要等待收尾，也要验证工具实际可用 |
| anthropics-skills `e4bb5d960d87` | [校验脚本](../../reference/anthropics-skills/skills/docx/scripts/office/validate.py#L140-L164)对 XLSX 跳过 XSD 仍正常退出，须另验公式、内容与版式 |

评测控制器、套件适配与报告统一放在独立目录 **`Cogent/evals/`**，产品回归仍归 `tests/`。大体积临时材料进受控制品目录。各套件单独锁依赖，优先复用[已注册适配器](https://github.com/harbor-framework/harbor/blob/v0.31.0/src/harbor/agents/factory.py#L63-L123)。[pi 的 `pi-mcp-adapter` 版本范围](https://github.com/harbor-framework/harbor/blob/v0.31.0/src/harbor/agents/installed/pi.py#L58-L60)只在题目含 `mcp_servers` 时限制在 `>=0.84.1,<0.86.0`；不含 MCP 的终端题已实测可直接以 `--ak version=1.5.2 --ak model_api=openai-completions` 跑通上游 `pi 1.5.2` 诊断组（仍不替代 Cogent 自身成绩）。[Terminal-Bench 4.1 的说明](https://github.com/harbor-framework/terminal-bench/blob/v4.1.0/README.md#L18-L40)未指定 Harbor 0.31.0，该版本是本项目的候选，M1 通过兼容性验证后再锁定。M2 为 SpreadsheetBench 2 Verified 单独准备 Python ≥3.13 和 Harbor 0.25.0，为 [SkillsBench 1.1](https://github.com/benchflow-ai/skillsbench/blob/v1.1/pyproject.toml#L6-L8)准备 Python ≥3.12 和 BenchFlow ≥0.6.3、<0.7。Inspect AI 仅在需要开放判分或轨迹审阅时评估日志兼容性。首期不自建通用沙箱或云看板，避免重复维护与敏感数据外传。

### 7.2 待决策事项

- **实施前**由用户确认是否启动离线 M0（落在 `Cogent/evals/`，纯本地 Node 24 + 模拟端点，零付费调用、无需 Docker）。
- **真模型试跑前**确认模型端点（首期可用本机 Magpie 固定模型 ID）、对照产品版本、单批预算上限及 Docker/云沙箱准备情况（若本机安装 Docker Desktop，镜像目录须配置到 D 盘）。日常改动遵循 §6.1 的 Tier 0 / Tier 1 分层跑法，默认不跑全量。
- **M1 节奏取舍**：默认「终端 + 自托管网页」并行试跑；若想先降首期基建复杂度，可选择先跑通无头终端单主干再接自托管网页（权衡见[调研与证据 §6](Cogent-harness-benchmark调研与证据.md#6-可替代路线权衡)）。
- **外发前**逐套复核投稿规则、可分发内容、同条件对照与样本充分性，确认接收方与授权。未核验的真实站、闭源配置和产品兼容性保留为未知。
