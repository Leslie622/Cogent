# Benchmark Archive: `2026-12-27_m1-low-concurrency-2x3_edm-c2`

- **Grader**: `harbor-native-v2` · **Runtime SHA**: `68b99a300ccb` · **Archiver SHA**: `9dabae66cc9e`
- **Dataset**: `terminal-bench/terminal-bench-cpu-only` · **Timeout**: `1800s` · **Reasoning**: `low`
- **Models**: `workbuddy/deepseek-v4.1-flash` · **Trials**: **3** (deduped 0) · **Known Est. Upper**: **`$0.2952`** (missing cost: 0)
- **Pricing**: Magpie 2026-12-25 prompt=$0.15/1M output=$0.60/1M (no cache discount; upper bound)
- **Budget note**: m1-low-concurrency-2x3 detached concurrent(c=2) run (edm-c2, n_concurrent_trials=2, max_retries=0); uniform 1800s agent execution cap; NOT comparable to TB 4.1 official 28800s leaderboard. Magpie pricing 2026-12-26: prompt=USD 0.15/1M, input_cache_read=USD 0.003/1M, completion=USD 0.60/1M.
- **Alignment note**: Routed via sanitized metadata-only loopback tee proxy with unique per-trial /tag/<label> and fresh per-job proxy log; reasoning_effort, model, stream integrity, latencies, and per-response usage verified by reconcile-proxy-usage.py.
- **Raw evidence (local)**: `evals/runs/harbor-retest/m1-low-concurrency-2x3/jobs/edm-c2`

## Agent Summary

| Agent | Version | Valid Pass | Full Pass | Sub-Criteria | TO / Setup / RunErr / BadRew | Input (incl. cache) | Tok Cov | Cache Hit | Output | Reasoning Tok (cov) | Known Est. Upper USD | Med Setup (s) | Med Exec (s) |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `cogent` | `68b99a300ccb-pi1.5.2` | **1/1 (100.0%)** | 1/1 (100.0%) | 11/11 | 0 / 0 / 0 / 0 | 497,166 | 1/1 | 96.6% | 29,291 | 22,239 (1/1) | $0.0921 | 4.8 | 265.0 |
| `deepseek-harness` | `0.3.0-rc.4` | **1/1 (100.0%)** | 1/1 (100.0%) | 11/11 | 0 / 0 / 0 / 0 | 571,039 | 1/1 | 97.7% | 39,083 | unknown (0/1) | $0.1091 | 8.9 | 317.9 |
| `pi` | `1.5.2` | **0/1 (0.0%)** | 0/1 (0.0%) | 10/11 | 0 / 0 / 0 / 0 | 476,149 | 1/1 | 94.4% | 37,613 | 28,474 (1/1) | $0.0940 | 3.9 | 360.9 |

## Per-Task Matrix

| Task | `cogent` | `deepseek-harness` | `pi` |
| --- | --- | --- | --- |
| `embedding-drift-monitor` | **1** (OK 11/11, 265s, $0.092) | **1** (OK 11/11, 318s, $0.109) | **0** (OK 10/11, 361s, $0.094) |
