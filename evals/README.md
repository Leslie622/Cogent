# Cogent Evals (`Cogent/evals/`)

Cogent-harness-benchmark 的独立评测工程，不打进 Electron 发行包。

按[评测蓝图](../docs/计划/Cogent-harness-benchmark蓝图.md)从一个具体问题开始。先看[证据索引](reports/README.md)，再用现有的四端回环实验复现。

## 四端离线对照

现有驱动在隔离容器中通过本地模拟端点调用真实客户端。复跑先核对各端启动参数、版本、原始请求里的工具和执行条件。[运行与复跑](reports/2026-12-28_service-lifecycle/summary.md#接线及复跑边界) · [四端启动配置](scripts/service-lifecycle/clients.mjs)

| 入口 | 已核对的无头配置 |
| --- | --- |
| Cogent Host | 关闭自动标题。无预设答案时驱动跳过提问。`office_print_html` 出现在首请求里，执行需要 Electron 桌面壳。 |
| pi 非交互模式 | 隔离配置，首请求声明读、编辑、写入和 Bash。 |
| DeepSeek Harness headless | 关闭模型生成标题。首请求有后台作业工具。 |
| ZCode 无头模式 | 启动参数显式禁用提问、进入及退出计划模式。 |

上述装配来自已归档的 Linux 实验。涉及提问、计划、标题、桌面能力或辅助请求的对照，按相应入口补证据。首请求的工具清单只反映模型看见的定义。[请求证据](reports/2026-12-28_harness-diagnosis/summary.md#3-任务执行策略) · [Cogent 打印执行边界](../src/host/runtime/office/print/host-bridge.ts#L28)

短命令等待时间已完成三组离线对照。结果和复跑命令见[短命令计时](reports/2026-12-28_short-bash/summary.md)。

沿用历史入口 [service-lifecycle/run.mjs](scripts/service-lifecycle/run.mjs) 选择场景。需要验证本地 Cogent 时，先构建再传 `--local-host`，保留冻结的 Linux 运行包和既有数据。[开发集复算](scripts/diagnose-dev-traces.py)只读历史轨迹，复查命令见[四端诊断](reports/2026-12-28_harness-diagnosis/summary.md#复查)。

## 后台 Shell 三场景对照

[试验计划](scripts/background-shell/paid-plan.json)默认对照同一构建的 B/C 两组，逐轮交换先后顺序。B、C 使用相同的改进提示，C 额外启用后台 Shell。离线预检使用容器内的模拟模型，覆盖普通服务启停、长测试期间的独立修改、跨回合通知收尾。需要本机缓存的 Linux 运行包和 Docker 镜像。驱动只在一次性容器中装入构建和匹配的 pi 依赖，冻结包保持不变。

```powershell
npm --prefix evals run build
node evals/scripts/background-shell/live-eval.mjs --mode=offline
```

验证服务停止与通知改动时，在相同依赖下保留修改前的整份 `out/main`，构建新版后追加 `--service-baseline=<旧版 main 目录>`。此模式仅跑无专用关闭接口的服务重启题，两组均启用后台能力。核对 `hostDigests`、两次作业的停止原因、实际端口状态和附加回复。离线模型按固定步骤调用工具，真实采用率要用实跑验证。

真实模型调用须有用户授权。计划默认关闭。授权后设置 `enabled` 为 `true` 并显式传 `--mode=live --confirm-paid`，启动后恢复关闭。离线默认 1 轮，实跑默认 3 轮，可用 `--repeats=<正整数>` 指定本批轮次，不设金额或次数上限。单题 120 秒，无自动补跑。只通过宿主机本地 Magpie 模型端点运行。后台组另有静默等待，比较交付时间使用最后一个 `run.completed`，用户首次看到答复的时间另列。业务交付和后台能力分开计数，B 组的后台能力为不适用。

原始实跑证据保存在 `evals/runs/background-shell-live-r2/<UTC 时间>/`，新旧构建对照保存在 `evals/runs/background-shell-service-live/<UTC 时间>/`。从仓库根目录运行 `node evals/scripts/background-shell/verify.mjs <批次目录>` 可离线核对代理用量、转录、计费和观察者记录，向标准输出写出无正文的逐题明细。原始记录不入库。缺记录或对账失败的批次先核查，不用缺省零值计算费用。

若批次在最后一个请求明确收到 HTTP 401 后中断且未生成汇总，可在复核命令末尾加 `--partial`。仅核对按原次序派发的记录，将中断前已返回的用量计入总费用，另列拒绝请求和未派发项。比较时只取两组均完成的轮次。其他缺失、重复或用量不符仍报错。

## 目录说明

- `src/types.ts`：版本化任务、证据、计费、判分与预算数据契约
- `src/env-isolation.ts`：空环境白名单构造与合成标记泄露检测
- `src/cogent-runner.ts`：唯一无头管道驱动（经 stdio JSON-RPC 启动真实 `out/main/host.js`）
- `src/billing.ts`：原始 pi JSONL（主会话 + 子会话）计量真源与 `autoContinueCount` 解析
- `src/stats.ts`：确定性统计核（`pass@k`、`pass^k`、覆盖率门槛、耗时下界、每成功成本暂缓、离线复评快照、题族重采样区间）
- `src/json-extract.ts`：零 LLM 确定性 JSON 回答提取器
- `src/budget.ts`：派发前预算守卫
- `src/report.ts`：Markdown 与自包含离线 HTML 报告渲染
- `src/mock-endpoint.ts`：本地回环 OpenAI 兼容 SSE 模拟端点（M0 零 Token）
- `tests/`：M0 离线退出清单全部回归测试（不消耗 Token、无需 Docker）

## 常用命令（M0，仅需 Node 24）

```powershell
npm --prefix evals run typecheck
npm --prefix evals run build
npm --prefix evals test
```

单次无头试验驱动入口（构建后，配置 JSON 从 stdin 或 `--spec=<path>` 传入，敏感凭据只进内存握手）：

```powershell
node evals/dist/cogent-runner.js --spec=path/to/trial.json
```

## 历史 M1 终端基准复跑准备（D 盘 Docker + Harbor）

新环境先检查 Docker 和 Harbor 版本。仅在缺少 WSL2 或 Docker Desktop 时，按实际磁盘空间选择安装目录，用管理员 PowerShell 执行相应安装步骤。已有可用环境可直接从第 3 步开始。

1. **启用 WSL2（完成后按提示重启电脑）**：
   ```powershell
   wsl --install --no-distribution
   ```
2. **安装 Docker Desktop 到 D 盘（避开 C 盘）**：
   先下载 Docker Desktop 安装包，然后在管理员 PowerShell 指定安装路径与 WSL 数据盘到 `D:\Docker`：
   ```powershell
   New-Item -ItemType Directory -Force -Path D:\Docker\app, D:\Docker\wsl, D:\Docker\data | Out-Null
   Start-Process -Wait -FilePath .\DockerDesktopInstaller.exe -ArgumentList `
     "install", "--accept-license", `
     "--installation-dir=D:\Docker\app", `
     "--wsl-default-data-root=D:\Docker\wsl"
   ```
   安装完成后在 Docker Desktop `Settings → Resources → Disk image location` 再次确认路径在 `D:\`。
3. **验证 Docker 与已预装的 Harbor 环境（`evals\.venv-harbor` 已装 `harbor==0.31.0`）**：
   ```powershell
   docker version
   .\evals\.venv-harbor\Scripts\harbor.exe --version
   ```
   表格基准（SpreadsheetBench 2 Verified）后续单独使用 `evals\.venv-spreadsheet`（Python 3.13 + `harbor==0.25.0`），技能基准（SkillsBench 1.1）单独使用 `evals\.venv-skills`（Python 3.12 + `benchflow>=0.6.3,<0.7`）。
4. **访问本机 Magpie 模型中转**：
   Docker 容器内通过 `http://host.docker.internal:<port>/v1` 访问宿主机回环上的 Magpie 固定模型 ID（禁用动态路由）。

大体积跑批证据与虚拟环境不入库（已由根目录 `.gitignore` 忽略 `evals/dist/`、`evals/runs/`）。

## 三组重复性复测准备

Terminal-Bench 扩题和 R3 已暂停。以下命令保存历史批次的复跑条件。实际运行与限时见[批次检查点](../docs/计划/Cogent-harness-benchmark扩测12题方案与预检.md#5-r1r2-执行进度检查点2026-12-28已观测)。

从仓库根运行配置准备脚本。脚本用 Harbor 0.31.0 验证配置和本地任务，核对 Gate B 的题目校验和、Oracle/Nop 结果以及 Cogent 运行包摘要，然后生成配置和清单。这个命令只写本地计划，不启动 Docker、代理或模型请求。

```powershell
.\evals\.venv-harbor\Scripts\python.exe -B -X utf8 evals\scripts\prepare-harbor-retest.py m1-low-3x3x3
# 12 题扩展批（6 能力方向 × 2 题，6 dev + 6 holdout，按预检并发策略生成 36 作业 / 108 标签）：
.\evals\.venv-harbor\Scripts\python.exe -B -X utf8 evals\scripts\prepare-harbor-expansion.py m1-low-12x3x3-budget
```

`evals/runs/harbor-retest/<batch>/plan.json` 记录任务、执行顺序、预期版本、代理标签和运行包摘要。Cogent 使用本轮核对过的 `68b99a300ccb-pi1.5.2` 运行包，pi 固定 `1.5.2`，DeepSeek Harness 固定 `0.3.0-rc.4`。三组配置同一个模型和 `low` 档，声明 100 万上下文、12.8 万输出上限和 1800 秒答题预算。Cogent 外层额外 80 秒用于退出和写证据。实际出站参数和使用量以逐请求对账为准。

新配置 `m1-low-12x3x3-budget` 通过 Harbor 原生 `extra_instructions` 给三端追加实际限时，覆盖原题的 28800 秒说明。历史 `m1-low-12x3x3` 的 R1、R2 未追加该说明，不能把新配置的成绩并入旧批次。准备脚本核对原题校验和与三端执行上限，在清单中冻结追加说明后的题面 SHA-256。后台托管器开跑前核对该摘要，归档器用 ATIF 首条用户消息复核，并将摘要写入 `runs.json`。

获准开跑后按 `plan.json` 的 `jobs` 顺序派发。每个原生 Harbor 作业只含一题一轮，三端并发数取该作业的配置。每次试验有独立代理标签，每个作业也分配一份新的代理日志。

1. 从仓库根执行 Harbor CLI 时，将仓库根加入当前进程的 `PYTHONPATH`，供 Harbor 导入本地 Cogent 与 pi 适配器。启动现有元数据代理，将单个作业的日志写入 `<batch>/<job>.proxy.jsonl`，监听 3426，转发本机 Magpie 3425。使用 `harbor job start --config <job>.yaml` 执行该作业，结束后关闭代理。
2. 使用 `reconcile-proxy-usage.py` 按作业对账，再用 `summarize-harbor-job.py --verify-traces` 校验判分并归档。归档参数使用该作业的原 YAML、`--timeout-sec 1800 --reasoning-effort low` 及唯一编号。复核归档中的题目校验和、版本和试验数与清单一致。逐请求确认档位、模型、输出上限、流结束与用量。
3. 有安装、判分、配置或对账异常时先保留证据并暂停后续作业。记录原尝试，补跑使用新编号、新代理标签和新日志。有效的答题超时或有效零分按原判分计入。因中途取消而缺少最终用量的请求在计量记录中标记为不完整。
4. 保留批次 `plan.json`、各作业精简档案和成功对账的脱敏摘要。分列计划次数与有效次数，标明覆盖率。原始会话、命令参数、产物和完整代理日志保存在受控的原始证据目录。经授权推送后从远端核验档案。[归档与中断对账](reports/README.md#归档与中断对账) · [代理用量对账](reports/README.md#代理用量对账)
5. 按[逐题对照](reports/README.md#逐题对照)复盘可比的各端，给出可复现的问题或明确的待验证解释。增加轮次前先说明新试验能区分哪些解释。

## 离线运行依赖缓存与脱离会话托管

[Linux 运行包脚本](scripts/build-cogent-linux-bundle.mjs)会替换缓存中的 Cogent 归档。历史复跑使用原包，先核对冻结摘要。制作新包时先重新构建应用和评测工程，脚本检查 Git 构建输入并记录关键文件摘要。输入有改动时默认拒绝，显式传 `--allow-dirty` 可生成带差异摘要的实验包。Git 状态不能证明已有构建产物与源码一致。

每次试验依然创建干净的 Docker 容器（不挂载可写共享目录），运行时依赖改为从本地 `evals/runs/runtime-cache/` 校验 `.sha256` 后解包到容器 `$HOME/.nvm`，避免反复联网下载：

```powershell
# 首次或升级版本时构建（Debian 12 GLIBC 2.36 x86_64）：
.\evals\.venv-harbor\Scripts\python.exe -B -X utf8 evals\scripts\build-nvm-cache.py node24 pi-1.5.2 dsh-0.3.0-rc.4
```

- 共享实现：[offline_nvm_cache.py](harbor/offline_nvm_cache.py)，被 `cogent_agent.py`（`node24`）、`pi_agent.py`（`pi-1.5.2`）和 `dsh_agent.py`（`dsh-0.3.0-rc.4`）复用；设 `EVAL_DISABLE_OFFLINE_CACHE=1` 可显式回退联网安装。
- Pi 上游断流与未计量错误存根判定共享实现：[pi_trace.py](harbor/pi_trace.py)，被 `pi_agent.py`（运行态抛出 Harbor `ApiError` 并清理零请求占位用量）和 `harbor_evidence.py` / `summarize-harbor-job.py`（离线归档与对账）共同复用。
- 长批次使用 [detached-harbor-runner.py](scripts/detached-harbor-runner.py) 托管：Windows 下通过 `Win32_Process.Create` 脱离聊天会话进程树启动，状态原子写入 `<state-dir>/state.json`（存活检查核对进程创建时间与可执行文件名，避免 Windows PID 复用误报），日志写入 `runner.log`，可用 `status` 查进度、`stop` 写 `stop.flag` 优雅停机（`--kill` 强制终止）。
