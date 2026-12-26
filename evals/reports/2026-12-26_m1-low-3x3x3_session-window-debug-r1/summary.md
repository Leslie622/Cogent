# Benchmark Archive: `2026-12-26_m1-low-3x3x3_session-window-debug-r1`

- **Grader**: `harbor-native-v2` · **Runtime SHA**: `68b99a300ccb` · **Archiver SHA**: `1b38425d03f7`
- **Dataset**: `terminal-bench/terminal-bench-cpu-only` · **Timeout**: `1800s` · **Reasoning**: `low`
- **Models**: `workbuddy/deepseek-v4.1-flash` · **Trials**: **3** (deduped 0) · **Known Est. Upper**: **`$0.3349`** (missing cost: 0)
- **Pricing**: Magpie 2026-12-25 prompt=$0.15/1M output=$0.60/1M (no cache discount; upper bound)
- **Budget note**: m1-low-3x3x3 serial retest (session-window-debug-r1, n_concurrent_trials=1, max_retries=0); uniform 1800s agent execution cap; NOT comparable to TB 4.1 official 28800s leaderboard. Magpie pricing 2026-12-26: prompt=USD 0.15/1M, input_cache_read=USD 0.003/1M, completion=USD 0.60/1M.
- **Alignment note**: Routed via sanitized metadata-only loopback tee proxy (127.0.0.1:3426 -> 127.0.0.1:3425) with unique per-trial /tag/<label> and fresh per-job proxy log; reasoning_effort, model, stream integrity, latencies, and per-response usage verified by reconcile-proxy-usage.py.
- **Raw evidence (local)**: `evals/runs/harbor-retest/m1-low-3x3x3/jobs/session-window-debug-r1`

## Agent Summary

| Agent | Version | Valid Pass | Full Pass | Sub-Criteria | TO / Setup / RunErr / BadRew | Input (incl. cache) | Tok Cov | Cache Hit | Output | Reasoning Tok (cov) | Known Est. Upper USD | Med Setup (s) | Med Exec (s) |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `cogent` | `68b99a300ccb-pi1.5.2` | **0/1 (0.0%)** | 0/1 (0.0%) | 6/9 | 0 / 0 / 0 / 0 | 320,925 | 1/1 | 82.9% | 55,134 | 51,197 (1/1) | $0.0812 | 23.9 | 376.2 |
| `deepseek-harness` | `0.3.0-rc.4` | **0/1 (0.0%)** | 0/1 (0.0%) | 6/9 | 0 / 0 / 0 / 0 | 736,091 | 1/1 | 88.8% | 78,601 | unknown (0/1) | $0.1576 | 263.8 | 481.7 |
| `pi` | `1.5.2` | **1/1 (100.0%)** | 1/1 (100.0%) | 9/9 | 0 / 0 / 0 / 0 | 423,822 | 1/1 | 81.8% | 54,204 | 48,788 (1/1) | $0.0961 | 3.2 | 203.3 |

## Per-Task Matrix

| Task | `cogent` | `deepseek-harness` | `pi` |
| --- | --- | --- | --- |
| `session-window-debug` | **0** (OK 6/9, 376s, $0.081) | **0** (OK 6/9, 482s, $0.158) | **1** (OK 9/9, 203s, $0.096) |
