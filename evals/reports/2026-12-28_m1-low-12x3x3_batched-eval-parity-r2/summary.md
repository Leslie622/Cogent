# Benchmark Archive: `2026-12-28_m1-low-12x3x3_batched-eval-parity-r2`

- **Grader**: `harbor-native-v2` · **Runtime SHA**: `68b99a300ccb` · **Archiver SHA**: `84af7c136406`
- **Dataset**: `terminal-bench/terminal-bench-cpu-only` · **Timeout**: `1800s` · **Reasoning**: `low`
- **Models**: `workbuddy/deepseek-v4.1-flash` · **Trials**: **3** (deduped 0) · **Known Est. Upper**: **`$2.3140`** (missing cost: 0)
- **Pricing**: Magpie 2026-12-25 prompt=$0.15/1M output=$0.60/1M (no cache discount; upper bound)
- **Budget note**: m1-low-12x3x3 detached concurrent(c=3) run (batched-eval-parity-r2, n_concurrent_trials=3, max_retries=0); uniform 1800s agent execution cap; NOT comparable to TB 4.1 official 28800s leaderboard. Magpie pricing 2026-12-26: prompt=USD 0.15/1M, input_cache_read=USD 0.003/1M, completion=USD 0.60/1M.
- **Alignment note**: Routed via sanitized metadata-only loopback tee proxy with unique per-trial /tag/<label> and fresh per-job proxy log; reasoning_effort, model, stream integrity, latencies, and per-response usage verified by reconcile-proxy-usage.py.
- **Raw evidence (local)**: `evals/runs/harbor-retest/m1-low-12x3x3/jobs/batched-eval-parity-r2`

## Agent Summary

| Agent | Version | Valid Pass | Full Pass | Sub-Criteria | TO / Setup / RunErr / BadRew | Input (incl. cache) | Tok Cov | Cache Hit | Output | Reasoning Tok (cov) | Known Est. Upper USD | Med Setup (s) | Med Exec (s) |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `cogent` | `68b99a300ccb-pi1.5.2` | **1/1 (100.0%)** | 1/1 (100.0%) | 5/5 | 0 / 0 / 0 / 0 | 5,274,628 | 1/1 | 98.8% | 113,015 | 88,242 (1/1) | $0.8590 | 5.9 | 711.1 |
| `deepseek-harness` | `0.3.0-rc.4` | **0/1 (0.0%)** | 0/1 (0.0%) | 3/5 | 0 / 0 / 0 / 0 | 4,824,366 | 1/1 | 98.8% | 135,435 | unknown (0/1) | $0.8049 | 9.6 | 814.1 |
| `pi` | `1.5.2` | **1/1 (100.0%)** | 1/1 (100.0%) | 5/5 | 0 / 0 / 0 / 0 | 3,864,239 | 1/1 | 97.5% | 117,404 | 95,430 (1/1) | $0.6501 | 4.6 | 710.1 |

## Per-Task Matrix

| Task | `cogent` | `deepseek-harness` | `pi` |
| --- | --- | --- | --- |
| `batched-eval-parity` | **1** (OK 5/5, 711s, $0.859) | **0** (OK 3/5, 814s, $0.805) | **1** (OK 5/5, 710s, $0.650) |
