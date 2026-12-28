# Benchmark Archive: `2026-12-28_m1-low-12x3x3_risk-scorer-replay-r2`

- **Grader**: `harbor-native-v2` · **Runtime SHA**: `68b99a300ccb` · **Archiver SHA**: `84af7c136406`
- **Dataset**: `terminal-bench/terminal-bench-cpu-only` · **Timeout**: `1800s` · **Reasoning**: `low`
- **Models**: `workbuddy/deepseek-v4.1-flash` · **Trials**: **3** (deduped 0) · **Known Est. Upper**: **`$3.8843`** (missing cost: 0)
- **Pricing**: Magpie 2026-12-25 prompt=$0.15/1M output=$0.60/1M (no cache discount; upper bound)
- **Budget note**: m1-low-12x3x3 detached concurrent(c=3) run (risk-scorer-replay-r2, n_concurrent_trials=3, max_retries=0); uniform 1800s agent execution cap; NOT comparable to TB 4.1 official 28800s leaderboard. Magpie pricing 2026-12-26: prompt=USD 0.15/1M, input_cache_read=USD 0.003/1M, completion=USD 0.60/1M.
- **Alignment note**: Routed via sanitized metadata-only loopback tee proxy with unique per-trial /tag/<label> and fresh per-job proxy log; reasoning_effort, model, stream integrity, latencies, and per-response usage verified by reconcile-proxy-usage.py.
- **Raw evidence (local)**: `evals/runs/harbor-retest/m1-low-12x3x3/jobs/risk-scorer-replay-r2`

## Agent Summary

| Agent | Version | Valid Pass | Full Pass | Sub-Criteria | TO / Setup / RunErr / BadRew | Input (incl. cache) | Tok Cov | Cache Hit | Output | Reasoning Tok (cov) | Known Est. Upper USD | Med Setup (s) | Med Exec (s) |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `cogent` | `68b99a300ccb-pi1.5.2` | **1/1 (100.0%)** | 1/1 (100.0%) | 5/5 | 0 / 0 / 0 / 0 | 3,464,061 | 1/1 | 96.4% | 79,643 | 49,314 (1/1) | $0.5674 | 6.2 | 425.9 |
| `deepseek-harness` | `0.3.0-rc.4` | **1/1 (100.0%)** | 1/1 (100.0%) | 5/5 | 0 / 0 / 0 / 0 | 15,230,746 | 1/1 | 98.1% | 200,583 | unknown (0/1) | $2.4050 | 10.7 | 1040.1 |
| `pi` | `1.5.2` | **0/1 (0.0%)** | 0/1 (0.0%) | 2/5 | 0 / 0 / 0 / 0 | 5,486,351 | 1/1 | 98.4% | 148,355 | 99,114 (1/1) | $0.9120 | 5.4 | 892.2 |

## Per-Task Matrix

| Task | `cogent` | `deepseek-harness` | `pi` |
| --- | --- | --- | --- |
| `risk-scorer-replay` | **1** (OK 5/5, 426s, $0.567) | **1** (OK 5/5, 1040s, $2.405) | **0** (OK 2/5, 892s, $0.912) |
