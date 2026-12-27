# Benchmark Archive: `2026-12-27_m1-low-12x3x3_bun-sourcemap-leak-r1`

- **Grader**: `harbor-native-v2` · **Runtime SHA**: `68b99a300ccb` · **Archiver SHA**: `6a8d595228b1`
- **Dataset**: `terminal-bench/terminal-bench-cpu-only` · **Timeout**: `1800s` · **Reasoning**: `low`
- **Models**: `workbuddy/deepseek-v4.1-flash` · **Trials**: **3** (deduped 0) · **Known Est. Upper**: **`$0.2571`** (missing cost: 0)
- **Pricing**: Magpie 2026-12-25 prompt=$0.15/1M output=$0.60/1M (no cache discount; upper bound)
- **Budget note**: m1-low-12x3x3 detached concurrent(c=3) run (bun-sourcemap-leak-r1, n_concurrent_trials=3, max_retries=0); uniform 1800s agent execution cap; NOT comparable to TB 4.1 official 28800s leaderboard. Magpie pricing 2026-12-26: prompt=USD 0.15/1M, input_cache_read=USD 0.003/1M, completion=USD 0.60/1M.
- **Alignment note**: Routed via sanitized metadata-only loopback tee proxy with unique per-trial /tag/<label> and fresh per-job proxy log; reasoning_effort, model, stream integrity, latencies, and per-response usage verified by reconcile-proxy-usage.py.
- **Raw evidence (local)**: `evals/runs/harbor-retest/m1-low-12x3x3/jobs/bun-sourcemap-leak-r1`

## Agent Summary

| Agent | Version | Valid Pass | Full Pass | Sub-Criteria | TO / Setup / RunErr / BadRew | Input (incl. cache) | Tok Cov | Cache Hit | Output | Reasoning Tok (cov) | Known Est. Upper USD | Med Setup (s) | Med Exec (s) |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `cogent` | `68b99a300ccb-pi1.5.2` | **0/1 (0.0%)** | 0/1 (0.0%) | 28/37 | 0 / 0 / 0 / 0 | 407,908 | 1/1 | 88.9% | 27,793 | 22,458 (1/1) | $0.0779 | 6.7 | 180.6 |
| `deepseek-harness` | `0.3.0-rc.4` | **0/1 (0.0%)** | 0/1 (0.0%) | 35/37 | 0 / 0 / 0 / 0 | 719,563 | 1/1 | 91.4% | 36,016 | unknown (0/1) | $0.1295 | 10.7 | 247.2 |
| `pi` | `1.5.2` | **0/1 (0.0%)** | 0/1 (0.0%) | 28/37 | 0 / 0 / 0 / 0 | 237,651 | 1/1 | 90.4% | 23,467 | 17,721 (1/1) | $0.0497 | 5.4 | 162.3 |

## Per-Task Matrix

| Task | `cogent` | `deepseek-harness` | `pi` |
| --- | --- | --- | --- |
| `bun-sourcemap-leak` | **0** (OK 28/37, 181s, $0.078) | **0** (OK 35/37, 247s, $0.130) | **0** (OK 28/37, 162s, $0.050) |
