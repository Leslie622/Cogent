# Benchmark Archive: `2026-12-27_m1-low-concurrency-2x3_edm-c1`

- **Grader**: `harbor-native-v2` · **Runtime SHA**: `68b99a300ccb` · **Archiver SHA**: `9dabae66cc9e`
- **Dataset**: `terminal-bench/terminal-bench-cpu-only` · **Timeout**: `1800s` · **Reasoning**: `low`
- **Models**: `workbuddy/deepseek-v4.1-flash` · **Trials**: **3** (deduped 0) · **Known Est. Upper**: **`$0.5293`** (missing cost: 0)
- **Pricing**: Magpie 2026-12-25 prompt=$0.15/1M output=$0.60/1M (no cache discount; upper bound)
- **Budget note**: m1-low-concurrency-2x3 detached serial run (edm-c1, n_concurrent_trials=1, max_retries=0); uniform 1800s agent execution cap; NOT comparable to TB 4.1 official 28800s leaderboard. Magpie pricing 2026-12-26: prompt=USD 0.15/1M, input_cache_read=USD 0.003/1M, completion=USD 0.60/1M.
- **Alignment note**: Routed via sanitized metadata-only loopback tee proxy with unique per-trial /tag/<label> and fresh per-job proxy log; reasoning_effort, model, stream integrity, latencies, and per-response usage verified by reconcile-proxy-usage.py.
- **Raw evidence (local)**: `evals/runs/harbor-retest/m1-low-concurrency-2x3/jobs/edm-c1`

## Agent Summary

| Agent | Version | Valid Pass | Full Pass | Sub-Criteria | TO / Setup / RunErr / BadRew | Input (incl. cache) | Tok Cov | Cache Hit | Output | Reasoning Tok (cov) | Known Est. Upper USD | Med Setup (s) | Med Exec (s) |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `cogent` | `68b99a300ccb-pi1.5.2` | **1/1 (100.0%)** | 1/1 (100.0%) | 11/11 | 0 / 0 / 0 / 0 | 1,306,471 | 1/1 | 98.0% | 61,713 | 48,365 (1/1) | $0.2330 | 4.2 | 613.9 |
| `deepseek-harness` | `0.3.0-rc.4` | **1/1 (100.0%)** | 1/1 (100.0%) | 11/11 | 0 / 0 / 0 / 0 | 959,972 | 1/1 | 96.9% | 45,131 | unknown (0/1) | $0.1711 | 7.7 | 417.1 |
| `pi` | `1.5.2` | **1/1 (100.0%)** | 1/1 (100.0%) | 11/11 | 0 / 0 / 0 / 0 | 662,873 | 1/1 | 96.9% | 43,030 | 32,571 (1/1) | $0.1252 | 3.1 | 434.4 |

## Per-Task Matrix

| Task | `cogent` | `deepseek-harness` | `pi` |
| --- | --- | --- | --- |
| `embedding-drift-monitor` | **1** (OK 11/11, 614s, $0.233) | **1** (OK 11/11, 417s, $0.171) | **1** (OK 11/11, 434s, $0.125) |
