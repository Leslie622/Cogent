# Benchmark Archive: `2026-12-27_m1-low-12x3x3_mp-checkpoint-consolidation-r2`

- **Grader**: `harbor-native-v2` · **Runtime SHA**: `68b99a300ccb` · **Archiver SHA**: `84af7c136406`
- **Dataset**: `terminal-bench/terminal-bench-cpu-only` · **Timeout**: `1800s` · **Reasoning**: `low`
- **Models**: `workbuddy/deepseek-v4.1-flash` · **Trials**: **3** (deduped 0) · **Known Est. Upper**: **`$2.0336`** (missing cost: 0)
- **Pricing**: Magpie 2026-12-25 prompt=$0.15/1M output=$0.60/1M (no cache discount; upper bound)
- **Budget note**: m1-low-12x3x3 detached concurrent(c=3) run (mp-checkpoint-consolidation-r2, n_concurrent_trials=3, max_retries=0); uniform 1800s agent execution cap; NOT comparable to TB 4.1 official 28800s leaderboard. Magpie pricing 2026-12-26: prompt=USD 0.15/1M, input_cache_read=USD 0.003/1M, completion=USD 0.60/1M.
- **Alignment note**: Routed via sanitized metadata-only loopback tee proxy with unique per-trial /tag/<label> and fresh per-job proxy log; reasoning_effort, model, stream integrity, latencies, and per-response usage verified by reconcile-proxy-usage.py.
- **Raw evidence (local)**: `evals/runs/harbor-retest/m1-low-12x3x3/jobs/mp-checkpoint-consolidation-r2`

## Agent Summary

| Agent | Version | Valid Pass | Full Pass | Sub-Criteria | TO / Setup / RunErr / BadRew | Input (incl. cache) | Tok Cov | Cache Hit | Output | Reasoning Tok (cov) | Known Est. Upper USD | Med Setup (s) | Med Exec (s) |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `cogent` | `68b99a300ccb-pi1.5.2` | **1/1 (100.0%)** | 1/1 (100.0%) | 4/4 | 0 / 0 / 0 / 0 | 4,281,190 | 1/1 | 98.7% | 104,443 | 74,758 (1/1) | $0.7048 | 5.7 | 778.6 |
| `deepseek-harness` | `0.3.0-rc.4` | **1/1 (100.0%)** | 1/1 (100.0%) | 4/4 | 0 / 0 / 0 / 0 | 3,443,856 | 1/1 | 98.3% | 99,582 | unknown (0/1) | $0.5763 | 9.2 | 666.1 |
| `pi` | `1.5.2` | **1/1 (100.0%)** | 1/1 (100.0%) | 4/4 | 0 / 0 / 0 / 0 | 4,446,617 | 1/1 | 97.5% | 142,325 | 94,592 (1/1) | $0.7524 | 4.7 | 903.5 |

## Per-Task Matrix

| Task | `cogent` | `deepseek-harness` | `pi` |
| --- | --- | --- | --- |
| `mp-checkpoint-consolidation` | **1** (OK 4/4, 779s, $0.705) | **1** (OK 4/4, 666s, $0.576) | **1** (OK 4/4, 904s, $0.752) |
