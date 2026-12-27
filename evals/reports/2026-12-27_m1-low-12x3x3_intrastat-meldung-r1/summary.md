# Benchmark Archive: `2026-12-27_m1-low-12x3x3_intrastat-meldung-r1`

- **Grader**: `harbor-native-v2` · **Runtime SHA**: `68b99a300ccb` · **Archiver SHA**: `6a8d595228b1`
- **Dataset**: `terminal-bench/terminal-bench-cpu-only` · **Timeout**: `1800s` · **Reasoning**: `low`
- **Models**: `workbuddy/deepseek-v4.1-flash` · **Trials**: **3** (deduped 0) · **Known Est. Upper**: **`$1.5507`** (missing cost: 0)
- **Pricing**: Magpie 2026-12-25 prompt=$0.15/1M output=$0.60/1M (no cache discount; upper bound)
- **Budget note**: m1-low-12x3x3 detached concurrent(c=2) run (intrastat-meldung-r1, n_concurrent_trials=2, max_retries=0); uniform 1800s agent execution cap; NOT comparable to TB 4.1 official 28800s leaderboard. Magpie pricing 2026-12-26: prompt=USD 0.15/1M, input_cache_read=USD 0.003/1M, completion=USD 0.60/1M.
- **Alignment note**: Routed via sanitized metadata-only loopback tee proxy with unique per-trial /tag/<label> and fresh per-job proxy log; reasoning_effort, model, stream integrity, latencies, and per-response usage verified by reconcile-proxy-usage.py.
- **Raw evidence (local)**: `evals/runs/harbor-retest/m1-low-12x3x3/jobs/intrastat-meldung-r1`

## Agent Summary

| Agent | Version | Valid Pass | Full Pass | Sub-Criteria | TO / Setup / RunErr / BadRew | Input (incl. cache) | Tok Cov | Cache Hit | Output | Reasoning Tok (cov) | Known Est. Upper USD | Med Setup (s) | Med Exec (s) |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `cogent` | `68b99a300ccb-pi1.5.2` | **0/1 (0.0%)** | 0/1 (0.0%) | 45/47 | 0 / 0 / 0 / 0 | 3,375,572 | 1/1 | 96.2% | 31,782 | 21,072 (1/1) | $0.5254 | 4.7 | 171.3 |
| `deepseek-harness` | `0.3.0-rc.4` | **0/1 (0.0%)** | 0/1 (0.0%) | 46/47 | 0 / 0 / 0 / 0 | 3,082,176 | 1/1 | 96.9% | 34,623 | unknown (0/1) | $0.4831 | 7.9 | 188.9 |
| `pi` | `1.5.2` | **1/1 (100.0%)** | 1/1 (100.0%) | 47/47 | 0 / 0 / 0 / 0 | 3,424,184 | 1/1 | 96.7% | 47,670 | 34,890 (1/1) | $0.5422 | 3.7 | 310.1 |

## Per-Task Matrix

| Task | `cogent` | `deepseek-harness` | `pi` |
| --- | --- | --- | --- |
| `intrastat-meldung` | **0** (OK 45/47, 171s, $0.525) | **0** (OK 46/47, 189s, $0.483) | **1** (OK 47/47, 310s, $0.542) |
