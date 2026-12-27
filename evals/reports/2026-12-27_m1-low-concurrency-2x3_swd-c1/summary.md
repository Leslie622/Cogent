# Benchmark Archive: `2026-12-27_m1-low-concurrency-2x3_swd-c1`

- **Grader**: `harbor-native-v2` · **Runtime SHA**: `68b99a300ccb` · **Archiver SHA**: `9dabae66cc9e`
- **Dataset**: `terminal-bench/terminal-bench-cpu-only` · **Timeout**: `1800s` · **Reasoning**: `low`
- **Models**: `workbuddy/deepseek-v4.1-flash` · **Trials**: **3** (deduped 0) · **Known Est. Upper**: **`$0.3418`** (missing cost: 0)
- **Pricing**: Magpie 2026-12-25 prompt=$0.15/1M output=$0.60/1M (no cache discount; upper bound)
- **Budget note**: m1-low-concurrency-2x3 detached serial run (swd-c1, n_concurrent_trials=1, max_retries=0); uniform 1800s agent execution cap; NOT comparable to TB 4.1 official 28800s leaderboard. Magpie pricing 2026-12-26: prompt=USD 0.15/1M, input_cache_read=USD 0.003/1M, completion=USD 0.60/1M.
- **Alignment note**: Routed via sanitized metadata-only loopback tee proxy with unique per-trial /tag/<label> and fresh per-job proxy log; reasoning_effort, model, stream integrity, latencies, and per-response usage verified by reconcile-proxy-usage.py.
- **Raw evidence (local)**: `evals/runs/harbor-retest/m1-low-concurrency-2x3/jobs/swd-c1`

## Agent Summary

| Agent | Version | Valid Pass | Full Pass | Sub-Criteria | TO / Setup / RunErr / BadRew | Input (incl. cache) | Tok Cov | Cache Hit | Output | Reasoning Tok (cov) | Known Est. Upper USD | Med Setup (s) | Med Exec (s) |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `cogent` | `68b99a300ccb-pi1.5.2` | **0/1 (0.0%)** | 0/1 (0.0%) | 7/9 | 0 / 0 / 0 / 0 | 369,588 | 1/1 | 94.9% | 53,857 | 48,367 (1/1) | $0.0878 | 4.0 | 365.3 |
| `deepseek-harness` | `0.3.0-rc.4` | **0/1 (0.0%)** | 0/1 (0.0%) | 7/9 | 0 / 0 / 0 / 0 | 676,563 | 1/1 | 96.3% | 67,563 | unknown (0/1) | $0.1420 | 8.0 | 469.6 |
| `pi` | `1.5.2` | **0/1 (0.0%)** | 0/1 (0.0%) | 7/9 | 0 / 0 / 0 / 0 | 506,850 | 1/1 | 97.4% | 59,926 | 54,025 (1/1) | $0.1120 | 3.2 | 388.3 |

## Per-Task Matrix

| Task | `cogent` | `deepseek-harness` | `pi` |
| --- | --- | --- | --- |
| `session-window-debug` | **0** (OK 7/9, 365s, $0.088) | **0** (OK 7/9, 470s, $0.142) | **0** (OK 7/9, 388s, $0.112) |
