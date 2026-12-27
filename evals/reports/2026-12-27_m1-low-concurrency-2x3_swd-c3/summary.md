# Benchmark Archive: `2026-12-27_m1-low-concurrency-2x3_swd-c3`

- **Grader**: `harbor-native-v2` · **Runtime SHA**: `68b99a300ccb` · **Archiver SHA**: `9dabae66cc9e`
- **Dataset**: `terminal-bench/terminal-bench-cpu-only` · **Timeout**: `1800s` · **Reasoning**: `low`
- **Models**: `workbuddy/deepseek-v4.1-flash` · **Trials**: **3** (deduped 0) · **Known Est. Upper**: **`$0.4057`** (missing cost: 0)
- **Pricing**: Magpie 2026-12-25 prompt=$0.15/1M output=$0.60/1M (no cache discount; upper bound)
- **Budget note**: m1-low-concurrency-2x3 detached concurrent(c=3) run (swd-c3, n_concurrent_trials=3, max_retries=0); uniform 1800s agent execution cap; NOT comparable to TB 4.1 official 28800s leaderboard. Magpie pricing 2026-12-26: prompt=USD 0.15/1M, input_cache_read=USD 0.003/1M, completion=USD 0.60/1M.
- **Alignment note**: Routed via sanitized metadata-only loopback tee proxy with unique per-trial /tag/<label> and fresh per-job proxy log; reasoning_effort, model, stream integrity, latencies, and per-response usage verified by reconcile-proxy-usage.py.
- **Raw evidence (local)**: `evals/runs/harbor-retest/m1-low-concurrency-2x3/jobs/swd-c3`

## Agent Summary

| Agent | Version | Valid Pass | Full Pass | Sub-Criteria | TO / Setup / RunErr / BadRew | Input (incl. cache) | Tok Cov | Cache Hit | Output | Reasoning Tok (cov) | Known Est. Upper USD | Med Setup (s) | Med Exec (s) |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `cogent` | `68b99a300ccb-pi1.5.2` | **0/1 (0.0%)** | 0/1 (0.0%) | 8/9 | 0 / 0 / 0 / 0 | 470,780 | 1/1 | 98.9% | 80,198 | 75,436 (1/1) | $0.1187 | 6.2 | 547.2 |
| `deepseek-harness` | `0.3.0-rc.4` | **0/1 (0.0%)** | 0/1 (0.0%) | 6/9 | 0 / 0 / 0 / 0 | 768,840 | 1/1 | 98.4% | 85,544 | unknown (0/1) | $0.1667 | 9.7 | 605.6 |
| `pi` | `1.5.2` | **1/1 (100.0%)** | 1/1 (100.0%) | 9/9 | 0 / 0 / 0 / 0 | 543,702 | 1/1 | 97.4% | 64,513 | 58,549 (1/1) | $0.1203 | 5.1 | 435.1 |

## Per-Task Matrix

| Task | `cogent` | `deepseek-harness` | `pi` |
| --- | --- | --- | --- |
| `session-window-debug` | **0** (OK 8/9, 547s, $0.119) | **0** (OK 6/9, 606s, $0.167) | **1** (OK 9/9, 435s, $0.120) |
