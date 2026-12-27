# Benchmark Archive: `2026-12-27_m1-low-12x3x3_react-lead-form-r1`

- **Grader**: `harbor-native-v2` · **Runtime SHA**: `68b99a300ccb` · **Archiver SHA**: `6a8d595228b1`
- **Dataset**: `terminal-bench/terminal-bench-cpu-only` · **Timeout**: `1800s` · **Reasoning**: `low`
- **Models**: `workbuddy/deepseek-v4.1-flash` · **Trials**: **3** (deduped 0) · **Known Est. Upper**: **`$0.8906`** (missing cost: 0)
- **Pricing**: Magpie 2026-12-25 prompt=$0.15/1M output=$0.60/1M (no cache discount; upper bound)
- **Budget note**: m1-low-12x3x3 detached concurrent(c=3) run (react-lead-form-r1, n_concurrent_trials=3, max_retries=0); uniform 1800s agent execution cap; NOT comparable to TB 4.1 official 28800s leaderboard. Magpie pricing 2026-12-26: prompt=USD 0.15/1M, input_cache_read=USD 0.003/1M, completion=USD 0.60/1M.
- **Alignment note**: Routed via sanitized metadata-only loopback tee proxy with unique per-trial /tag/<label> and fresh per-job proxy log; reasoning_effort, model, stream integrity, latencies, and per-response usage verified by reconcile-proxy-usage.py.
- **Raw evidence (local)**: `evals/runs/harbor-retest/m1-low-12x3x3/jobs/react-lead-form-r1`

## Agent Summary

| Agent | Version | Valid Pass | Full Pass | Sub-Criteria | TO / Setup / RunErr / BadRew | Input (incl. cache) | Tok Cov | Cache Hit | Output | Reasoning Tok (cov) | Known Est. Upper USD | Med Setup (s) | Med Exec (s) |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `cogent` | `68b99a300ccb-pi1.5.2` | **1/1 (100.0%)** | 1/1 (100.0%) | 167/167 | 0 / 0 / 0 / 0 | 2,463,905 | 1/1 | 97.9% | 91,766 | 61,429 (1/1) | $0.4246 | 5.5 | 536.2 |
| `deepseek-harness` | `0.3.0-rc.4` | **1/1 (100.0%)** | 1/1 (100.0%) | 167/167 | 0 / 0 / 0 / 0 | 1,363,207 | 1/1 | 97.9% | 78,672 | unknown (0/1) | $0.2517 | 9.6 | 465.2 |
| `pi` | `1.5.2` | **1/1 (100.0%)** | 1/1 (100.0%) | 167/167 | 0 / 0 / 0 / 0 | 1,162,798 | 1/1 | 96.6% | 66,482 | 49,952 (1/1) | $0.2143 | 4.6 | 400.5 |

## Per-Task Matrix

| Task | `cogent` | `deepseek-harness` | `pi` |
| --- | --- | --- | --- |
| `react-lead-form` | **1** (OK 167/167, 536s, $0.425) | **1** (OK 167/167, 465s, $0.252) | **1** (OK 167/167, 401s, $0.214) |
