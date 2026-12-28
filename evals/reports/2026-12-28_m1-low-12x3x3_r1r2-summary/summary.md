# M1 12 题扩测 R1+R2 汇总：`2026-12-28_m1-low-12x3x3_r1r2-summary`

本报告汇总 `m1-low-12x3x3` 第 1、2 轮（12 题 × 3 产品 × 2 轮 = **72 次有效试验**，另含 **5 次已排除并补跑的基础设施/配额故障尝试**，合计实际执行 77 次）。全部数据由原始 Harbor 判分文件、客户端原始 JSONL 与脱敏元数据代理日志复算（结构化真源 [r1r2.json](r1r2.json)），**未改动任何 Cogent 产品代码（`src/`）**，**第 3 轮暂缓未启动**。

## 1. 冻结条件、修复与口径说明（已观测）

- **数据集与分组**：`terminal-bench/terminal-bench-cpu-only`（6 `dev` + 6 `holdout`，无技能/MCP 依赖；`holdout` 严禁读取轨迹调优，仅汇总分数与指标）。
- **模型与预算**：`workbuddy/deepseek-v4.1-flash`，`reasoning_effort=low`，上下文 `1,000,000`，输出上限 `128,000`，答题上限 `1800s`（Cogent 外层 `1880s` 含收尾），`retry.max_retries=0`。
- **锁定版本**：`cogent` `68b99a300ccb-pi1.5.2` · `pi` `1.5.2` · `deepseek-harness` `0.3.0-rc.4`。
- **子项提取口径**：统一遵循 `summarize-harbor-job.py` 的 `reward-details.json > ctrf.json > test-stdout.txt`。注意 `cargo-flight-dispatch` 在 `reward-details.json` 为 **42 项**（含 `pytest_completed_successfully` 与 `pytest_report_available` 2 个封装项），在 `ctrf.json` 为 40 项纯测试；本表严格按 `42` 计以与各单作业 `runs.json` 完全一致。
- **归档完整性与已修复缺陷**：
  - 24/24 个单作业精简档案全部通过 `summarize-harbor-job.py --verify-archive --verify-traces`，且 `proxy-reconcile.json` 总请求数与本机原始 `*.proxy.jsonl` 行数逐一相等。
  - **`freight-dispatch-shift-r2` 已离线重建**：原归档因代理关闭未排空在途线程，仅录得 `52` 条请求而漏掉归档后 `9.91s` 完成的第 53 条 `deepseek-harness` 响应（误标 `usage_complete: true`）。现已修复 `magpie-metadata-proxy.py`（`stop_proxy` 排空）、`detached-harbor-runner.py` 与 `compare-reports.py`（`usage_complete` 守卫）并重建该档案（`53` 条，`0/3` 用量完整，`†`）。
  - **`nextjs-performance-r2` 保留原 `pi` 有效成绩**：24 份常规档案（含 2 份 `retry1`）实际包含 `71` 次有效试验，第 72 次为原始 `jobs/nextjs-performance-r2/nextjs-performance__ouiKk88` 的干净 `pi` 试验（29/29 代理对账 PASS，合法 ATIF 轨迹，已纳入本汇总）。
  - **轮换顺序说明**：R1 生成时每题产品顺序固定（`8dcb90df` 已修复），R2/R3 已按题轮换。
- **费用与耗时口径**：Magpie 公开单价 `prompt=$0.15/1M`、`input_cache_read=$0.003/1M`、`completion=$0.60/1M`（仅作估算，实付以服务商账单为准）。纯输入 = `input + cacheRead + cacheWrite`（不含输出）。`†` 表示 `1800s` 超时边界存在被切断或未落盘响应，不计算百分比节省。

## 2. 总览统计（已观测）

| 子集 | 产品 | 通过率 (`R1` / `R2`) | `pass@2` / `pass^2` | TO | 宏子项 | 中位执行 (`agent_execution`) | 纯输入 (缓存命中) | 输出 | 代理侧推理 Token (占比) | 客户端估算实付 / 上限 USD | 用量完整 |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `ALL-12` | `cogent` | **12/24 (50.0%)** (`5/12` / `7/12`) | `7/12` / `5/12` | 4 | 80.1% | 499.6s | 107,340,326† (97.8%) | 2,041,176† | 1,427,973 (70.0%) | `$1.8944`† / `$17.3258`† | 20/24 |
| `ALL-12` | `pi` | **10/24 (41.7%)** (`5/12` / `5/12`) | `6/12` / `4/12` | 4 | 77.6% | 529.0s | 53,594,160† (96.1%) | 1,749,841† | 1,271,260 (72.7%) | `$1.5209`† / `$9.0890`† | 20/24 |
| `ALL-12` | `deepseek-harness` | **9/24 (37.5%)** (`5/12` / `4/12`) | `7/12` / `2/12` | 4 | 74.6% | 503.0s | 114,925,454† (98.0%) | 2,156,518† | 1,530,700 (71.0%) | `$1.9737`† / `$18.5327`† | 20/24 |
| `DEV-6` | `cogent` | **5/12 (41.7%)** (`2/6` / `3/6`) | `3/6` / `2/6` | 0 | 84.7% | 733.0s | 42,332,892 (98.0%) | 996,368 | 719,150 (72.2%) | `$0.8474` / `$6.9478` | 12/12 |
| `DEV-6` | `pi` | **4/12 (33.3%)** (`2/6` / `2/6`) | `2/6` / `2/6` | 0 | 75.8% | 664.2s | 27,964,772 (97.1%) | 921,641 | 668,082 (72.5%) | `$0.7560` / `$4.7477` | 12/12 |
| `DEV-6` | `deepseek-harness` | **4/12 (33.3%)** (`2/6` / `2/6`) | `3/6` / `1/6` | 0 | 78.5% | 603.5s | 49,726,747 (97.8%) | 1,085,891 | 789,081 (72.7%) | `$0.9591` / `$8.1105` | 12/12 |
| `HOLDOUT-6` | `cogent` | **7/12 (58.3%)** (`3/6` / `4/6`) | `4/6` / `3/6` | 4 | 75.6% | 409.2s | 65,007,434† (97.6%) | 1,044,808† | 708,823 (67.8%) | `$1.0470`† / `$10.3780`† | 8/12 |
| `HOLDOUT-6` | `pi` | **6/12 (50.0%)** (`3/6` / `3/6`) | `4/6` / `2/6` | 4 | 79.4% | 386.3s | 25,629,388† (94.9%) | 828,200† | 603,178 (72.8%) | `$0.7649`† / `$4.3413`† | 8/12 |
| `HOLDOUT-6` | `deepseek-harness` | **5/12 (41.7%)** (`3/6` / `2/6`) | `4/6` / `1/6` | 4 | 70.7% | 402.5s | 65,198,707† (98.2%) | 1,070,627† | 741,619 (69.3%) | `$1.0147`† / `$10.4222`† | 8/12 |
| `COMPLETED-10` | `cogent` | **12/20 (60.0%)** (`5/10` / `7/10`) | `7/10` / `5/10` | 0 | 90.6% | 393.6s | 56,052,298 (97.6%) | 1,355,962 | 974,993 (71.9%) | `$1.1815` / `$9.2214` | 20/20 |
| `COMPLETED-10` | `pi` | **10/20 (50.0%)** (`5/10` / `5/10`) | `6/10` / `4/10` | 0 | 85.3% | 377.5s | 38,731,010 (96.7%) | 1,256,013 | 913,369 (72.7%) | `$1.0567` / `$6.5633` | 20/20 |
| `COMPLETED-10` | `deepseek-harness` | **9/20 (45.0%)** (`5/10` / `4/10`) | `7/10` / `2/10` | 0 | 85.6% | 398.1s | 62,015,795 (97.7%) | 1,444,285 | 1,058,319 (73.3%) | `$1.2626` / `$10.1689` | 20/20 |

> `COMPLETED-10` 排除在两轮三端全部 `1800s` 超时的 `freight-dispatch-shift` 与 `telecom-entity-resolution`，全部 60 次试验用量 `20/20` 完整。在该 10 题上相对 `pi`，`cogent` 纯输入为 **`1.45×`**、估算实付 **`+11.8%`**（`$1.1815` vs `$1.0567`）、无缓存上限 **`+40.5%`**（`$9.2214` vs `$6.5633`）；`DEV-6` 上 `cogent` 纯输入为 `pi` 的 **`1.51×`**、估算实付 **`+12.1%`**（`$0.8474` vs `$0.7560`）。

### 题级配对差与留一题敏感性（10,000 次确定性自助法 95% CI，已观测）

| 子集 | 对比 | 均值差 | 95% 自助法 CI | 留一题范围 | 胜/平/负 |
| --- | --- | ---: | --- | --- | ---: |
| `ALL-12` | `cogent - pi` | `+0.083` | `[-0.083, +0.292]` | `[+0.000, +0.136]` | `2/9/1` |
| `ALL-12` | `cogent - deepseek-harness` | `+0.125` | `[+0.000, +0.250]` | `[+0.091, +0.136]` | `3/9/0` |
| `ALL-12` | `pi - deepseek-harness` | `+0.042` | `[-0.125, +0.208]` | `[+0.000, +0.091]` | `3/7/2` |
| `DEV-6` | `cogent - pi` | `+0.083` | `[-0.250, +0.500]` | `[-0.100, +0.200]` | `1/4/1` |
| `DEV-6` | `cogent - deepseek-harness` | `+0.083` | `[+0.000, +0.250]` | `[+0.000, +0.100]` | `1/5/0` |
| `DEV-6` | `pi - deepseek-harness` | `+0.000` | `[-0.250, +0.250]` | `[-0.100, +0.100]` | `1/4/1` |
| `HOLDOUT-6` | `cogent - pi` | `+0.083` | `[+0.000, +0.250]` | `[+0.000, +0.100]` | `1/5/0` |
| `HOLDOUT-6` | `cogent - deepseek-harness` | `+0.167` | `[+0.000, +0.333]` | `[+0.100, +0.200]` | `2/4/0` |
| `HOLDOUT-6` | `pi - deepseek-harness` | `+0.083` | `[-0.167, +0.333]` | `[+0.000, +0.200]` | `2/3/1` |
| `COMPLETED-10` | `cogent - pi` | `+0.100` | `[-0.100, +0.350]` | `[+0.000, +0.167]` | `2/7/1` |
| `COMPLETED-10` | `cogent - deepseek-harness` | `+0.150` | `[+0.000, +0.300]` | `[+0.111, +0.167]` | `3/7/0` |
| `COMPLETED-10` | `pi - deepseek-harness` | `+0.050` | `[-0.150, +0.250]` | `[+0.000, +0.111]` | `3/5/2` |

> 去掉 `risk-scorer-replay` 后 `cogent` 与 `pi` 同为 `10/22`（`ALL-12` 配对 CI 跨 0），因此**样本仍不足以宣称 Cogent 整体排名优于 `pi`**（`待验证`）。

## 3. 逐题矩阵（R1 | R2，已观测）

| 题目 | 分组 / 并发 | `cogent` | `pi` | `deepseek-harness` | `cog/pi` 纯输入倍率 |
| --- | :---: | --- | --- | --- | ---: |
| `batched-eval-parity` | `dev` / `c=3` | F (3/5, 307s) \| P (5/5, 714s) | P (5/5, 695s) \| P (5/5, 710s) | P (5/5, 324s) \| F (3/5, 814s) | `1.03×` |
| `mvcc-lsm-compaction` | `holdout` / `c=3` | P (15/15, 171s) \| P (15/15, 156s) | P (15/15, 121s) \| P (15/15, 118s) | P (15/15, 112s) \| F (11/15, 109s) | `2.83×` |
| `bun-sourcemap-leak` | `dev` / `c=3` | F (28/37, 183s) \| F (28/37, 156s) | F (28/37, 162s) \| F (28/37, 147s) | F (35/37, 247s) \| F (28/37, 169s) | `1.45×` |
| `react-lead-form` | `holdout` / `c=3` | P (167/167, 539s) \| P (167/167, 460s) | P (167/167, 401s) \| P (167/167, 372s) | P (167/167, 465s) \| F (165/167, 553s) | `2.36×` |
| `cargo-flight-dispatch` | `dev` / `c=3` | F (35/42, 220s) \| F (33/42, 759s) | F (33/42, 340s) \| F (36/42, 170s) | F (33/42, 250s) \| F (33/42, 818s) | `1.40×` |
| `freight-dispatch-shift` | `holdout` / `c=3` | TO† (5/9, 1803s) \| TO† (5/9, 1802s) | TO† (7/9, 1800s) \| TO† (7/9, 1800s) | TO† (6/9, 1801s) \| TO† (1/9, 1800s) | `2.36×` |
| `mp-checkpoint-consolidation` | `dev` / `c=3` | P (4/4, 752s) \| P (4/4, 781s) | P (4/4, 671s) \| P (4/4, 904s) | P (4/4, 1040s) \| P (4/4, 666s) | `1.11×` |
| `telecom-entity-resolution` | `holdout` / `c=2` | TO† (0/10, 1803s) \| TO† (0/10, 1802s) | TO† (0/10, 1800s) \| TO† (0/10, 1800s) | TO† (0/10, 1800s) \| TO† (0/10, 1800s) | `3.66×` |
| `nextjs-performance` | `dev` / `c=1` | F (6/7, 861s) \| F (4/7, 877s) | F (3/7, 837s) \| F (5/7, 658s) | F (6/7, 456s) \| F (2/7, 1001s) | `3.87×` |
| `intrastat-meldung` | `holdout` / `c=2` | F (45/47, 173s) \| P (47/47, 358s) | P (47/47, 310s) \| F (46/47, 187s) | F (46/47, 189s) \| P (47/47, 340s) | `1.10×` |
| `risk-scorer-replay` | `dev` / `c=3` | P (5/5, 815s) \| P (5/5, 429s) | F (2/5, 383s) \| F (2/5, 892s) | F (2/5, 541s) \| P (5/5, 1040s) | `1.46×` |
| `wal-recovery-ordering` | `holdout` / `c=3` | P (97/97, 159s) \| P (97/97, 120s) | F (96/97, 736s) \| P (97/97, 269s) | P (97/97, 138s) \| P (97/97, 157s) | `0.61×` |

## 4. 全量代理支出与墙钟耗时（含 5 次失败原尝试与补跑，已观测）

- **R1 代理日志**：`1343` 请求，估算实付 **`$2.6203`** / 无缓存上限 **`$21.5477`**；托管总跨度 **`232.98 min`**（`state-r1*`）。
- **R2 代理日志**（含失败原作业与补跑）：`1450` 请求，估算实付 **`$2.8893`** / 无缓存上限 **`$24.1087`**；托管总跨度 **`270.24 min`**（`state-r2*`）。
- **R1+R2 合计代理支出**：估算实付 **`$5.5096`** / 无缓存上限 **`$45.6564`**。

## 5. 已排除的 5 次基础设施/配额故障尝试（已观测，原目录留存未混入分母）

| 原作业 | 试验目录 | Agent | 故障现象 | 代理请求 | 补跑作业 |
| --- | --- | --- | --- | ---: | --- |
| `nextjs-performance-r2` | `nextjs-performance__FrEGXwX` | `cogent` | `driver_error`（`EAI_AGAIN=3`, `ETIMEDOUT=1`） | 33 | `nextjs-performance-r2-retry1` |
| `nextjs-performance-r2` | `nextjs-performance__iXQ8My5` | `deepseek-harness` | 2 次上游 SSE `has_error_payload=True`（`seq=76/81`），且自动重试丢弃 `cacheReadTokens`（总差 `86,144`） | 38 | `nextjs-performance-r2-retry1` |
| `bun-sourcemap-leak-r2` | `bun-sourcemap-leak__NUDqzBE` | `cogent` | WorkBuddy `HTTP 429 insufficient_quota` | 8 | `bun-sourcemap-leak-r2-retry1` |
| `bun-sourcemap-leak-r2` | `bun-sourcemap-leak__ghYhM9G` | `pi` | WorkBuddy `HTTP 429 insufficient_quota` | 10 | `bun-sourcemap-leak-r2-retry1` |
| `bun-sourcemap-leak-r2` | `bun-sourcemap-leak__VidbX59` | `deepseek-harness` | WorkBuddy `HTTP 429 insufficient_quota`（`dsh-events.jsonl:41` 混入纯文本） | 8 | `bun-sourcemap-leak-r2-retry1` |

## 6. 24 份单作业精简档案索引

| 档案 | 轮次 | 试验 | 用量完整 | 报告 | 对账 |
| --- | ---: | ---: | ---: | --- | --- |
| `2026-12-27_m1-low-12x3x3_batched-eval-parity-r1` | `r1` | 3 | 3/3 | [summary.md](../2026-12-27_m1-low-12x3x3_batched-eval-parity-r1/summary.md) | [proxy-reconcile.json](../2026-12-27_m1-low-12x3x3_batched-eval-parity-r1/proxy-reconcile.json) |
| `2026-12-27_m1-low-12x3x3_bun-sourcemap-leak-r1` | `r1` | 3 | 3/3 | [summary.md](../2026-12-27_m1-low-12x3x3_bun-sourcemap-leak-r1/summary.md) | [proxy-reconcile.json](../2026-12-27_m1-low-12x3x3_bun-sourcemap-leak-r1/proxy-reconcile.json) |
| `2026-12-27_m1-low-12x3x3_cargo-flight-dispatch-r1` | `r1` | 3 | 3/3 | [summary.md](../2026-12-27_m1-low-12x3x3_cargo-flight-dispatch-r1/summary.md) | [proxy-reconcile.json](../2026-12-27_m1-low-12x3x3_cargo-flight-dispatch-r1/proxy-reconcile.json) |
| `2026-12-27_m1-low-12x3x3_cargo-flight-dispatch-r2` | `r2` | 3 | 3/3 | [summary.md](../2026-12-27_m1-low-12x3x3_cargo-flight-dispatch-r2/summary.md) | [proxy-reconcile.json](../2026-12-27_m1-low-12x3x3_cargo-flight-dispatch-r2/proxy-reconcile.json) |
| `2026-12-27_m1-low-12x3x3_freight-dispatch-shift-r1` | `r1` | 3 | 0/3 | [summary.md](../2026-12-27_m1-low-12x3x3_freight-dispatch-shift-r1/summary.md) | [proxy-reconcile.json](../2026-12-27_m1-low-12x3x3_freight-dispatch-shift-r1/proxy-reconcile.json) |
| `2026-12-27_m1-low-12x3x3_freight-dispatch-shift-r2` | `r2` | 3 | 0/3 | [summary.md](../2026-12-27_m1-low-12x3x3_freight-dispatch-shift-r2/summary.md) | [proxy-reconcile.json](../2026-12-27_m1-low-12x3x3_freight-dispatch-shift-r2/proxy-reconcile.json) |
| `2026-12-27_m1-low-12x3x3_intrastat-meldung-r1` | `r1` | 3 | 3/3 | [summary.md](../2026-12-27_m1-low-12x3x3_intrastat-meldung-r1/summary.md) | [proxy-reconcile.json](../2026-12-27_m1-low-12x3x3_intrastat-meldung-r1/proxy-reconcile.json) |
| `2026-12-27_m1-low-12x3x3_mp-checkpoint-consolidation-r1` | `r1` | 3 | 3/3 | [summary.md](../2026-12-27_m1-low-12x3x3_mp-checkpoint-consolidation-r1/summary.md) | [proxy-reconcile.json](../2026-12-27_m1-low-12x3x3_mp-checkpoint-consolidation-r1/proxy-reconcile.json) |
| `2026-12-27_m1-low-12x3x3_mp-checkpoint-consolidation-r2` | `r2` | 3 | 3/3 | [summary.md](../2026-12-27_m1-low-12x3x3_mp-checkpoint-consolidation-r2/summary.md) | [proxy-reconcile.json](../2026-12-27_m1-low-12x3x3_mp-checkpoint-consolidation-r2/proxy-reconcile.json) |
| `2026-12-27_m1-low-12x3x3_mvcc-lsm-compaction-r1` | `r1` | 3 | 3/3 | [summary.md](../2026-12-27_m1-low-12x3x3_mvcc-lsm-compaction-r1/summary.md) | [proxy-reconcile.json](../2026-12-27_m1-low-12x3x3_mvcc-lsm-compaction-r1/proxy-reconcile.json) |
| `2026-12-27_m1-low-12x3x3_nextjs-performance-r1` | `r1` | 3 | 3/3 | [summary.md](../2026-12-27_m1-low-12x3x3_nextjs-performance-r1/summary.md) | [proxy-reconcile.json](../2026-12-27_m1-low-12x3x3_nextjs-performance-r1/proxy-reconcile.json) |
| `2026-12-27_m1-low-12x3x3_react-lead-form-r1` | `r1` | 3 | 3/3 | [summary.md](../2026-12-27_m1-low-12x3x3_react-lead-form-r1/summary.md) | [proxy-reconcile.json](../2026-12-27_m1-low-12x3x3_react-lead-form-r1/proxy-reconcile.json) |
| `2026-12-27_m1-low-12x3x3_risk-scorer-replay-r1` | `r1` | 3 | 3/3 | [summary.md](../2026-12-27_m1-low-12x3x3_risk-scorer-replay-r1/summary.md) | [proxy-reconcile.json](../2026-12-27_m1-low-12x3x3_risk-scorer-replay-r1/proxy-reconcile.json) |
| `2026-12-27_m1-low-12x3x3_telecom-entity-resolution-r1` | `r1` | 3 | 0/3 | [summary.md](../2026-12-27_m1-low-12x3x3_telecom-entity-resolution-r1/summary.md) | [proxy-reconcile.json](../2026-12-27_m1-low-12x3x3_telecom-entity-resolution-r1/proxy-reconcile.json) |
| `2026-12-27_m1-low-12x3x3_telecom-entity-resolution-r2` | `r2` | 3 | 0/3 | [summary.md](../2026-12-27_m1-low-12x3x3_telecom-entity-resolution-r2/summary.md) | [proxy-reconcile.json](../2026-12-27_m1-low-12x3x3_telecom-entity-resolution-r2/proxy-reconcile.json) |
| `2026-12-27_m1-low-12x3x3_wal-recovery-ordering-r1` | `r1` | 3 | 3/3 | [summary.md](../2026-12-27_m1-low-12x3x3_wal-recovery-ordering-r1/summary.md) | [proxy-reconcile.json](../2026-12-27_m1-low-12x3x3_wal-recovery-ordering-r1/proxy-reconcile.json) |
| `2026-12-28_m1-low-12x3x3_batched-eval-parity-r2` | `r2` | 3 | 3/3 | [summary.md](../2026-12-28_m1-low-12x3x3_batched-eval-parity-r2/summary.md) | [proxy-reconcile.json](../2026-12-28_m1-low-12x3x3_batched-eval-parity-r2/proxy-reconcile.json) |
| `2026-12-28_m1-low-12x3x3_bun-sourcemap-leak-r2-retry1` | `r2` | 3 | 3/3 | [summary.md](../2026-12-28_m1-low-12x3x3_bun-sourcemap-leak-r2-retry1/summary.md) | [proxy-reconcile.json](../2026-12-28_m1-low-12x3x3_bun-sourcemap-leak-r2-retry1/proxy-reconcile.json) |
| `2026-12-28_m1-low-12x3x3_intrastat-meldung-r2` | `r2` | 3 | 3/3 | [summary.md](../2026-12-28_m1-low-12x3x3_intrastat-meldung-r2/summary.md) | [proxy-reconcile.json](../2026-12-28_m1-low-12x3x3_intrastat-meldung-r2/proxy-reconcile.json) |
| `2026-12-28_m1-low-12x3x3_mvcc-lsm-compaction-r2` | `r2` | 3 | 3/3 | [summary.md](../2026-12-28_m1-low-12x3x3_mvcc-lsm-compaction-r2/summary.md) | [proxy-reconcile.json](../2026-12-28_m1-low-12x3x3_mvcc-lsm-compaction-r2/proxy-reconcile.json) |
| `2026-12-28_m1-low-12x3x3_nextjs-performance-r2-retry1` | `r2` | 2 | 2/2 | [summary.md](../2026-12-28_m1-low-12x3x3_nextjs-performance-r2-retry1/summary.md) | [proxy-reconcile.json](../2026-12-28_m1-low-12x3x3_nextjs-performance-r2-retry1/proxy-reconcile.json) |
| `2026-12-28_m1-low-12x3x3_react-lead-form-r2` | `r2` | 3 | 3/3 | [summary.md](../2026-12-28_m1-low-12x3x3_react-lead-form-r2/summary.md) | [proxy-reconcile.json](../2026-12-28_m1-low-12x3x3_react-lead-form-r2/proxy-reconcile.json) |
| `2026-12-28_m1-low-12x3x3_risk-scorer-replay-r2` | `r2` | 3 | 3/3 | [summary.md](../2026-12-28_m1-low-12x3x3_risk-scorer-replay-r2/summary.md) | [proxy-reconcile.json](../2026-12-28_m1-low-12x3x3_risk-scorer-replay-r2/proxy-reconcile.json) |
| `2026-12-28_m1-low-12x3x3_wal-recovery-ordering-r2` | `r2` | 3 | 3/3 | [summary.md](../2026-12-28_m1-low-12x3x3_wal-recovery-ordering-r2/summary.md) | [proxy-reconcile.json](../2026-12-28_m1-low-12x3x3_wal-recovery-ordering-r2/proxy-reconcile.json) |
