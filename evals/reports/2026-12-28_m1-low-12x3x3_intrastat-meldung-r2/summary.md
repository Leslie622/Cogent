# Benchmark Archive: `2026-12-28_m1-low-12x3x3_intrastat-meldung-r2`

- **Grader**: `harbor-native-v2` · **Runtime SHA**: `68b99a300ccb` · **Archiver SHA**: `84af7c136406`
- **Dataset**: `terminal-bench/terminal-bench-cpu-only` · **Timeout**: `1800s` · **Reasoning**: `low`
- **Models**: `workbuddy/deepseek-v4.1-flash` · **Trials**: **3** (deduped 0) · **Known Est. Upper**: **`$2.0034`** (missing cost: 0)
- **Pricing**: Magpie 2026-12-25 prompt=$0.15/1M output=$0.60/1M (no cache discount; upper bound)
- **Budget note**: m1-low-12x3x3 detached concurrent(c=2) run (intrastat-meldung-r2, n_concurrent_trials=2, max_retries=0); uniform 1800s agent execution cap; NOT comparable to TB 4.1 official 28800s leaderboard. Magpie pricing 2026-12-26: prompt=USD 0.15/1M, input_cache_read=USD 0.003/1M, completion=USD 0.60/1M.
- **Alignment note**: Routed via sanitized metadata-only loopback tee proxy with unique per-trial /tag/<label> and fresh per-job proxy log; reasoning_effort, model, stream integrity, latencies, and per-response usage verified by reconcile-proxy-usage.py.
- **Raw evidence (local)**: `evals/runs/harbor-retest/m1-low-12x3x3/jobs/intrastat-meldung-r2`

## Agent Summary

| Agent | Version | Valid Pass | Full Pass | Sub-Criteria | TO / Setup / RunErr / BadRew | Input (incl. cache) | Tok Cov | Cache Hit | Output | Reasoning Tok (cov) | Known Est. Upper USD | Med Setup (s) | Med Exec (s) |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `cogent` | `68b99a300ccb-pi1.5.2` | **1/1 (100.0%)** | 1/1 (100.0%) | 47/47 | 0 / 0 / 0 / 0 | 4,276,677 | 1/1 | 94.7% | 53,678 | 40,097 (1/1) | $0.6737 | 5.3 | 355.6 |
| `deepseek-harness` | `0.3.0-rc.4` | **1/1 (100.0%)** | 1/1 (100.0%) | 47/47 | 0 / 0 / 0 / 0 | 4,962,272 | 1/1 | 96.9% | 52,931 | unknown (0/1) | $0.7761 | 9.2 | 339.7 |
| `pi` | `1.5.2` | **0/1 (0.0%)** | 0/1 (0.0%) | 46/47 | 0 / 0 / 0 / 0 | 3,546,531 | 1/1 | 96.6% | 36,038 | 23,539 (1/1) | $0.5536 | 4.8 | 186.7 |

## Per-Task Matrix

| Task | `cogent` | `deepseek-harness` | `pi` |
| --- | --- | --- | --- |
| `intrastat-meldung` | **1** (OK 47/47, 356s, $0.674) | **1** (OK 47/47, 340s, $0.776) | **0** (OK 46/47, 187s, $0.554) |
