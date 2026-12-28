# Benchmark Archive: `2026-12-28_m1-low-12x3x3_mvcc-lsm-compaction-r2`

- **Grader**: `harbor-native-v2` · **Runtime SHA**: `68b99a300ccb` · **Archiver SHA**: `84af7c136406`
- **Dataset**: `terminal-bench/terminal-bench-cpu-only` · **Timeout**: `1800s` · **Reasoning**: `low`
- **Models**: `workbuddy/deepseek-v4.1-flash` · **Trials**: **3** (deduped 0) · **Known Est. Upper**: **`$0.0774`** (missing cost: 0)
- **Pricing**: Magpie 2026-12-25 prompt=$0.15/1M output=$0.60/1M (no cache discount; upper bound)
- **Budget note**: m1-low-12x3x3 detached concurrent(c=3) run (mvcc-lsm-compaction-r2, n_concurrent_trials=3, max_retries=0); uniform 1800s agent execution cap; NOT comparable to TB 4.1 official 28800s leaderboard. Magpie pricing 2026-12-26: prompt=USD 0.15/1M, input_cache_read=USD 0.003/1M, completion=USD 0.60/1M.
- **Alignment note**: Routed via sanitized metadata-only loopback tee proxy with unique per-trial /tag/<label> and fresh per-job proxy log; reasoning_effort, model, stream integrity, latencies, and per-response usage verified by reconcile-proxy-usage.py.
- **Raw evidence (local)**: `evals/runs/harbor-retest/m1-low-12x3x3/jobs/mvcc-lsm-compaction-r2`

## Agent Summary

| Agent | Version | Valid Pass | Full Pass | Sub-Criteria | TO / Setup / RunErr / BadRew | Input (incl. cache) | Tok Cov | Cache Hit | Output | Reasoning Tok (cov) | Known Est. Upper USD | Med Setup (s) | Med Exec (s) |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `cogent` | `68b99a300ccb-pi1.5.2` | **1/1 (100.0%)** | 1/1 (100.0%) | 15/15 | 0 / 0 / 0 / 0 | 156,141 | 1/1 | 82.0% | 19,542 | 17,202 (1/1) | $0.0351 | 6.1 | 152.6 |
| `deepseek-harness` | `0.3.0-rc.4` | **0/1 (0.0%)** | 0/1 (0.0%) | 11/15 | 0 / 0 / 0 / 0 | 103,085 | 1/1 | 83.4% | 15,421 | unknown (0/1) | $0.0247 | 9.8 | 109.5 |
| `pi` | `1.5.2` | **1/1 (100.0%)** | 1/1 (100.0%) | 15/15 | 0 / 0 / 0 / 0 | 50,012 | 1/1 | 82.9% | 16,686 | 13,937 (1/1) | $0.0175 | 4.9 | 117.9 |

## Per-Task Matrix

| Task | `cogent` | `deepseek-harness` | `pi` |
| --- | --- | --- | --- |
| `mvcc-lsm-compaction` | **1** (OK 15/15, 153s, $0.035) | **0** (OK 11/15, 109s, $0.025) | **1** (OK 15/15, 118s, $0.018) |
