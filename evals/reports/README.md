# 评测留档与对比指南 (`evals/reports/`)

本目录保存可跨版本复查的精简档案。只有推送并核对远端提交后，才能确认精简档案已在异地留存。原始证据另存，精简档案无法还原逐轮操作或完整复评。

## 现有档案

- [`2026-12-25_tb41-cpu-10x4-900s/`](2026-12-25_tb41-cpu-10x4-900s/summary.md)：原始冻结 900 秒探索批（40 次，不改动原档；旧统计漏读两题分组子项，且当时四组思考档位未对齐）。
- [`2026-12-25_tb41-cpu-10x4-900s_rescore-v2/`](2026-12-25_tb41-cpu-10x4-900s_rescore-v2/summary.md)：同一 40 次原始记录的离线 v2 复评（恢复嵌套 `components[].detail.criteria`，按真实阶段区分故障，不覆盖原档）。
- [`2026-12-26_gate-a-effort-wire/`](2026-12-26_gate-a-effort-wire/summary.md)：Gate A 四组思考档位脱敏抓包证据（确认 `low` 档逐轮一致）。
- [`2026-12-26_gate-b-oracle-nop-10x2/`](2026-12-26_gate-b-oracle-nop-10x2/summary.md)：Gate B 全部 10 题官方参考解 / 空白对照验证（Oracle 10/10，Nop 0/10）。
- [`2026-12-26_tb41-2x4-low-check-1800s/`](2026-12-26_tb41-2x4-low-check-1800s/summary.md)：M1 复测计划 §3.1 小规模 `low` 档验收试水（2 题 × 4 组，1800s 上限；含 2 条主机取消后从容器恢复并经官方镜像补评的记录）。

| 层级 | 目录 | 是否入 Git | 存什么 |
| --- | --- | --- | --- |
| **精简档案** | `evals/reports/<run-id>/` | 是 | `config.yaml`（冻结配置）、`runs.json`（逐次结构化指标、题目校验和、版本及估价）、`summary.md`、`dashboard.html`（离线单文件看板） |
| **原始证据全集** | `evals/runs/...` | 否（`.gitignore`） | 完整原始 JSONL / `trajectory.json` / `verifier/` / `artifacts/` / `trial.log` |

## 归档与中断对账

`reconcile-harbor-job.py` 用于中断/取消/重启后的对账（**不篡改** Harbor 原生 `result.json`）：核对磁盘目录与作业统计差异、检查残余容器、校验 `verifier/reward.json`、`reward.txt` 与 `reward-details.json` 一致性，并在 `--stamp-recovered` 时仅为校验通过的恢复记录补写 `reward_valid` 与 `verifier_environment_mode`，输出 `<job-dir>/reconciliation.json`。

`summarize-harbor-job.py`（v2）默认**拒绝覆盖**已存在的 `evals/reports/<run-id>/`（除非显式传 `--overwrite`），会按唯一 `trial_id` 去重、解析嵌套 `components[].detail.criteria`、优先将 `reward_valid=false` 判为 `invalid_reward`（即使同时超时）、采集显式上报的 `reasoningTokens`（缺失时标 `unknown`，不按零计）、显式标记 `recovered_after_host_cancel` 与作业统计陈旧告警。

```powershell
.\evals\.venv-harbor\Scripts\python.exe evals\scripts\summarize-harbor-job.py `
  evals\runs\harbor-trial\<job-name> `
  --archive <yyyy-mm-dd_short-label> `
  --config-path evals\harbor\<config>.yaml `
  --dataset terminal-bench/terminal-bench-cpu-only `
  --timeout-sec 1800 `
  --reasoning-effort low `
  --budget-note "<预算说明>" `
  --alignment-note "<对齐说明>"
```

## 跨次对比

```powershell
.\evals\.venv-harbor\Scripts\python.exe evals\scripts\compare-reports.py `
  evals\reports\<base-run-id> `
  evals\reports\<next-run-id> `
  --out evals\reports\diff_<base>_vs_<next>.md
```

`compare-reports.py`（v2）将同题多次尝试按列表保留（不覆盖先成功再失败），按 `trial_id` 去重，并与汇总脚本严格保持同一有效性规则（`reward_valid=false` 永不计入通过或有效分母，即使同时超时）。当 `dataset`、`timeoutSec`、`models`、`reasoningEffort` 不一致时会阻止严格配对差值；单题 `task_checksum` **变化或缺失**都会将该题移出严格配对统计；`agentVersions` 变化允许配对并显式标注。任一侧用量/费用不完整时屏蔽百分比节省；含恢复补评记录时会显式披露。

## 打开本地看板

- **单次离线报告**（双击即开，无须服务）：`evals/reports/<run-id>/dashboard.html`
- **Harbor 轨迹浏览服务**（仅限本机 `127.0.0.1`）：
  ```powershell
  .\evals\.venv-harbor\Scripts\harbor.exe view D:\Desktop\Cogent\evals\runs\harbor-trial
  ```
