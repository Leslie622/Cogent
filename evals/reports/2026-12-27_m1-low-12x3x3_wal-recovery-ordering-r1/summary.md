# Benchmark Archive: `2026-12-27_m1-low-12x3x3_wal-recovery-ordering-r1`

- **Grader**: `harbor-native-v2` · **Runtime SHA**: `68b99a300ccb` · **Archiver SHA**: `6a8d595228b1`
- **Dataset**: `terminal-bench/terminal-bench-cpu-only` · **Timeout**: `1800s` · **Reasoning**: `low`
- **Models**: `workbuddy/deepseek-v4.1-flash` · **Trials**: **3** (deduped 0) · **Known Est. Upper**: **`$0.3902`** (missing cost: 0)
- **Pricing**: Magpie 2026-12-25 prompt=$0.15/1M output=$0.60/1M (no cache discount; upper bound)
- **Budget note**: m1-low-12x3x3 detached concurrent(c=3) run (wal-recovery-ordering-r1, n_concurrent_trials=3, max_retries=0); uniform 1800s agent execution cap; NOT comparable to TB 4.1 official 28800s leaderboard. Magpie pricing 2026-12-26: prompt=USD 0.15/1M, input_cache_read=USD 0.003/1M, completion=USD 0.60/1M.
- **Alignment note**: Routed via sanitized metadata-only loopback tee proxy with unique per-trial /tag/<label> and fresh per-job proxy log; reasoning_effort, model, stream integrity, latencies, and per-response usage verified by reconcile-proxy-usage.py.
- **Raw evidence (local)**: `evals/runs/harbor-retest/m1-low-12x3x3/jobs/wal-recovery-ordering-r1`

## Agent Summary

| Agent | Version | Valid Pass | Full Pass | Sub-Criteria | TO / Setup / RunErr / BadRew | Input (incl. cache) | Tok Cov | Cache Hit | Output | Reasoning Tok (cov) | Known Est. Upper USD | Med Setup (s) | Med Exec (s) |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `cogent` | `68b99a300ccb-pi1.5.2` | **1/1 (100.0%)** | 1/1 (100.0%) | 97/97 | 0 / 0 / 0 / 0 | 686,093 | 1/1 | 98.2% | 38,841 | 24,274 (1/1) | $0.1262 | 6.0 | 156.3 |
| `deepseek-harness` | `0.3.0-rc.4` | **1/1 (100.0%)** | 1/1 (100.0%) | 97/97 | 0 / 0 / 0 / 0 | 566,590 | 1/1 | 97.7% | 30,443 | unknown (0/1) | $0.1033 | 9.8 | 138.2 |
| `pi` | `1.5.2` | **0/1 (0.0%)** | 0/1 (0.0%) | 96/97 | 0 / 0 / 0 / 0 | 884,022 | 1/1 | 88.0% | 46,887 | 33,426 (1/1) | $0.1607 | 5.2 | 735.5 |

## Per-Task Matrix

| Task | `cogent` | `deepseek-harness` | `pi` |
| --- | --- | --- | --- |
| `wal-recovery-ordering` | **1** (OK 97/97, 156s, $0.126) | **1** (OK 97/97, 138s, $0.103) | **0** (OK 96/97, 736s, $0.161) |
