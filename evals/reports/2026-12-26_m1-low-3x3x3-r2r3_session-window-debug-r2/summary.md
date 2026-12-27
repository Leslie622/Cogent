# Benchmark Archive: `2026-12-26_m1-low-3x3x3-r2r3_session-window-debug-r2`

- **Grader**: `harbor-native-v2` · **Runtime SHA**: `68b99a300ccb` · **Archiver SHA**: `be7ae9bf6603`
- **Dataset**: `terminal-bench/terminal-bench-cpu-only` · **Timeout**: `1800s` · **Reasoning**: `low`
- **Models**: `workbuddy/deepseek-v4.1-flash` · **Trials**: **3** (deduped 0) · **Known Est. Upper**: **`$0.2130`** (missing cost: 0)
- **Pricing**: Magpie 2026-12-25 prompt=$0.15/1M output=$0.60/1M (no cache discount; upper bound)
- **Budget note**: m1-low-3x3x3-r2r3 detached serial retest (session-window-debug-r2, n_concurrent_trials=1, max_retries=0); uniform 1800s agent execution cap; NOT comparable to TB 4.1 official 28800s leaderboard. Magpie pricing 2026-12-26: prompt=USD 0.15/1M, input_cache_read=USD 0.003/1M, completion=USD 0.60/1M.
- **Alignment note**: Routed via sanitized metadata-only loopback tee proxy with unique per-trial /tag/<label> and fresh per-job proxy log; reasoning_effort, model, stream integrity, latencies, and per-response usage verified by reconcile-proxy-usage.py.
- **Raw evidence (local)**: `evals/runs/harbor-retest/m1-low-3x3x3-r2r3/jobs/session-window-debug-r2`

## Agent Summary

| Agent | Version | Valid Pass | Full Pass | Sub-Criteria | TO / Setup / RunErr / BadRew | Input (incl. cache) | Tok Cov | Cache Hit | Output | Reasoning Tok (cov) | Known Est. Upper USD | Med Setup (s) | Med Exec (s) |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `cogent` | `68b99a300ccb-pi1.5.2` | **1/1 (100.0%)** | 1/1 (100.0%) | 9/9 | 0 / 0 / 0 / 0 | 415,768 | 1/1 | 98.3% | 53,971 | 48,248 (1/1) | $0.0947 | 4.4 | 368.7 |
| `deepseek-harness` | `0.3.0-rc.4` | **0/1 (0.0%)** | 0/1 (0.0%) | 8/9 | 0 / 0 / 0 / 0 | 274,305 | 1/1 | 97.6% | 53,552 | unknown (0/1) | $0.0733 | 7.7 | 371.9 |
| `pi` | `1.5.2` | **1/1 (100.0%)** | 1/1 (100.0%) | 9/9 | 0 / 0 / 0 / 0 | 159,220 | 1/1 | 35.0% | 35,071 | 31,428 (1/1) | $0.0449 | 3.5 | 152.7 |

## Per-Task Matrix

| Task | `cogent` | `deepseek-harness` | `pi` |
| --- | --- | --- | --- |
| `session-window-debug` | **1** (OK 9/9, 369s, $0.095) | **0** (OK 8/9, 372s, $0.073) | **1** (OK 9/9, 153s, $0.045) |
