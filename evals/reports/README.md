# 评测留档与对比指南 (`evals/reports/`)

本目录保存可跨版本复查的精简档案。只有推送并核对远端提交后，才能确认精简档案已在异地留存。原始证据另存，精简档案无法还原逐轮操作或完整复评。

## 现有档案

- [`2026-12-25_tb41-cpu-10x4-900s/`](2026-12-25_tb41-cpu-10x4-900s/summary.md)：原始冻结 900 秒探索批（40 次，不改动原档；旧统计漏读两题分组子项，且当时四组思考档位未对齐）。
- [`2026-12-25_tb41-cpu-10x4-900s_rescore-v2/`](2026-12-25_tb41-cpu-10x4-900s_rescore-v2/summary.md)：同一 40 次原始记录的离线 v2 复评（恢复嵌套 `components[].detail.criteria`，按真实阶段区分故障，不覆盖原档）。
- [`2026-12-26_gate-a-effort-wire/`](2026-12-26_gate-a-effort-wire/summary.md)：Gate A 四组思考档位脱敏抓包证据（确认 `low` 档逐轮一致）。
- [`2026-12-26_gate-b-oracle-nop-10x2/`](2026-12-26_gate-b-oracle-nop-10x2/summary.md)：Gate B 全部 10 题官方参考解 / 空白对照验证（Oracle 10/10，Nop 0/10）。
- [`2026-12-27_gate-b-oracle-nop-8newx2/`](2026-12-27_gate-b-oracle-nop-8newx2/summary.md)：M1 扩测 8 道全新题目的 Gate B 官方参考解 / 空白对照验证（Oracle 8/8 `reward=1.0`，Nop 0/8；详见[12 题扩测方案与零 Token 预检](../../docs/计划/Cogent-harness-benchmark扩测12题方案与预检.md)）。
- [`2026-12-26_tb41-2x4-low-check-1800s/`](2026-12-26_tb41-2x4-low-check-1800s/summary.md)：M1 复测计划 §3.1 小规模 `low` 档验收试水（2 题 × 4 组，1800s 上限；含 2 条主机取消后从容器恢复并经官方镜像补评的记录）。
- [生产排程首轮请求诊断](2026-12-26_production-planning-turn1/summary.md)保存 Cogent 与 pi 的脱敏回放数据及原始试验引用。
- [生产排程单题四组验收](2026-12-26_verify-pp-1x4-low-proxy-1800s/summary.md)保存真实运行的逐次评分、用量和离线看板，附[脱敏对账摘要](2026-12-26_verify-pp-1x4-low-proxy-1800s/proxy-reconcile.json)。
- [M1 三组重复性基线汇总（3 题 × 3 产品 × 3 轮）](2026-12-27_m1-low-3x3x3_baseline/summary.md)（结构化数据 [baseline.json](2026-12-27_m1-low-3x3x3_baseline/baseline.json)）汇总全部 11 份 `m1-low-3x3x3` 单作业精简档案（27 次有效试验、446 次逐请求代理对账通过、3 次已排除并补跑的故障原样留档；全部 11 份均通过严格 `--verify-traces`）。
- M1 并发摸底（2 题 × 3 并发 × 3 产品 = 18 次有效试验、296 次逐请求代理对账通过、0 错、`c=3` 较 `c=1` 省 59.0% 墙钟耗时，`2989.8s → 1226.3s`）：[swd-c1](2026-12-27_m1-low-concurrency-2x3_swd-c1/summary.md)、[swd-c2](2026-12-27_m1-low-concurrency-2x3_swd-c2/summary.md)、[swd-c3](2026-12-27_m1-low-concurrency-2x3_swd-c3/summary.md)、[edm-c1](2026-12-27_m1-low-concurrency-2x3_edm-c1/summary.md)、[edm-c2](2026-12-27_m1-low-concurrency-2x3_edm-c2/summary.md)、[edm-c3](2026-12-27_m1-low-concurrency-2x3_edm-c3/summary.md)（6/6 通过严格 `--verify-traces`）。
- M1 12 题扩测第 1 轮（`m1-low-12x3x3` R1，6 `dev` + 6 `holdout` = 36 次有效试验，三端均为 `5/12`；`30/36` 用量完整，`6/36` 超时边界不完整已于归档与看板标 `†`；`1,343` 条代理记录含 `1,336` 对账一致、`4` 超时切断在途、`3` 超时后未落盘、`0` 上游错）：[batched-eval-parity-r1](2026-12-27_m1-low-12x3x3_batched-eval-parity-r1/summary.md)、[mvcc-lsm-compaction-r1](2026-12-27_m1-low-12x3x3_mvcc-lsm-compaction-r1/summary.md)、[bun-sourcemap-leak-r1](2026-12-27_m1-low-12x3x3_bun-sourcemap-leak-r1/summary.md)、[react-lead-form-r1](2026-12-27_m1-low-12x3x3_react-lead-form-r1/summary.md)、[cargo-flight-dispatch-r1](2026-12-27_m1-low-12x3x3_cargo-flight-dispatch-r1/summary.md)、[freight-dispatch-shift-r1](2026-12-27_m1-low-12x3x3_freight-dispatch-shift-r1/summary.md)、[mp-checkpoint-consolidation-r1](2026-12-27_m1-low-12x3x3_mp-checkpoint-consolidation-r1/summary.md)、[telecom-entity-resolution-r1](2026-12-27_m1-low-12x3x3_telecom-entity-resolution-r1/summary.md)、[nextjs-performance-r1](2026-12-27_m1-low-12x3x3_nextjs-performance-r1/summary.md)、[intrastat-meldung-r1](2026-12-27_m1-low-12x3x3_intrastat-meldung-r1/summary.md)、[risk-scorer-replay-r1](2026-12-27_m1-low-12x3x3_risk-scorer-replay-r1/summary.md)、[wal-recovery-ordering-r1](2026-12-27_m1-low-12x3x3_wal-recovery-ordering-r1/summary.md)（注：R1 生成时存在任务偏移与产品偏移抵消缺陷，已完成修复并仅对 R2/R3 生效以保留 R1 原样证据）。
- [M1 12 题扩测 R1+R2 汇总（72 次有效试验）](2026-12-28_m1-low-12x3x3_r1r2-summary/summary.md)（结构化真源 [r1r2.json](2026-12-28_m1-low-12x3x3_r1r2-summary/r1r2.json)）：汇总全部 24 份 R1/R2 单作业档案及原始 `nextjs-performance-r2` 保留的 `pi` 有效试验（`cogent 12/24`、`pi 10/24`、`deepseek-harness 9/24`；`60/72` 用量完整，`12/72` 超时边界不完整已标 `†`；另有 5 次基础设施/429 配额故障已排除并留档）。R2 12 份单作业报告：[cargo-flight-dispatch-r2](2026-12-27_m1-low-12x3x3_cargo-flight-dispatch-r2/summary.md)、[freight-dispatch-shift-r2](2026-12-27_m1-low-12x3x3_freight-dispatch-shift-r2/summary.md)（已补录归档后落盘的第 53 条 `deepseek-harness` 响应并重建为 `0/3` 完整）、[mp-checkpoint-consolidation-r2](2026-12-27_m1-low-12x3x3_mp-checkpoint-consolidation-r2/summary.md)、[telecom-entity-resolution-r2](2026-12-27_m1-low-12x3x3_telecom-entity-resolution-r2/summary.md)、[batched-eval-parity-r2](2026-12-28_m1-low-12x3x3_batched-eval-parity-r2/summary.md)、[bun-sourcemap-leak-r2-retry1](2026-12-28_m1-low-12x3x3_bun-sourcemap-leak-r2-retry1/summary.md)、[intrastat-meldung-r2](2026-12-28_m1-low-12x3x3_intrastat-meldung-r2/summary.md)、[mvcc-lsm-compaction-r2](2026-12-28_m1-low-12x3x3_mvcc-lsm-compaction-r2/summary.md)、[nextjs-performance-r2-retry1](2026-12-28_m1-low-12x3x3_nextjs-performance-r2-retry1/summary.md)（补跑 `cogent` 与 `deepseek-harness`，保留原 `pi`）、[react-lead-form-r2](2026-12-28_m1-low-12x3x3_react-lead-form-r2/summary.md)、[risk-scorer-replay-r2](2026-12-28_m1-low-12x3x3_risk-scorer-replay-r2/summary.md)、[wal-recovery-ordering-r2](2026-12-28_m1-low-12x3x3_wal-recovery-ordering-r2/summary.md)。

| 层级 | 目录 | 是否入 Git | 存什么 |
| --- | --- | --- | --- |
| **精简档案** | `evals/reports/<run-id>/` | 是 | `config.yaml`（冻结配置）、`runs.json`（逐次结构化指标、题目校验和、版本及估价）、`summary.md`、`dashboard.html`（离线单文件看板） |
| **原始证据全集** | `evals/runs/...` | 否（`.gitignore`） | 完整原始 JSONL / `trajectory.json` / `verifier/` / `artifacts/` / `trial.log` |

## 归档与中断对账

`reconcile-harbor-job.py` 用于中断/取消/重启后的对账（**不篡改** Harbor 原生 `result.json`）：核对磁盘目录与作业统计差异、检查残余容器、校验 `verifier/reward.json`、`reward.txt` 与 `reward-details.json` 一致性，并在 `--stamp-recovered` 时仅为校验通过的恢复记录补写 `reward_valid` 与 `verifier_environment_mode`，输出 `<job-dir>/reconciliation.json`。

`summarize-harbor-job.py`（v2）默认**拒绝覆盖**已存在的 `evals/reports/<run-id>/`（除非显式传 `--overwrite`），会按唯一 `trial_id` 去重、解析嵌套 `components[].detail.criteria`、优先将 `reward_valid=false` 判为 `invalid_reward`（即使同时超时；仅 `setup_error` 保留为环境故障）、直接从客户端原始轨迹复算 `reasoningTokens`（不信任被归零的 `trajectory.json` 汇总，缺失时标 `unknown`、绝不按零计）、自动识别 `pi` 断流退出码 0 导致的未恢复上游错误并清除零请求占位 0 用量、显式标记 `recovered_after_host_cancel` 与作业统计陈旧告警。

```powershell
.\evals\.venv-harbor\Scripts\python.exe evals\scripts\summarize-harbor-job.py `
  evals\runs\harbor-trial\<job-name> `
  --archive <yyyy-mm-dd_short-label> `
  --verify-traces `
  --config-path evals\harbor\<config>.yaml `
  --dataset terminal-bench/terminal-bench-cpu-only `
  --timeout-sec 1800 `
  --reasoning-effort low `
  --budget-note "<预算说明>" `
  --alignment-note "<对齐说明>"
```

正式归档使用 `--verify-traces`。脚本核对 Harbor 计划次数、试验 ID、配置档位、原始轨迹用量和判分文件。试验 ID 重复、有资格进入有效分母的记录缺少分数，或核对发现差异时，脚本在写入报告前退出。逐轮实际发送的思考档位与请求耗时由实跑的脱敏网关记录验证。对已有归档可用下列命令，只读核对结果和重新生成的报告。旧报告使用历史渲染与分类规则时，应以其归档版本复查。

```powershell
.\evals\.venv-harbor\Scripts\python.exe evals\scripts\summarize-harbor-job.py `
  evals\runs\harbor-trial\trial-tb-cpu-2x4-low-1800s `
  --verify-archive evals\reports\2026-12-26_tb41-2x4-low-check-1800s `
  --verify-traces
```

## 代理用量对账

经 Magpie 元数据代理运行的评测，每个作业使用独立的新日志，每次执行使用唯一的路径标签。代理拒绝复用已有日志，序号从 1 起，按完成顺序写入。结束后先核对代理日志，成功后再按上面的流程核验评分和归档。精简档案可附成功的 `proxy-reconcile.json`，其中的作业和代理日志路径用仓库相对路径。旧批次只有客户端记录时，仅能复核已留存的证据。

```powershell
.\evals\.venv-harbor\Scripts\python.exe evals\scripts\reconcile-proxy-usage.py `
  evals\runs\harbor-verify\verify-production-planning-1x4-low-proxy-1800s `
  --proxy-log evals\runs\harbor-verify\proxy-meta.jsonl
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
```

- `response_id` 按响应 ID 匹配用量，允许并发导致的完成顺序变化。Cogent、pi 的试水转录提供该字段。
- `usage_multiset` 比较每种输入、缓存、输出和双方可核验的推理用量组合出现的次数。DSH 使用状态事件，ZCode 使用请求完成事件。相同用量的多个请求无法靠此确定先后顺序或身份。
- `totals_only` 表示仅有汇总账单，能核对合计和已有的请求数，逐轮归因仍待验证。报告单列代理缺少缓存值的请求数，客户端缺少推理用量时注明来源。
- 计时起点为代理开始向上游发请求。`first_response_ms` 是收到响应头的时间，`first_sse_data_ms` 可包含角色声明，`first_token_ms` 取首次思考内容、正文或工具调用数据中最早的一项，正文延迟看 `first_content_ms`。这些是代理侧观测值。

## 跨次对比

```powershell
.\evals\.venv-harbor\Scripts\python.exe evals\scripts\compare-reports.py `
  evals\reports\<base-run-id> `
  evals\reports\<next-run-id> `
  --out evals\reports\diff_<base>_vs_<next>.md
```

`compare-reports.py`（v2）将同题多次尝试按列表保留（不覆盖先成功再失败），按 `trial_id` 去重，并与汇总脚本严格保持同一有效性规则（`reward_valid=false` 永不计入通过或有效分母，即使同时超时）。当 `dataset`、`timeoutSec`、`models`、`reasoningEffort` 不一致时会阻止严格配对差值；单题 `task_checksum` **变化或缺失**都会将该题移出严格配对统计；`agentVersions` 变化允许配对并显式标注。任一侧用量/费用缺失或存在超时边界不完整标记（`usage_complete=false`、`proxy_timeout_aborted>0`、`proxy_post_timeout_unflushed>0`）时屏蔽百分比节省；含恢复补评记录时会显式披露。

代理收尾使用 `magpie-metadata-proxy.py` 的 `stop_proxy()` 排空在途请求后才允许运行对账与归档（`detached-harbor-runner.py` 默认等待 `60s`，超时仍未排空时拒绝归档）。

## 数据核验与汇报纪律

每次分析跑批结果或定位开销/失败根因，必须遵守以下规则，未通过核验的数据禁止写入结论：

1. **原始真源复算，拒绝凭记忆或转述**：汇报的每个数字必须能回溯到原始日志路径与字段（如 pi/Cogent JSONL 的 `message.usage`、`dsh-events.jsonl` 的 `status.usage`、`zcode.jsonl` 的 `result.usage` 与 `session.updated.payload.usage`、`verifier/reward-details.json`），并核对与 `runs.json` 一致（断言误差为 0）。
2. **跨产品严格同口径**：比较“末轮上下文”时只比纯输入（`input + cacheRead + cacheWrite`，不含 `output`），禁止拿某一方的 `contextUsed`（含输出）去比另一方的纯输入；比较“单步增长”时必须列出上一轮全部工具调用与返回字符数（注意并行工具调用的叠加效应）。
3. **结论必须标注四级证据等级**：
   - **已观测**：有原始日志路径和可复算数值；
   - **待验证**：存在合理解释，但未做抓包拆分或对照实验；
   - **已证实**：经原始请求抓包、模型实测分词或控制变量对照实验复现因果；
   - **可优化**：已证实收益，且验证未损害现有产品能力（如无头模式交付事件 `outputs.updated`、桌面 UI 协作能力等）。
4. **前缀与开销归因必须实测请求体**：禁止仅凭首轮总 Token 差值就下结论说“来自某提示词/某工具”。必须先捕获真实发出的 `/v1/chat/completions` 请求体（如 `evals/scripts/measure-turn1-payload.py`），分别测出字节/字符与同一目标模型的实测 `prompt_tokens` 消融差值；代理分词器仅作标注参考，不能冒充目标模型真实 Token。
5. **不得为跑分削减产品能力**：无头模式仍需保留完整产品语义（产物申报、保存、事件通知与恢复）；如要评估开销，只能区分“可无损收口的冗余”与“有产品价值的成本”，并用真实对照实验决定取舍。

## 打开本地看板

- **日常查看优先使用 Harbor Viewer**。从作业下钻到单次试验，查看判分明细、产物和可用的 ATIF 轨迹。以下命令在本机 `127.0.0.1` 打开试水作业。

  ```powershell
  .\evals\.venv-harbor\Scripts\harbor.exe view evals\runs\harbor-trial
  ```

- **历史单次离线报告**位于 `evals/reports/<run-id>/dashboard.html`，可直接打开。
- **已知兼容状态（2026-12-26 复核）**：`trial-tb-cpu-2x4-low-1800s` 的两条恢复记录（`h8AnffH`、`siopAbn`）已由 `reconcile-harbor-job.py --stamp-recovered` 按 Harbor `TrialResult` 修复为合法 UUIDv5 + 完整元字段（保留 `legacyRecoveredTrialId`）；8 条试水记录全部具备通过 `Trajectory.model_validate` 的 ATIF `trajectory.json`（含两条 Cogent 转录，由 [cogent_atif.py](../harbor/cogent_atif.py) 复用 Harbor `pi` 转换器生成）。跨批正式比较仍须走 `compare-reports.py` 核对档位、时限与校验和；`regrade` 衍生行已自动排除出执行数/Token/费用合计。详见[原生能力与验收证据](../../docs/计划/Cogent-harness-benchmark调研与证据.md#8-harbor-0310-原生能力核验2026-12-26)。
