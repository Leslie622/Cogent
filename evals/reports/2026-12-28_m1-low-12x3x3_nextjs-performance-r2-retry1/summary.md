# Benchmark Archive: `2026-12-28_m1-low-12x3x3_nextjs-performance-r2-retry1`

- **Grader**: `harbor-native-v2` · **Runtime SHA**: `68b99a300ccb` · **Archiver SHA**: `84af7c136406`
- **Dataset**: `terminal-bench/terminal-bench-cpu-only` · **Timeout**: `1800s` · **Reasoning**: `low`
- **Models**: `workbuddy/deepseek-v4.1-flash` · **Trials**: **2** (deduped 0) · **Known Est. Upper**: **`$2.2925`** (missing cost: 0)
- **Pricing**: Magpie 2026-12-25 prompt=$0.15/1M output=$0.60/1M (no cache discount; upper bound)
- **Budget note**: m1-low-12x3x3 detached serial run (nextjs-performance-r2-retry1, n_concurrent_trials=1, max_retries=0); uniform 1800s agent execution cap; NOT comparable to TB 4.1 official 28800s leaderboard. Magpie pricing 2026-12-26: prompt=USD 0.15/1M, input_cache_read=USD 0.003/1M, completion=USD 0.60/1M.
- **Alignment note**: Routed via sanitized metadata-only loopback tee proxy with unique per-trial /tag/<label> and fresh per-job proxy log; reasoning_effort, model, stream integrity, latencies, and per-response usage verified by reconcile-proxy-usage.py.
- **Raw evidence (local)**: `evals/runs/harbor-retest/m1-low-12x3x3/jobs/nextjs-performance-r2-retry1`

## Agent Summary

| Agent | Version | Valid Pass | Full Pass | Sub-Criteria | TO / Setup / RunErr / BadRew | Input (incl. cache) | Tok Cov | Cache Hit | Output | Reasoning Tok (cov) | Known Est. Upper USD | Med Setup (s) | Med Exec (s) |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `cogent` | `68b99a300ccb-pi1.5.2` | **0/1 (0.0%)** | 0/1 (0.0%) | 4/7 | 0 / 0 / 0 / 0 | 5,491,883 | 1/1 | 98.3% | 97,240 | 71,226 (1/1) | $0.8821 | 4.9 | 875.0 |
| `deepseek-harness` | `0.3.0-rc.4` | **0/1 (0.0%)** | 0/1 (0.0%) | 2/7 | 0 / 0 / 0 / 0 | 8,925,769 | 1/1 | 98.7% | 119,259 | unknown (0/1) | $1.4104 | 8.4 | 1000.9 |

## Per-Task Matrix

| Task | `cogent` | `deepseek-harness` |
| --- | --- | --- |
| `nextjs-performance` | **0** (OK 4/7, 875s, $0.882) | **0** (OK 2/7, 1001s, $1.410) |
