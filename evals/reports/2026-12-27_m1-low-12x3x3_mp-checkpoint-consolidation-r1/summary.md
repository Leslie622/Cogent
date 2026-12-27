# Benchmark Archive: `2026-12-27_m1-low-12x3x3_mp-checkpoint-consolidation-r1`

- **Grader**: `harbor-native-v2` · **Runtime SHA**: `68b99a300ccb` · **Archiver SHA**: `6a8d595228b1`
- **Dataset**: `terminal-bench/terminal-bench-cpu-only` · **Timeout**: `1800s` · **Reasoning**: `low`
- **Models**: `workbuddy/deepseek-v4.1-flash` · **Trials**: **3** (deduped 0) · **Known Est. Upper**: **`$2.0961`** (missing cost: 0)
- **Pricing**: Magpie 2026-12-25 prompt=$0.15/1M output=$0.60/1M (no cache discount; upper bound)
- **Budget note**: m1-low-12x3x3 detached concurrent(c=3) run (mp-checkpoint-consolidation-r1, n_concurrent_trials=3, max_retries=0); uniform 1800s agent execution cap; NOT comparable to TB 4.1 official 28800s leaderboard. Magpie pricing 2026-12-26: prompt=USD 0.15/1M, input_cache_read=USD 0.003/1M, completion=USD 0.60/1M.
- **Alignment note**: Routed via sanitized metadata-only loopback tee proxy with unique per-trial /tag/<label> and fresh per-job proxy log; reasoning_effort, model, stream integrity, latencies, and per-response usage verified by reconcile-proxy-usage.py.
- **Raw evidence (local)**: `evals/runs/harbor-retest/m1-low-12x3x3/jobs/mp-checkpoint-consolidation-r1`

## Agent Summary

| Agent | Version | Valid Pass | Full Pass | Sub-Criteria | TO / Setup / RunErr / BadRew | Input (incl. cache) | Tok Cov | Cache Hit | Output | Reasoning Tok (cov) | Known Est. Upper USD | Med Setup (s) | Med Exec (s) |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `cogent` | `68b99a300ccb-pi1.5.2` | **1/1 (100.0%)** | 1/1 (100.0%) | 4/4 | 0 / 0 / 0 / 0 | 3,579,218 | 1/1 | 96.9% | 125,218 | 84,551 (1/1) | $0.6120 | 6.8 | 749.9 |
| `deepseek-harness` | `0.3.0-rc.4` | **1/1 (100.0%)** | 1/1 (100.0%) | 4/4 | 0 / 0 / 0 / 0 | 6,279,202 | 1/1 | 97.1% | 145,986 | unknown (0/1) | $1.0295 | 10.2 | 1040.5 |
| `pi` | `1.5.2` | **1/1 (100.0%)** | 1/1 (100.0%) | 4/4 | 0 / 0 / 0 / 0 | 2,640,785 | 1/1 | 96.9% | 97,510 | 71,965 (1/1) | $0.4546 | 5.8 | 671.0 |

## Per-Task Matrix

| Task | `cogent` | `deepseek-harness` | `pi` |
| --- | --- | --- | --- |
| `mp-checkpoint-consolidation` | **1** (OK 4/4, 750s, $0.612) | **1** (OK 4/4, 1040s, $1.029) | **1** (OK 4/4, 671s, $0.455) |
