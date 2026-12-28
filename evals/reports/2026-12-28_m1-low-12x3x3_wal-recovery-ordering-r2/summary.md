# Benchmark Archive: `2026-12-28_m1-low-12x3x3_wal-recovery-ordering-r2`

- **Grader**: `harbor-native-v2` · **Runtime SHA**: `68b99a300ccb` · **Archiver SHA**: `84af7c136406`
- **Dataset**: `terminal-bench/terminal-bench-cpu-only` · **Timeout**: `1800s` · **Reasoning**: `low`
- **Models**: `workbuddy/deepseek-v4.1-flash` · **Trials**: **3** (deduped 0) · **Known Est. Upper**: **`$0.3010`** (missing cost: 0)
- **Pricing**: Magpie 2026-12-25 prompt=$0.15/1M output=$0.60/1M (no cache discount; upper bound)
- **Budget note**: m1-low-12x3x3 detached concurrent(c=3) run (wal-recovery-ordering-r2, n_concurrent_trials=3, max_retries=0); uniform 1800s agent execution cap; NOT comparable to TB 4.1 official 28800s leaderboard. Magpie pricing 2026-12-26: prompt=USD 0.15/1M, input_cache_read=USD 0.003/1M, completion=USD 0.60/1M.
- **Alignment note**: Routed via sanitized metadata-only loopback tee proxy with unique per-trial /tag/<label> and fresh per-job proxy log; reasoning_effort, model, stream integrity, latencies, and per-response usage verified by reconcile-proxy-usage.py.
- **Raw evidence (local)**: `evals/runs/harbor-retest/m1-low-12x3x3/jobs/wal-recovery-ordering-r2`

## Agent Summary

| Agent | Version | Valid Pass | Full Pass | Sub-Criteria | TO / Setup / RunErr / BadRew | Input (incl. cache) | Tok Cov | Cache Hit | Output | Reasoning Tok (cov) | Known Est. Upper USD | Med Setup (s) | Med Exec (s) |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `cogent` | `68b99a300ccb-pi1.5.2` | **1/1 (100.0%)** | 1/1 (100.0%) | 97/97 | 0 / 0 / 0 / 0 | 353,815 | 1/1 | 97.4% | 29,743 | 21,590 (1/1) | $0.0709 | 5.7 | 117.3 |
| `deepseek-harness` | `0.3.0-rc.4` | **1/1 (100.0%)** | 1/1 (100.0%) | 97/97 | 0 / 0 / 0 / 0 | 393,195 | 1/1 | 97.0% | 37,840 | unknown (0/1) | $0.0817 | 9.7 | 156.9 |
| `pi` | `1.5.2` | **1/1 (100.0%)** | 1/1 (100.0%) | 97/97 | 0 / 0 / 0 / 0 | 808,801 | 1/1 | 96.0% | 45,104 | 31,255 (1/1) | $0.1484 | 4.7 | 268.8 |

## Per-Task Matrix

| Task | `cogent` | `deepseek-harness` | `pi` |
| --- | --- | --- | --- |
| `wal-recovery-ordering` | **1** (OK 97/97, 117s, $0.071) | **1** (OK 97/97, 157s, $0.082) | **1** (OK 97/97, 269s, $0.148) |
