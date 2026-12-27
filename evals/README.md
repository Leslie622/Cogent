# Cogent Evals (`Cogent/evals/`)

Cogent-harness-benchmark 的独立评测工程，不打进 Electron 发行包。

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

## M1 公开无头基准准备（D 盘 Docker + Harbor）

本机 `C:` 盘仅余约 20 GB，`D:` 盘空余约 700 GB；CPU（i7-12650H）已开启硬件虚拟化，但当前非管理员会话无法直接启用 WSL2 与安装 Docker Desktop，需以**管理员 PowerShell**手动执行：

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

从仓库根运行配置准备脚本。脚本用 Harbor 0.31.0 验证配置和本地任务，核对 Gate B 的题目校验和、Oracle/Nop 结果以及 Cogent 运行包摘要，然后生成配置和清单。这个命令只写本地计划，不启动 Docker、代理或模型请求。

```powershell
.\evals\.venv-harbor\Scripts\python.exe -B -X utf8 evals\scripts\prepare-harbor-retest.py m1-low-3x3x3
# 12 题扩展批（6 能力方向 × 2 题，6 dev + 6 holdout，按预检并发策略生成 36 作业 / 108 标签）：
.\evals\.venv-harbor\Scripts\python.exe -B -X utf8 evals\scripts\prepare-harbor-expansion.py m1-low-12x3x3
```

`evals/runs/harbor-retest/<batch>/plan.json` 记录任务、执行顺序、预期版本、代理标签和运行包摘要。Cogent 使用本轮核对过的 `68b99a300ccb-pi1.5.2` 运行包，pi 固定 `1.5.2`，DeepSeek Harness 固定 `0.3.0-rc.4`。三组配置同一个模型和 `low` 档，声明 100 万上下文、12.8 万输出上限和 1800 秒答题预算。Cogent 外层额外 80 秒用于退出和写证据。实际出站参数和使用量以逐请求对账为准。

获准开跑后按 `plan.json` 的 `jobs` 顺序派发。每个原生 Harbor 作业只含一题一轮，三组串行执行。每次试验有独立代理标签，每个作业也分配一份新的代理日志。保持源任务和运行包不变。

1. 从仓库根执行 Harbor CLI 时，将仓库根加入当前进程的 `PYTHONPATH`，供 Harbor 导入本地 Cogent 与 pi 适配器。启动现有元数据代理，将单个作业的日志写入 `<batch>/<job>.proxy.jsonl`，监听 3426，转发本机 Magpie 3425。使用 `harbor job start --config <job>.yaml` 执行该作业，结束后关闭代理。
2. 使用 `reconcile-proxy-usage.py` 按作业对账，再用 `summarize-harbor-job.py --verify-traces` 校验判分并归档。归档参数使用该作业的原 YAML、`--timeout-sec 1800 --reasoning-effort low` 及唯一编号。复核归档中的题目校验和、版本和试验数与清单一致。逐请求确认档位、模型、输出上限、流结束与用量。
3. 有安装、判分、配置或对账异常时先保留证据并暂停后续作业。记录原尝试，补跑使用新编号、新代理标签和新日志。有效的答题超时或有效零分按原判分计入。因中途取消而缺少最终用量的请求在计量记录中标记为不完整。
4. 保留批次 `plan.json`、各作业精简档案和成功对账的脱敏摘要。按题和客户端统计三次尝试的通过数、耗时和用量，并标明覆盖率。推送后从远端核验档案；原始会话、命令参数、产物和完整代理日志保存在受控的原始证据目录。[归档与中断对账](reports/README.md#归档与中断对账) · [代理用量对账](reports/README.md#代理用量对账)

## 离线运行依赖缓存与脱离会话托管

每次试验依然创建干净的 Docker 容器（不挂载可写共享目录），运行时依赖改为从本地 `evals/runs/runtime-cache/` 校验 `.sha256` 后解包到容器 `$HOME/.nvm`，避免反复联网下载：

```powershell
# 首次或升级版本时构建（Debian 12 GLIBC 2.36 x86_64）：
.\evals\.venv-harbor\Scripts\python.exe -B -X utf8 evals\scripts\build-nvm-cache.py node24 pi-1.5.2 dsh-0.3.0-rc.4
```

- 共享实现：[offline_nvm_cache.py](harbor/offline_nvm_cache.py)，被 `cogent_agent.py`（`node24`）、`pi_agent.py`（`pi-1.5.2`）和 `dsh_agent.py`（`dsh-0.3.0-rc.4`）复用；设 `EVAL_DISABLE_OFFLINE_CACHE=1` 可显式回退联网安装。
- Pi 上游断流与未计量错误存根判定共享实现：[pi_trace.py](harbor/pi_trace.py)，被 `pi_agent.py`（运行态抛出 Harbor `ApiError` 并清理零请求占位用量）和 `harbor_evidence.py` / `summarize-harbor-job.py`（离线归档与对账）共同复用。
- 长批次使用 [detached-harbor-runner.py](scripts/detached-harbor-runner.py) 托管：Windows 下通过 `Win32_Process.Create` 脱离聊天会话进程树启动，状态原子写入 `<state-dir>/state.json`（存活检查核对进程创建时间与可执行文件名，避免 Windows PID 复用误报），日志写入 `runner.log`，可用 `status` 查进度、`stop` 写 `stop.flag` 优雅停机（`--kill` 强制终止）。
