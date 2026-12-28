# Benchmark Archive: `2026-12-27_m1-low-12x3x3_cargo-flight-dispatch-r2`

- **Grader**: `harbor-native-v2` · **Runtime SHA**: `68b99a300ccb` · **Archiver SHA**: `84af7c136406`
- **Dataset**: `terminal-bench/terminal-bench-cpu-only` · **Timeout**: `1800s` · **Reasoning**: `low`
- **Models**: `workbuddy/deepseek-v4.1-flash` · **Trials**: **3** (deduped 0) · **Known Est. Upper**: **`$0.2436`** (missing cost: 0)
- **Pricing**: Magpie 2026-12-25 prompt=$0.15/1M output=$0.60/1M (no cache discount; upper bound)
- **Budget note**: m1-low-12x3x3 detached concurrent(c=3) run (cargo-flight-dispatch-r2, n_concurrent_trials=3, max_retries=0); uniform 1800s agent execution cap; NOT comparable to TB 4.1 official 28800s leaderboard. Magpie pricing 2026-12-26: prompt=USD 0.15/1M, input_cache_read=USD 0.003/1M, completion=USD 0.60/1M.
- **Alignment note**: Routed via sanitized metadata-only loopback tee proxy with unique per-trial /tag/<label> and fresh per-job proxy log; reasoning_effort, model, stream integrity, latencies, and per-response usage verified by reconcile-proxy-usage.py.
- **Raw evidence (local)**: `evals/runs/harbor-retest/m1-low-12x3x3/jobs/cargo-flight-dispatch-r2`

## Agent Summary

| Agent | Version | Valid Pass | Full Pass | Sub-Criteria | TO / Setup / RunErr / BadRew | Input (incl. cache) | Tok Cov | Cache Hit | Output | Reasoning Tok (cov) | Known Est. Upper USD | Med Setup (s) | Med Exec (s) |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `cogent` | `68b99a300ccb-pi1.5.2` | **0/1 (0.0%)** | 0/1 (0.0%) | 33/42 | 0 / 0 / 0 / 0 | 354,375 | 1/1 | 81.3% | 44,222 | 39,504 (1/1) | $0.0797 | 6.3 | 757.2 |
| `deepseek-harness` | `0.3.0-rc.4` | **0/1 (0.0%)** | 0/1 (0.0%) | 33/42 | 0 / 0 / 0 / 0 | 535,880 | 1/1 | 87.8% | 45,188 | unknown (0/1) | $0.1075 | 9.9 | 817.9 |
| `pi` | `1.5.2` | **0/1 (0.0%)** | 0/1 (0.0%) | 36/42 | 0 / 0 / 0 / 0 | 213,471 | 1/1 | 93.8% | 40,718 | 33,324 (1/1) | $0.0565 | 5.3 | 170.3 |

## Per-Task Matrix

| Task | `cogent` | `deepseek-harness` | `pi` |
| --- | --- | --- | --- |
| `cargo-flight-dispatch` | **0** (OK 33/42, 757s, $0.080) | **0** (OK 33/42, 818s, $0.107) | **0** (OK 36/42, 170s, $0.056) |
