# Benchmark Archive: `2026-12-26_m1-low-3x3x3_production-planning-r1-pi-retry1`

- **Grader**: `harbor-native-v2` · **Runtime SHA**: `unknown` · **Archiver SHA**: `1b38425d03f7`
- **Dataset**: `terminal-bench/terminal-bench-cpu-only` · **Timeout**: `1800s` · **Reasoning**: `low`
- **Models**: `workbuddy/deepseek-v4.1-flash` · **Trials**: **1** (deduped 0) · **Known Est. Upper**: **`$0.2152`** (missing cost: 0)
- **Pricing**: Magpie 2026-12-25 prompt=$0.15/1M output=$0.60/1M (no cache discount; upper bound)
- **Budget note**: m1-low-3x3x3 serial retest (production-planning-r1-pi-retry1, n_concurrent_trials=1, max_retries=0); uniform 1800s agent execution cap; NOT comparable to TB 4.1 official 28800s leaderboard. Magpie pricing 2026-12-26: prompt=USD 0.15/1M, input_cache_read=USD 0.003/1M, completion=USD 0.60/1M.
- **Alignment note**: Routed via sanitized metadata-only loopback tee proxy (127.0.0.1:3426 -> 127.0.0.1:3425) with unique per-trial /tag/<label> and fresh per-job proxy log; reasoning_effort, model, stream integrity, latencies, and per-response usage verified by reconcile-proxy-usage.py.
- **Raw evidence (local)**: `evals/runs/harbor-retest/m1-low-3x3x3/jobs/production-planning-r1-pi-retry1`

## Agent Summary

| Agent | Version | Valid Pass | Full Pass | Sub-Criteria | TO / Setup / RunErr / BadRew | Input (incl. cache) | Tok Cov | Cache Hit | Output | Reasoning Tok (cov) | Known Est. Upper USD | Med Setup (s) | Med Exec (s) |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `pi` | `1.5.2` | **1/1 (100.0%)** | 1/1 (100.0%) | 20/20 | 0 / 0 / 0 / 0 | 1,081,192 | 1/1 | 72.6% | 88,312 | 78,416 (1/1) | $0.2152 | 3.3 | 1187.9 |

## Per-Task Matrix

| Task | `pi` |
| --- | --- |
| `production-planning` | **1** (OK 20/20, 1188s, $0.215) |
