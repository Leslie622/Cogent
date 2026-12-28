# Benchmark Archive: `2026-12-28_m1-low-12x3x3_react-lead-form-r2`

- **Grader**: `harbor-native-v2` · **Runtime SHA**: `68b99a300ccb` · **Archiver SHA**: `84af7c136406`
- **Dataset**: `terminal-bench/terminal-bench-cpu-only` · **Timeout**: `1800s` · **Reasoning**: `low`
- **Models**: `workbuddy/deepseek-v4.1-flash` · **Trials**: **3** (deduped 0) · **Known Est. Upper**: **`$0.8350`** (missing cost: 0)
- **Pricing**: Magpie 2026-12-25 prompt=$0.15/1M output=$0.60/1M (no cache discount; upper bound)
- **Budget note**: m1-low-12x3x3 detached concurrent(c=3) run (react-lead-form-r2, n_concurrent_trials=3, max_retries=0); uniform 1800s agent execution cap; NOT comparable to TB 4.1 official 28800s leaderboard. Magpie pricing 2026-12-26: prompt=USD 0.15/1M, input_cache_read=USD 0.003/1M, completion=USD 0.60/1M.
- **Alignment note**: Routed via sanitized metadata-only loopback tee proxy with unique per-trial /tag/<label> and fresh per-job proxy log; reasoning_effort, model, stream integrity, latencies, and per-response usage verified by reconcile-proxy-usage.py.
- **Raw evidence (local)**: `evals/runs/harbor-retest/m1-low-12x3x3/jobs/react-lead-form-r2`

## Agent Summary

| Agent | Version | Valid Pass | Full Pass | Sub-Criteria | TO / Setup / RunErr / BadRew | Input (incl. cache) | Tok Cov | Cache Hit | Output | Reasoning Tok (cov) | Known Est. Upper USD | Med Setup (s) | Med Exec (s) |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `cogent` | `68b99a300ccb-pi1.5.2` | **1/1 (100.0%)** | 1/1 (100.0%) | 167/167 | 0 / 0 / 0 / 0 | 2,157,288 | 1/1 | 98.1% | 74,693 | 54,728 (1/1) | $0.3684 | 6.7 | 456.7 |
| `deepseek-harness` | `0.3.0-rc.4` | **0/1 (0.0%)** | 0/1 (0.0%) | 165/167 | 0 / 0 / 0 / 0 | 1,689,838 | 1/1 | 99.1% | 93,761 | unknown (0/1) | $0.3097 | 11.1 | 552.6 |
| `pi` | `1.5.2` | **1/1 (100.0%)** | 1/1 (100.0%) | 167/167 | 0 / 0 / 0 / 0 | 796,221 | 1/1 | 96.6% | 62,456 | 47,604 (1/1) | $0.1569 | 5.2 | 372.1 |

## Per-Task Matrix

| Task | `cogent` | `deepseek-harness` | `pi` |
| --- | --- | --- | --- |
| `react-lead-form` | **1** (OK 167/167, 457s, $0.368) | **0** (OK 165/167, 553s, $0.310) | **1** (OK 167/167, 372s, $0.157) |
