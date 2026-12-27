# Benchmark Archive: `2026-12-27_m1-low-12x3x3_nextjs-performance-r1`

- **Grader**: `harbor-native-v2` · **Runtime SHA**: `68b99a300ccb` · **Archiver SHA**: `6a8d595228b1`
- **Dataset**: `terminal-bench/terminal-bench-cpu-only` · **Timeout**: `1800s` · **Reasoning**: `low`
- **Models**: `workbuddy/deepseek-v4.1-flash` · **Trials**: **3** (deduped 0) · **Known Est. Upper**: **`$1.5665`** (missing cost: 0)
- **Pricing**: Magpie 2026-12-25 prompt=$0.15/1M output=$0.60/1M (no cache discount; upper bound)
- **Budget note**: m1-low-12x3x3 detached serial run (nextjs-performance-r1, n_concurrent_trials=1, max_retries=0); uniform 1800s agent execution cap; NOT comparable to TB 4.1 official 28800s leaderboard. Magpie pricing 2026-12-26: prompt=USD 0.15/1M, input_cache_read=USD 0.003/1M, completion=USD 0.60/1M.
- **Alignment note**: Routed via sanitized metadata-only loopback tee proxy with unique per-trial /tag/<label> and fresh per-job proxy log; reasoning_effort, model, stream integrity, latencies, and per-response usage verified by reconcile-proxy-usage.py.
- **Raw evidence (local)**: `evals/runs/harbor-retest/m1-low-12x3x3/jobs/nextjs-performance-r1`

## Agent Summary

| Agent | Version | Valid Pass | Full Pass | Sub-Criteria | TO / Setup / RunErr / BadRew | Input (incl. cache) | Tok Cov | Cache Hit | Output | Reasoning Tok (cov) | Known Est. Upper USD | Med Setup (s) | Med Exec (s) |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `cogent` | `68b99a300ccb-pi1.5.2` | **0/1 (0.0%)** | 0/1 (0.0%) | 6/7 | 0 / 0 / 0 / 0 | 6,054,402 | 1/1 | 98.8% | 101,530 | 72,572 (1/1) | $0.9691 | 4.2 | 859.4 |
| `deepseek-harness` | `0.3.0-rc.4` | **0/1 (0.0%)** | 0/1 (0.0%) | 6/7 | 0 / 0 / 0 / 0 | 1,740,907 | 1/1 | 95.2% | 54,209 | unknown (0/1) | $0.2937 | 9.8 | 456.5 |
| `pi` | `1.5.2` | **0/1 (0.0%)** | 0/1 (0.0%) | 3/7 | 0 / 0 / 0 / 0 | 1,836,356 | 1/1 | 93.9% | 47,203 | 32,289 (1/1) | $0.3038 | 3.2 | 837.4 |

## Per-Task Matrix

| Task | `cogent` | `deepseek-harness` | `pi` |
| --- | --- | --- | --- |
| `nextjs-performance` | **0** (OK 6/7, 859s, $0.969) | **0** (OK 6/7, 456s, $0.294) | **0** (OK 3/7, 837s, $0.304) |
