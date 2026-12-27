# Benchmark Archive: `2026-12-27_m1-low-12x3x3_risk-scorer-replay-r1`

- **Grader**: `harbor-native-v2` · **Runtime SHA**: `68b99a300ccb` · **Archiver SHA**: `6a8d595228b1`
- **Dataset**: `terminal-bench/terminal-bench-cpu-only` · **Timeout**: `1800s` · **Reasoning**: `low`
- **Models**: `workbuddy/deepseek-v4.1-flash` · **Trials**: **3** (deduped 0) · **Known Est. Upper**: **`$3.1406`** (missing cost: 0)
- **Pricing**: Magpie 2026-12-25 prompt=$0.15/1M output=$0.60/1M (no cache discount; upper bound)
- **Budget note**: m1-low-12x3x3 detached concurrent(c=3) run (risk-scorer-replay-r1, n_concurrent_trials=3, max_retries=0); uniform 1800s agent execution cap; NOT comparable to TB 4.1 official 28800s leaderboard. Magpie pricing 2026-12-26: prompt=USD 0.15/1M, input_cache_read=USD 0.003/1M, completion=USD 0.60/1M.
- **Alignment note**: Routed via sanitized metadata-only loopback tee proxy with unique per-trial /tag/<label> and fresh per-job proxy log; reasoning_effort, model, stream integrity, latencies, and per-response usage verified by reconcile-proxy-usage.py.
- **Raw evidence (local)**: `evals/runs/harbor-retest/m1-low-12x3x3/jobs/risk-scorer-replay-r1`

## Agent Summary

| Agent | Version | Valid Pass | Full Pass | Sub-Criteria | TO / Setup / RunErr / BadRew | Input (incl. cache) | Tok Cov | Cache Hit | Output | Reasoning Tok (cov) | Known Est. Upper USD | Med Setup (s) | Med Exec (s) |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `cogent` | `68b99a300ccb-pi1.5.2` | **1/1 (100.0%)** | 1/1 (100.0%) | 5/5 | 0 / 0 / 0 / 0 | 10,424,079 | 1/1 | 99.4% | 174,076 | 116,229 (1/1) | $1.6681 | 5.9 | 812.7 |
| `deepseek-harness` | `0.3.0-rc.4` | **0/1 (0.0%)** | 0/1 (0.0%) | 2/5 | 0 / 0 / 0 / 0 | 5,034,601 | 1/1 | 99.1% | 106,856 | unknown (0/1) | $0.8193 | 9.6 | 540.8 |
| `pi` | `1.5.2` | **0/1 (0.0%)** | 0/1 (0.0%) | 2/5 | 0 / 0 / 0 / 0 | 4,049,982 | 1/1 | 98.4% | 76,199 | 44,056 (1/1) | $0.6532 | 5.0 | 382.9 |

## Per-Task Matrix

| Task | `cogent` | `deepseek-harness` | `pi` |
| --- | --- | --- | --- |
| `risk-scorer-replay` | **1** (OK 5/5, 813s, $1.668) | **0** (OK 2/5, 541s, $0.819) | **0** (OK 2/5, 383s, $0.653) |
