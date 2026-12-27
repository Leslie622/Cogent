# Benchmark Archive: `2026-12-26_m1-low-3x3x3-r2r3_production-planning-r3`

- **Grader**: `harbor-native-v2` · **Runtime SHA**: `68b99a300ccb` · **Archiver SHA**: `be7ae9bf6603`
- **Dataset**: `terminal-bench/terminal-bench-cpu-only` · **Timeout**: `1800s` · **Reasoning**: `low`
- **Models**: `workbuddy/deepseek-v4.1-flash` · **Trials**: **3** (deduped 0) · **Known Est. Upper**: **`$1.2806`** (missing cost: 0)
- **Pricing**: Magpie 2026-12-25 prompt=$0.15/1M output=$0.60/1M (no cache discount; upper bound)
- **Budget note**: m1-low-3x3x3-r2r3 detached serial retest (production-planning-r3, n_concurrent_trials=1, max_retries=0); uniform 1800s agent execution cap; NOT comparable to TB 4.1 official 28800s leaderboard. Magpie pricing 2026-12-26: prompt=USD 0.15/1M, input_cache_read=USD 0.003/1M, completion=USD 0.60/1M.
- **Alignment note**: Routed via sanitized metadata-only loopback tee proxy with unique per-trial /tag/<label> and fresh per-job proxy log; reasoning_effort, model, stream integrity, latencies, and per-response usage verified by reconcile-proxy-usage.py.
- **Raw evidence (local)**: `evals/runs/harbor-retest/m1-low-3x3x3-r2r3/jobs/production-planning-r3`

## Agent Summary

| Agent | Version | Valid Pass | Full Pass | Sub-Criteria | TO / Setup / RunErr / BadRew | Input (incl. cache) | Tok Cov | Cache Hit | Output | Reasoning Tok (cov) | Known Est. Upper USD | Med Setup (s) | Med Exec (s) |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `cogent` | `68b99a300ccb-pi1.5.2` | **0/1 (0.0%)** | 0/1 (0.0%) | 19/20 | 0 / 0 / 0 / 0 | 3,063,356 | 1/1 | 94.5% | 80,291 | 61,735 (1/1) | $0.5077 | 4.1 | 988.9 |
| `deepseek-harness` | `0.3.0-rc.4` | **0/1 (0.0%)** | 0/1 (0.0%) | 16/20 | 0 / 0 / 0 / 0 | 2,874,385 | 1/1 | 92.6% | 142,224 | unknown (0/1) | $0.5165 | 9.7 | 1625.3 |
| `pi` | `1.5.2` | **0/1 (0.0%)** | 0/1 (0.0%) | 19/20 | 0 / 0 / 0 / 0 | 1,401,015 | 1/1 | 83.9% | 77,102 | 63,777 (1/1) | $0.2564 | 3.2 | 699.5 |

## Per-Task Matrix

| Task | `cogent` | `deepseek-harness` | `pi` |
| --- | --- | --- | --- |
| `production-planning` | **0** (OK 19/20, 989s, $0.508) | **0** (OK 16/20, 1625s, $0.516) | **0** (OK 19/20, 699s, $0.256) |
