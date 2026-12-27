# Benchmark Archive: `2026-12-27_m1-low-12x3x3_batched-eval-parity-r1`

- **Grader**: `harbor-native-v2` · **Runtime SHA**: `68b99a300ccb` · **Archiver SHA**: `6a8d595228b1`
- **Dataset**: `terminal-bench/terminal-bench-cpu-only` · **Timeout**: `1800s` · **Reasoning**: `low`
- **Models**: `workbuddy/deepseek-v4.1-flash` · **Trials**: **3** (deduped 0) · **Known Est. Upper**: **`$1.3489`** (missing cost: 0)
- **Pricing**: Magpie 2026-12-25 prompt=$0.15/1M output=$0.60/1M (no cache discount; upper bound)
- **Budget note**: m1-low-12x3x3 detached concurrent(c=3) run (batched-eval-parity-r1, n_concurrent_trials=3, max_retries=0); uniform 1800s agent execution cap; NOT comparable to TB 4.1 official 28800s leaderboard. Magpie pricing 2026-12-26: prompt=USD 0.15/1M, input_cache_read=USD 0.003/1M, completion=USD 0.60/1M.
- **Alignment note**: Routed via sanitized metadata-only loopback tee proxy with unique per-trial /tag/<label> and fresh per-job proxy log; reasoning_effort, model, stream integrity, latencies, and per-response usage verified by reconcile-proxy-usage.py.
- **Raw evidence (local)**: `evals/runs/harbor-retest/m1-low-12x3x3/jobs/batched-eval-parity-r1`

## Agent Summary

| Agent | Version | Valid Pass | Full Pass | Sub-Criteria | TO / Setup / RunErr / BadRew | Input (incl. cache) | Tok Cov | Cache Hit | Output | Reasoning Tok (cov) | Known Est. Upper USD | Med Setup (s) | Med Exec (s) |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `cogent` | `68b99a300ccb-pi1.5.2` | **0/1 (0.0%)** | 0/1 (0.0%) | 3/5 | 0 / 0 / 0 / 0 | 2,265,743 | 1/1 | 98.0% | 70,673 | 52,913 (1/1) | $0.3823 | 6.6 | 305.0 |
| `deepseek-harness` | `0.3.0-rc.4` | **1/1 (100.0%)** | 1/1 (100.0%) | 5/5 | 0 / 0 / 0 / 0 | 2,279,837 | 1/1 | 98.1% | 77,107 | unknown (0/1) | $0.3882 | 10.0 | 323.9 |
| `pi` | `1.5.2` | **1/1 (100.0%)** | 1/1 (100.0%) | 5/5 | 0 / 0 / 0 / 0 | 3,440,053 | 1/1 | 98.5% | 103,976 | 82,871 (1/1) | $0.5784 | 5.4 | 695.4 |

## Per-Task Matrix

| Task | `cogent` | `deepseek-harness` | `pi` |
| --- | --- | --- | --- |
| `batched-eval-parity` | **0** (OK 3/5, 305s, $0.382) | **1** (OK 5/5, 324s, $0.388) | **1** (OK 5/5, 695s, $0.578) |
