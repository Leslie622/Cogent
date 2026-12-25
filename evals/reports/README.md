# 评测留档与对比指南 (`evals/reports/`)

本目录保存可跨版本复查的精简档案。只有推送并核对远端提交后，才能确认精简档案已在异地留存。原始证据另存，精简档案无法还原逐轮操作或完整复评。

> [2026-12-25 终端试跑](2026-12-25_tb41-cpu-10x4-900s/summary.md)仅供诊断。10 题各跑四组，每组每题一次，执行上限 900 秒。配置中的 `off` 仅表示请求值，实际推理档位未知。原报告漏读两题的嵌套检查项，整题判分不受影响。请保留原档，复评另取批次名。

| 层级 | 目录 | 是否入 Git | 存什么 |
| --- | --- | --- | --- |
| **精简档案** | `evals/reports/<run-id>/` | 是 | `config.yaml`（冻结配置）、`runs.json`（逐次结构化指标、题目校验和、版本及估价）、`summary.md`、`dashboard.html`（离线单文件看板） |
| **原始证据全集** | `evals/runs/...` | 否（`.gitignore`） | 完整原始 JSONL / `trajectory.json` / `verifier/` / `artifacts/` / `trial.log` |

## 归档一次新跑批

下例采用试跑时的 900 秒设置。使用未占用的目录名，脚本会覆盖同名文件。按实际批次核对模型、预算、代码版本与说明，提交前检查配置和异常摘要有无凭据。

```powershell
.\evals\.venv-harbor\Scripts\python.exe evals\scripts\summarize-harbor-job.py `
  evals\runs\harbor-pilot\<job-name> `
  --archive <yyyy-mm-dd_short-label> `
  --config-path evals\harbor\<config>.yaml `
  --dataset terminal-bench/terminal-bench-cpu-only `
  --timeout-sec 900
```

## 跨次对比（仅限每组每题一次）

```powershell
.\evals\.venv-harbor\Scripts\python.exe evals\scripts\compare-reports.py `
  evals\reports\2026-12-25_tb41-cpu-10x4-900s `
  evals\reports\<next-run-id> `
  --out evals\reports\diff_<base>_vs_<next>.md
```

脚本按题名和产品配对，输出逐题差异和汇总。数据集、执行上限、模型、版本和题目校验和变化只触发提示，仍可能进入汇总。重复试验会被最后一条覆盖，缺失用量会按零汇总。遇到上述情况或无效判分时，先查阅两份逐次记录，暂缓判断进退。

## 打开本地看板

- **单次离线报告**（双击即开，无须服务）：`evals/reports/<run-id>/dashboard.html`
- **Harbor 轨迹浏览服务**（仅限本机 `127.0.0.1`）：
  ```powershell
  .\evals\.venv-harbor\Scripts\harbor.exe view D:\Desktop\Cogent\evals\runs\harbor-pilot
  ```
