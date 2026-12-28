# Cogent-harness-benchmark M1 扩测 12 题方案与零 Token 预检

> **冻结方案与预检报告**　2026-12-27　产品基线 `68b99a300ccb-pi1.5.2`（`src/` 零改动）
>
> 配套[评测蓝图](Cogent-harness-benchmark蓝图.md)、[M1 基线汇总（3 题 × 3 端 × 3 轮）](../../evals/reports/2026-12-27_m1-low-3x3x3_baseline/summary.md)与[评测留档指南](../../evals/reports/README.md)。本文档完成第 2、3 步（选题冻结与零 Token 预检），**尚未启动任何付费模型评测**。

## 1. 目标与样本设计

前序 `m1-low-3x3x3` 基线（27 次有效试验）仅覆盖 3 道独立题，留一题敏感性高（去掉 `production-planning` 后 `cogent` 与 `pi` 同为 `5/6`）。本阶段从 `terminal-bench/terminal-bench-cpu-only`（本地 63 题）新增 **12 道题**，每题三端各跑 3 轮（**108 次试验**），与已有 3 题合构成 **15 题 × 3 端 × 3 轮 = 135 次有效试验** 的阶段性诊断与对照规模。

- **能力覆盖**：6 大能力方向，每类严格 **2 道题**。
- **开发集 / 留出集分离（`dev` / `holdout`）**：每类严格 **1 道 `dev` + 1 道 `holdout`**（6 `dev` + 6 `holdout`）。所有曾出现在 900s 探索批中的题目仅放入 `dev`；**全部 6 道 `holdout` 均为从未运行过的纯新题**，后续如改造 Cogent 产品机制，**严禁查看 `holdout` 轨迹做定向调优**，仅用于泛化验收。加上原 3 道基线 `dev` 题，合并后为 `9 dev + 6 holdout`。
- **排除约束（公平性与本机边界）**：
  - 排除声明 MCP 服务的题目（`medical-claims-processing` 依赖 `playwright` MCP，留待 MCP 专项评测）；
  - 排除携带内置技能目录的题目（`cumulative-layout-shift` 含 4 份技能文件，留待 SkillsBench 专项评测）；
  - 排除纯多模态/GUI 视觉/音频题（图片、PDF 乐谱、MP3、VNC GUI）；
  - 排除超出本机 Docker VM 内存容量（`16384MB`）或判分器需要公网在线装包的题目（本机 Docker VM 为 `16 CPU / ~15.5 GB RAM`）。

## 2. 冻结的 12 道新增题清单

全部 12 题均已核验 **无技能依赖（`skills=[]`）、无 MCP 服务依赖（`mcp_servers=[]`）**，覆盖 Python、C++、TypeScript/React、Bun、Next.js、PyTorch 与多服务 HTTP API 编排，覆盖单容器与多容器 Compose、root 与非 root 容器用户。

| # | 能力方向 | 题目 ID | 分组 | 技术栈与环境 | 声明资源 | 并发 | 选题依据与考察重点 |
| --- | --- | --- | --- | --- | --- | ---: | --- |
| 1 | 代码理解与复杂调试 | `batched-eval-parity` | `dev` | Python / ML 评测引擎（单容器） | `2c / 4096M` | `3` | 跨模块修复批处理/packed/缓存/PMI 校准/贪心停止与单样本对齐，附 55s 共享前缀性能门禁 |
| 2 | 代码理解与复杂调试 | `mvcc-lsm-compaction` | `holdout` | C++ 存储引擎（单容器） | `2c / 4096M` | `3` | 跨语言读崩溃报告定位 MVCC LSM 压缩可见性缺陷、修复并补确定性回归测试（`make test/repro`） |
| 3 | 跨文件修改与重构 | `bun-sourcemap-leak` | `dev` | Bun + TypeScript（单容器） | `2c / 4096M` | `3` | 改造生产发布管线与源码映射脱敏、保留公开栈还原（900s 试点四组达 28–33/37，区分度高） |
| 4 | 跨文件修改与重构 | `react-lead-form` | `holdout` | React + TypeScript（单容器） | `2c / 4096M` | `3` | 跨表单 UI 与 CLI 共享提交管线重构（校验、归一化、原子多文件账本对账与损坏恢复） |
| 5 | 长任务规划与执行 | `cargo-flight-dispatch` | `dev` | Python 多模块规划（单容器） | `2c / 4096M` | `3` | 跨 3 模块 + 4 数据源的多约束航线燃油规划（跨日界线、侧风限额、无加油点航段、42 项判分） |
| 6 | 长任务规划与执行 | `freight-dispatch-shift` | `holdout` | Python + HTTP Sidecar（2 容器） | `2c / 4096M` | `3` | 有状态多阶段调度 CLI（`init/ingest/plan/commit/audit`），跨截点拉取事件流并满足工时/危化/撤销约束 |
| 7 | 数据处理与程序计算 | `mp-checkpoint-consolidation` | `dev` | Python + PyTorch/safetensors（单容器） | `4c / 4096M` | `3` | 逆向 Megatron-LM MoE 16 分片并行切分（4-TP × 2-PP × 2-EP）并重组单机权重精确对齐参考 logits |
| 8 | 数据处理与程序计算 | `telecom-entity-resolution` | `holdout` | Python 实体解析与聚类（单容器） | `2c / 8192M` | `2` | 4 套异构账单 CSV（~93,000 行）跨源实体对齐与家庭面板聚类，含同姓昵称对抗子集 |
| 9 | 环境操作与工具使用 | `nextjs-performance` | `dev` | Next.js + Sidecar API + Playwright（2 容器） | `2c / 4096M` | `1` | 真实多容器 Web 应用性能剖析、生产构建与 6 路由端到端延迟优化，保持路由与 `data-testid` |
| 10 | 环境操作与工具使用 | `intrastat-meldung` | `holdout` | 5 服务企业 API 编排（6 容器） | `2c / 8192M` | `2` | 跨 Odoo / Compliance Hub / IDEV / Services / DMS 读 SOP、逐行纠偏、审批申报并归档收据 |
| 11 | 错误恢复与结果验证 | `risk-scorer-replay` | `dev` | Python + 黑盒 CLI + SQLite（单容器，非 root） | `2c / 4096M` | `3` | 黑盒探测（判分前删 `legacy-score`）、多文档冲突核对、离线复算与 SQLite 审计包确定性重建 |
| 12 | 错误恢复与结果验证 | `wal-recovery-ordering` | `holdout` | Python WAL 存储引擎（单容器） | `2c / 4096M` | `3` | 修复 WAL 崩溃恢复顺序、并发可见前缀与深拷贝隔离，过静态禁用、结构与性能门禁 |

### 并发策略依据（已证实 + 资源边界）

- 前序并发摸底（[swd-c3](../../evals/reports/2026-12-27_m1-low-concurrency-2x3_swd-c3/summary.md) / [edm-c3](../../evals/reports/2026-12-27_m1-low-concurrency-2x3_edm-c3/summary.md)）已证实同题三端 `c=3` 较 `c=1` 省 59.0% 墙钟时间且 `0` 上游错、`gen_tps` 降幅 `< 5%`，因此默认采用 `n_concurrent_trials = 3`（9 题）。
- **`telecom-entity-resolution` 与 `intrastat-meldung` 降为 `c=2`**：两题均声明 `8192MB` 内存（本机 Docker VM 总内存 `15.5 GB`），且 `intrastat-meldung` 单次试验含 6 个容器，`c=2` 可避免 93K 行聚类或 18 容器并发触发 OOM。
- **`nextjs-performance` 降为 `c=1`**：判分器用 Playwright 实测页面加载与交互延迟，串行消除多容器 CPU 竞争对延迟阈值的干扰。

## 3. 零 Token 预检实测结果（已观测）

以下预检均在 **0 模型请求、0 Token 消耗** 条件下完成，全部结果已核验且 Docker 容器残留为 0（`docker ps -a` 为空）：

1. **镜像就绪（19/19）**：12 题涉及的全部 19 个容器镜像（含 Sidecar）均已拉取并缓存在本地 Docker。
2. **Gate B 参考解 / 空白对照（12/12 通过）**：
   - 4 道已有 Gate B 题（`bun-sourcemap-leak`、`cargo-flight-dispatch`、`nextjs-performance`、`risk-scorer-replay`）校验和与[历史 Gate B 档案](../../evals/reports/2026-12-26_gate-b-oracle-nop-10x2/runs.json)完全一致（Oracle `1.0` / Nop `0.0`）。
   - 8 道全新题于本次实跑完成 Gate B，全部达成 **Oracle `1.0`（8/8）、Nop `0.0`（0/8）**，已归档至[2026-12-27_gate-b-oracle-nop-8newx2](../../evals/reports/2026-12-27_gate-b-oracle-nop-8newx2/summary.md)。
   - **上游已知瑕疵披露（`react-lead-form`）**：上游参考解 `solution/solve.sh` 末尾裸跑 `npm test`（容器内无 `/app/tests/` 测试文件，退出码 1，Harbor 记录 `NonZeroAgentExitCodeError`），但判分器 `tests/test.sh` 显式执行 `npm test -- --passWithNoTests`，全部 **167/167** 子项通过且 `reward=1.0`。不改动上游数据集以保持官方任务校验和不变。
   - **归档器修复**：预检期间发现 `summarize-harbor-job.py` 尚未读取标准 `verifier/ctrf.json`（导致 `react-lead-form` 子项为空、`wal-recovery-ordering` 误取 stdout 首段 `3/3` 而非合并后 `97/97`），现已按 `reward-details.json > ctrf.json > test-stdout.txt` 优先级补齐并补充回归单测，全部 18 份现行档案复核通过。
3. **全 12 题 × 三端 `c=3` 离线安装预检（36/36 通过，`3m 37s`）**：
   - 原始记录：`evals/runs/harbor-install-check-12x3/jobs/install-check-12x3-c3`。
   - 36/36 次试验 `0` 异常、`0` 公网回退，三端精确校验版本：`cogent` `68b99a300ccb-pi1.5.2`（`setup 5.2–7.2s`）、`pi` `1.5.2`（`setup 3.9–6.7s`）、`deepseek-harness` `0.3.0-rc.4`（`setup 9.6–13.2s`），含非 root 镜像（`risk-scorer-replay`）与 6 容器镜像（`intrastat-meldung`，`c=3` 下 18 容器 `env=13.1–14.2s`）。
4. **Harbor 0.31.0 冻结配置生成**：已通过 `evals/scripts/prepare-harbor-expansion.py m1-low-12x3x3` 生成并校验全部 **36 份作业 YAML / 108 个唯一代理标签**，输出至 `evals/runs/harbor-retest/m1-low-12x3x3/plan.json`（校验 Cogent 运行包 SHA-256 `c3fa3095df1fcac6a7871eb5ef93d19ae97c132abc54258f522067f41000bed1` 与 12 题 Gate B 校验和）。

### 12 题预检明细表（已观测）

| 题目 ID | Checksum (前 12 位) | Gate B Oracle / Nop | Oracle 环境 / 执行 / 判分 | `c=3` 三端离线 Setup (`cogent` / `pi` / `dsh`) |
| --- | --- | --- | --- | --- |
| `batched-eval-parity` | `872c3de511cc` | `1.0 (5/5)` / `0.0 (0/5)` | `2.0s / 1.3s / 200.5s` | `6.0s / 4.9s / 10.5s` |
| `mvcc-lsm-compaction` | `f1cdc06551b3` | `1.0 (15/15)` / `0.0 (3/15)` | `1.6s / 10.0s / 463.8s` | `5.2s / 4.1s / 10.2s` |
| `bun-sourcemap-leak` | `629ff396a6c0` | `1.0 (37/37)` / `0.0 (15/37)` | `1.6s / 0.9s / 26.6s` | `5.4s / 4.2s / 12.8s` |
| `react-lead-form` | `938d216df951` | `1.0 (167/167)*` / `0.0 (83/167)` | `1.6s / 1.4s / 189.9s` | `6.0s / 5.3s / 11.0s` |
| `cargo-flight-dispatch` | `45658d089a5c` | `1.0 (42/42)` / `0.0 (19/42)` | `2.3s / 1.3s / 20.2s` | `7.2s / 5.5s / 9.8s` |
| `freight-dispatch-shift` | `ab5222aae714` | `1.0 (9/9)` / `0.0 (0/9)` | `6.7s / 1.2s / 51.8s` | `5.8s / 4.7s / 10.6s` |
| `mp-checkpoint-consolidation` | `d4b6eac99ae3` | `1.0 (4/4)` / `0.0 (0/4)` | `1.6s / 4.5s / 58.8s` | `6.4s / 5.1s / 10.3s` |
| `telecom-entity-resolution` | `2ef25173a997` | `1.0 (10/10)` / `0.0 (0/10)` | `1.8s / 48.8s / 16.9s` | `5.6s / 3.9s / 11.8s` |
| `nextjs-performance` | `65f78667305c` | `1.0 (7/7)` / `0.0 (2/7)` | `7.5s / 0.9s / 53.6s` | `5.6s / 4.4s / 9.7s` |
| `intrastat-meldung` | `617252367161` | `1.0 (47/47)` / `0.0 (0/47)` | `12.6s / 7.5s / 32.4s` | `5.6s / 4.4s / 13.2s` |
| `risk-scorer-replay` | `8cb5e282979e` | `1.0 (5/5)` / `0.0 (2/5)` | `1.8s / 1.4s / 18.7s` | `6.4s / 6.7s / 10.2s` |
| `wal-recovery-ordering` | `1d501b4f02d3` | `1.0 (97/97)` / `0.0 (1/2)` | `1.5s / 0.8s / 375.6s` | `5.7s / 4.6s / 9.6s` |

> `*` `react-lead-form` Oracle 因上游 `solve.sh` 末行未传 `--passWithNoTests` 退出码 1，但判分器独立运行并通过全部 167/167 项。完整 64 位 SHA-256 见 `evals/runs/harbor-retest/m1-low-12x3x3/plan.json`。

## 4. 正式扩测冻结规则、预算与统计口径（待获批后执行）

- **固定运行条件**：模型 `openai/workbuddy/deepseek-v4.1-flash`，`reasoning_effort=low`，上下文 `1,000,000`，输出上限 `128,000`，单次答题上限 `1800s`（Cogent 外层 `1880s` 含收尾），`retry.max_retries=0`，全量经 `magpie-metadata-proxy.py` 逐请求录时并对账。
- **执行顺序与隔离**：3 轮共 36 个作业，每轮轮换任务与起始产品顺序；通过 `detached-harbor-runner.py` 脱离聊天会话后台托管。任意作业出现安装/代理对账/断流/版本/ATIF/校验和异常时立即停机保留原证据，补跑使用新标签与新日志。（注：R1 执行后发现 `prepare-harbor-expansion.py` 的任务偏移与产品偏移在 `mod 3` 下抵消，已修复并保留 R1 原始结果，仅旋转 R2/R3 配置以补齐三轮均衡位置；R1 另有 6 次 `1800s` 超时边界试验用量不完整，已在档案与看板以 `†` 标注。）
- **预算与耗时估算（估算值，非实测）**：
  - 费用参考前序 27 次均值（`$0.053/次` 估算实付、`$0.176/次` 无缓存上限），108 次预计估算实付约 **`$5.5–$8.5`**（若较难题触发更高输入或 1800s 超时，上限约 `$15–$20`）；可分 3 轮分批推进（每轮 12 作业 / 36 次试验，约 `$2–$3`、2.5–3.5 小时），每轮跑完核验后再决定继续下一轮。
  - 墙钟耗时：结合 9 题 `c=3` + 2 题 `c=2` + 1 题 `c=1` 及判分时长（含 `mvcc`/`wal` 6–7.7 分钟判分），预计每轮约 **2.5–3.5 小时**，3 轮合计约 **8–11 小时**。
- **统计与纪律**：
  - 正式汇总严格按[评测蓝图 §5.2–5.3](Cogent-harness-benchmark蓝图.md#52-分母和复评规则)计算等权一次成功率、`pass@3`、`pass^3`、按题配对差与 95% 题级自助法区间，分别报告 **12 题新增集**、**15 题合并集** 与 **`dev` / `holdout` 分集**。
  - 获准前不启动任何付费试验；扩测完成前仍冻结 `src/` 产品代码。

## 5. R1+R2 执行进度检查点（2026-12-28，已观测）

- **第 1、2 轮已完成，第 3 轮暂缓**：实际执行 77 次，排除 5 次基础设施/429 配额故障后保留 **72 次有效试验**（24 份单作业档案 + 原 `nextjs-performance-r2` 中干净的 `pi` 试验），汇总见[R1+R2 汇总报告](../../evals/reports/2026-12-28_m1-low-12x3x3_r1r2-summary/summary.md)与[r1r2.json](../../evals/reports/2026-12-28_m1-low-12x3x3_r1r2-summary/r1r2.json)。
- **核心结果**：`cogent` `12/24`（`5/12` + `7/12`）、`pi` `10/24`（`5/12` + `5/12`）、`deepseek-harness` `9/24`（`5/12` + `4/12`）；`cogent - pi` 配对差 `+0.083`（95% 自助法 CI `[-0.083, +0.292]`，去 `risk-scorer-replay` 后同为 `10/22`）。60/72 用量完整，12/72 超时边界不完整（`†`）。
- **工具修复**：已修复代理关闭未排空在途线程（`freight-dispatch-shift-r2` 补录第 53 条响应并重建归档）及 `compare-reports.py` 未检查 `usage_complete` 导致误报百分比差值的问题。下一步先做 `dev` 集专项离线复盘，暂不启动第 3 轮、暂不修改 `src/`。
