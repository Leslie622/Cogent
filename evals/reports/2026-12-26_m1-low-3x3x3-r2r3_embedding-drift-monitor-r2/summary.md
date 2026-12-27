# Benchmark Archive: `2026-12-26_m1-low-3x3x3-r2r3_embedding-drift-monitor-r2`

- **Grader**: `harbor-native-v2` · **Runtime SHA**: `68b99a300ccb` · **Archiver SHA**: `be7ae9bf6603`
- **Dataset**: `terminal-bench/terminal-bench-cpu-only` · **Timeout**: `1800s` · **Reasoning**: `low`
- **Models**: `workbuddy/deepseek-v4.1-flash` · **Trials**: **3** (deduped 0) · **Known Est. Upper**: **`$0.3296`** (missing cost: 0)
- **Pricing**: Magpie 2026-12-25 prompt=$0.15/1M output=$0.60/1M (no cache discount; upper bound)
- **Budget note**: m1-low-3x3x3-r2r3 detached serial retest (embedding-drift-monitor-r2, n_concurrent_trials=1, max_retries=0); uniform 1800s agent execution cap; NOT comparable to TB 4.1 official 28800s leaderboard. Magpie pricing 2026-12-26: prompt=USD 0.15/1M, input_cache_read=USD 0.003/1M, completion=USD 0.60/1M.
- **Alignment note**: Routed via sanitized metadata-only loopback tee proxy with unique per-trial /tag/<label> and fresh per-job proxy log; reasoning_effort, model, stream integrity, latencies, and per-response usage verified by reconcile-proxy-usage.py.
- **Raw evidence (local)**: `evals/runs/harbor-retest/m1-low-3x3x3-r2r3/jobs/embedding-drift-monitor-r2`

## Agent Summary

| Agent | Version | Valid Pass | Full Pass | Sub-Criteria | TO / Setup / RunErr / BadRew | Input (incl. cache) | Tok Cov | Cache Hit | Output | Reasoning Tok (cov) | Known Est. Upper USD | Med Setup (s) | Med Exec (s) |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `cogent` | `68b99a300ccb-pi1.5.2` | **1/1 (100.0%)** | 1/1 (100.0%) | 11/11 | 0 / 0 / 0 / 0 | 574,876 | 1/1 | 95.5% | 45,788 | 35,814 (1/1) | $0.1137 | 4.2 | 442.8 |
| `deepseek-harness` | `0.3.0-rc.4` | **1/1 (100.0%)** | 1/1 (100.0%) | 11/11 | 0 / 0 / 0 / 0 | 896,486 | 1/1 | 95.7% | 46,386 | unknown (0/1) | $0.1623 | 11.2 | 428.5 |
| `pi` | `1.5.2` | **1/1 (100.0%)** | 1/1 (100.0%) | 11/11 | 0 / 0 / 0 / 0 | 259,067 | 1/1 | 94.5% | 24,607 | 16,309 (1/1) | $0.0536 | 3.4 | 145.6 |

## Per-Task Matrix

| Task | `cogent` | `deepseek-harness` | `pi` |
| --- | --- | --- | --- |
| `embedding-drift-monitor` | **1** (OK 11/11, 443s, $0.114) | **1** (OK 11/11, 428s, $0.162) | **1** (OK 11/11, 146s, $0.054) |
