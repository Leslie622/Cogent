# Benchmark Archive: `2026-12-26_m1-low-3x3x3_production-planning-r1`

- **Grader**: `harbor-native-v2` · **Runtime SHA**: `68b99a300ccb` · **Archiver SHA**: `76152a842a43`
- **Dataset**: `terminal-bench/terminal-bench-cpu-only` · **Timeout**: `1800s` · **Reasoning**: `low`
- **Models**: `workbuddy/deepseek-v4.1-flash` · **Trials**: **3** (deduped 0) · **Known Est. Upper**: **`$0.4587`** (missing cost: 1)
- **Pricing**: Magpie 2026-12-25 prompt=$0.15/1M output=$0.60/1M (no cache discount; upper bound)
- **Budget note**: m1-low-3x3x3 original attempt 1 (production-planning-r1, n_concurrent_trials=1, max_retries=0); pi failed during setup (NetworkConnectionError fetching nvm install.sh); cogent and deepseek-harness passed 20/20; uniform 1800s cap.
- **Alignment note**: Routed via sanitized metadata-only loopback tee proxy (127.0.0.1:3426 -> 127.0.0.1:3425); reconcile-proxy-usage.py returned FAIL solely due to pi setup error (0 requests); cogent 16/16 (response_id) and dsh 18/18 (usage_multiset) passed with effort=low and max_completion_tokens=128000.
- **Raw evidence (local)**: `evals/runs/harbor-retest/m1-low-3x3x3/jobs/production-planning-r1`

## Agent Summary

| Agent | Version | Valid Pass | Full Pass | Sub-Criteria | TO / Setup / RunErr / BadRew | Input (incl. cache) | Tok Cov | Cache Hit | Output | Reasoning Tok (cov) | Known Est. Upper USD | Med Setup (s) | Med Exec (s) |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `cogent` | `68b99a300ccb-pi1.5.2` | **1/1 (100.0%)** | 1/1 (100.0%) | 20/20 | 0 / 0 / 0 / 0 | 1,104,604 | 1/1 | 87.4% | 73,887 | 65,733 (1/1) | $0.2100 | 24.4 | 850.6 |
| `deepseek-harness` | `0.3.0-rc.4` | **1/1 (100.0%)** | 1/1 (100.0%) | 20/20 | 0 / 0 / 0 / 0 | 1,303,529 | 1/1 | 88.1% | 88,640 | unknown (0/1) | $0.2487 | 269.1 | 1059.2 |
| `pi` | `1.5.2` | **-** | 0/1 (0.0%) | - | 0 / 1 / 0 / 0 | unknown | 0/1 | - | unknown | unknown (0/1) | unknown | 294.1 | - |

> `*` Incomplete token/cost coverage; unknown entries are excluded from known sums and never treated as zero.

## Per-Task Matrix

| Task | `cogent` | `deepseek-harness` | `pi` |
| --- | --- | --- | --- |
| `production-planning` | **1** (OK 20/20, 851s, $0.210) | **1** (OK 20/20, 1059s, $0.249) | **-** (ENV, ?, unk) |
