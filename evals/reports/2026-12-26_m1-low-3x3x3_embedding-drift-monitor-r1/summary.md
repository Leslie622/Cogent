# Benchmark Archive: `2026-12-26_m1-low-3x3x3_embedding-drift-monitor-r1`

- **Grader**: `harbor-native-v2` · **Runtime SHA**: `68b99a300ccb` · **Archiver SHA**: `1b38425d03f7`
- **Dataset**: `terminal-bench/terminal-bench-cpu-only` · **Timeout**: `1800s` · **Reasoning**: `low`
- **Models**: `workbuddy/deepseek-v4.1-flash` · **Trials**: **3** (deduped 0) · **Known Est. Upper**: **`$0.2112`** (missing cost: 0)
- **Pricing**: Magpie 2026-12-25 prompt=$0.15/1M output=$0.60/1M (no cache discount; upper bound)
- **Budget note**: m1-low-3x3x3 serial retest (embedding-drift-monitor-r1, n_concurrent_trials=1, max_retries=0); uniform 1800s agent execution cap; NOT comparable to TB 4.1 official 28800s leaderboard. Magpie pricing 2026-12-26: prompt=USD 0.15/1M, input_cache_read=USD 0.003/1M, completion=USD 0.60/1M.
- **Alignment note**: Routed via sanitized metadata-only loopback tee proxy (127.0.0.1:3426 -> 127.0.0.1:3425) with unique per-trial /tag/<label> and fresh per-job proxy log; reasoning_effort, model, stream integrity, latencies, and per-response usage verified by reconcile-proxy-usage.py.
- **Raw evidence (local)**: `evals/runs/harbor-retest/m1-low-3x3x3/jobs/embedding-drift-monitor-r1`

## Agent Summary

| Agent | Version | Valid Pass | Full Pass | Sub-Criteria | TO / Setup / RunErr / BadRew | Input (incl. cache) | Tok Cov | Cache Hit | Output | Reasoning Tok (cov) | Known Est. Upper USD | Med Setup (s) | Med Exec (s) |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `cogent` | `68b99a300ccb-pi1.5.2` | **1/1 (100.0%)** | 1/1 (100.0%) | 11/11 | 0 / 0 / 0 / 0 | 356,810 | 1/1 | 90.8% | 24,764 | 16,597 (1/1) | $0.0684 | 15.4 | 168.8 |
| `deepseek-harness` | `0.3.0-rc.4` | **0/1 (0.0%)** | 0/1 (0.0%) | 10/11 | 0 / 0 / 0 / 0 | 274,037 | 1/1 | 92.2% | 19,894 | unknown (0/1) | $0.0530 | 233.4 | 170.3 |
| `pi` | `1.5.2` | **1/1 (100.0%)** | 1/1 (100.0%) | 11/11 | 0 / 0 / 0 / 0 | 459,166 | 1/1 | 95.8% | 34,843 | 24,941 (1/1) | $0.0898 | 3.3 | 255.0 |

## Per-Task Matrix

| Task | `cogent` | `deepseek-harness` | `pi` |
| --- | --- | --- | --- |
| `embedding-drift-monitor` | **1** (OK 11/11, 169s, $0.068) | **0** (OK 10/11, 170s, $0.053) | **1** (OK 11/11, 255s, $0.090) |
