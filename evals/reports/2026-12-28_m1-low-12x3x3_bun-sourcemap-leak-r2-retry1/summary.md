# Benchmark Archive: `2026-12-28_m1-low-12x3x3_bun-sourcemap-leak-r2-retry1`

- **Grader**: `harbor-native-v2` · **Runtime SHA**: `68b99a300ccb` · **Archiver SHA**: `84af7c136406`
- **Dataset**: `terminal-bench/terminal-bench-cpu-only` · **Timeout**: `1800s` · **Reasoning**: `low`
- **Models**: `workbuddy/deepseek-v4.1-flash` · **Trials**: **3** (deduped 0) · **Known Est. Upper**: **`$0.1651`** (missing cost: 0)
- **Pricing**: Magpie 2026-12-25 prompt=$0.15/1M output=$0.60/1M (no cache discount; upper bound)
- **Budget note**: m1-low-12x3x3 detached concurrent(c=3) run (bun-sourcemap-leak-r2-retry1, n_concurrent_trials=3, max_retries=0); uniform 1800s agent execution cap; NOT comparable to TB 4.1 official 28800s leaderboard. Magpie pricing 2026-12-26: prompt=USD 0.15/1M, input_cache_read=USD 0.003/1M, completion=USD 0.60/1M.
- **Alignment note**: Routed via sanitized metadata-only loopback tee proxy with unique per-trial /tag/<label> and fresh per-job proxy log; reasoning_effort, model, stream integrity, latencies, and per-response usage verified by reconcile-proxy-usage.py.
- **Raw evidence (local)**: `evals/runs/harbor-retest/m1-low-12x3x3/jobs/bun-sourcemap-leak-r2-retry1`

## Agent Summary

| Agent | Version | Valid Pass | Full Pass | Sub-Criteria | TO / Setup / RunErr / BadRew | Input (incl. cache) | Tok Cov | Cache Hit | Output | Reasoning Tok (cov) | Known Est. Upper USD | Med Setup (s) | Med Exec (s) |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `cogent` | `68b99a300ccb-pi1.5.2` | **0/1 (0.0%)** | 0/1 (0.0%) | 28/37 | 0 / 0 / 0 / 0 | 255,973 | 1/1 | 92.4% | 24,447 | 20,307 (1/1) | $0.0531 | 7.0 | 153.0 |
| `deepseek-harness` | `0.3.0-rc.4` | **0/1 (0.0%)** | 0/1 (0.0%) | 28/37 | 0 / 0 / 0 / 0 | 322,896 | 1/1 | 96.2% | 26,670 | unknown (0/1) | $0.0644 | 11.1 | 169.0 |
| `pi` | `1.5.2` | **0/1 (0.0%)** | 0/1 (0.0%) | 28/37 | 0 / 0 / 0 / 0 | 219,826 | 1/1 | 92.9% | 24,352 | 17,692 (1/1) | $0.0476 | 5.9 | 147.3 |

## Per-Task Matrix

| Task | `cogent` | `deepseek-harness` | `pi` |
| --- | --- | --- | --- |
| `bun-sourcemap-leak` | **0** (OK 28/37, 153s, $0.053) | **0** (OK 28/37, 169s, $0.064) | **0** (OK 28/37, 147s, $0.048) |
