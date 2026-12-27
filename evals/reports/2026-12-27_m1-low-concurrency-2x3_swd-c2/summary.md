# Benchmark Archive: `2026-12-27_m1-low-concurrency-2x3_swd-c2`

- **Grader**: `harbor-native-v2` · **Runtime SHA**: `68b99a300ccb` · **Archiver SHA**: `9dabae66cc9e`
- **Dataset**: `terminal-bench/terminal-bench-cpu-only` · **Timeout**: `1800s` · **Reasoning**: `low`
- **Models**: `workbuddy/deepseek-v4.1-flash` · **Trials**: **3** (deduped 0) · **Known Est. Upper**: **`$0.3181`** (missing cost: 0)
- **Pricing**: Magpie 2026-12-25 prompt=$0.15/1M output=$0.60/1M (no cache discount; upper bound)
- **Budget note**: m1-low-concurrency-2x3 detached concurrent(c=2) run (swd-c2, n_concurrent_trials=2, max_retries=0); uniform 1800s agent execution cap; NOT comparable to TB 4.1 official 28800s leaderboard. Magpie pricing 2026-12-26: prompt=USD 0.15/1M, input_cache_read=USD 0.003/1M, completion=USD 0.60/1M.
- **Alignment note**: Routed via sanitized metadata-only loopback tee proxy with unique per-trial /tag/<label> and fresh per-job proxy log; reasoning_effort, model, stream integrity, latencies, and per-response usage verified by reconcile-proxy-usage.py.
- **Raw evidence (local)**: `evals/runs/harbor-retest/m1-low-concurrency-2x3/jobs/swd-c2`

## Agent Summary

| Agent | Version | Valid Pass | Full Pass | Sub-Criteria | TO / Setup / RunErr / BadRew | Input (incl. cache) | Tok Cov | Cache Hit | Output | Reasoning Tok (cov) | Known Est. Upper USD | Med Setup (s) | Med Exec (s) |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `cogent` | `68b99a300ccb-pi1.5.2` | **0/1 (0.0%)** | 0/1 (0.0%) | 8/9 | 0 / 0 / 0 / 0 | 313,062 | 1/1 | 97.4% | 41,369 | 36,669 (1/1) | $0.0718 | 4.1 | 290.3 |
| `deepseek-harness` | `0.3.0-rc.4` | **0/1 (0.0%)** | 0/1 (0.0%) | 6/9 | 0 / 0 / 0 / 0 | 854,041 | 1/1 | 98.4% | 75,137 | unknown (0/1) | $0.1732 | 8.3 | 518.7 |
| `pi` | `1.5.2` | **0/1 (0.0%)** | 0/1 (0.0%) | 6/9 | 0 / 0 / 0 / 0 | 300,864 | 1/1 | 96.7% | 46,589 | 41,715 (1/1) | $0.0731 | 4.3 | 300.8 |

## Per-Task Matrix

| Task | `cogent` | `deepseek-harness` | `pi` |
| --- | --- | --- | --- |
| `session-window-debug` | **0** (OK 8/9, 290s, $0.072) | **0** (OK 6/9, 519s, $0.173) | **0** (OK 6/9, 301s, $0.073) |
