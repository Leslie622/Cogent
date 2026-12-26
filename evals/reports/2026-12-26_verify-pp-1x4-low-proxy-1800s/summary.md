# Benchmark Archive: `2026-12-26_verify-pp-1x4-low-proxy-1800s`

- **Grader**: `harbor-native-v2` · **Runtime SHA**: `68b99a300ccb` · **Archiver SHA**: `c33878a64396`
- **Dataset**: `terminal-bench/terminal-bench-cpu-only` · **Timeout**: `1800s` · **Reasoning**: `low`
- **Models**: `workbuddy/deepseek-v4.1-flash` · **Trials**: **4** (deduped 0) · **Known Est. Upper**: **`$0.9476`** (missing cost: 0)
- **Pricing**: Magpie 2026-12-25 prompt=$0.15/1M output=$0.60/1M (no cache discount; upper bound)
- **Budget note**: 1x4 single-task proxy verification (production-planning); uniform 1800s agent execution cap; NOT comparable to TB 4.1 official 28800s leaderboard. Magpie pricing 2026-12-26: prompt=USD 0.15/1M, input_cache_read=USD 0.003/1M, completion=USD 0.60/1M.
- **Alignment note**: Routed via sanitized metadata-only loopback tee proxy (127.0.0.1:3426 -> 127.0.0.1:3425) with per-agent /tag/<label> isolation; reasoning_effort, model, stream integrity, latencies, and per-response usage verified by reconcile-proxy-usage.py.
- **Raw evidence (local)**: `evals/runs/harbor-verify/verify-production-planning-1x4-low-proxy-1800s`

## Agent Summary

| Agent | Version | Valid Pass | Full Pass | Sub-Criteria | TO / Setup / RunErr / BadRew | Input (incl. cache) | Tok Cov | Cache Hit | Output | Reasoning Tok (cov) | Known Est. Upper USD | Med Setup (s) | Med Exec (s) |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `cogent` | `68b99a300ccb-pi1.5.2` | **1/1 (100.0%)** | 1/1 (100.0%) | 20/20 | 0 / 0 / 0 / 0 | 1,412,767 | 1/1 | 94.9% | 75,302 | 63,967 (1/1) | $0.2571 | 23.4 | 471.0 |
| `deepseek-harness` | `0.3.0-rc.4` | **1/1 (100.0%)** | 1/1 (100.0%) | 20/20 | 0 / 0 / 0 / 0 | 1,425,422 | 1/1 | 78.8% | 91,970 | unknown (0/1) | $0.2690 | 344.1 | 671.9 |
| `pi` | `1.5.2` | **1/1 (100.0%)** | 1/1 (100.0%) | 20/20 | 0 / 0 / 0 / 0 | 1,225,883 | 1/1 | 94.1% | 78,265 | 65,442 (1/1) | $0.2308 | 67.4 | 471.0 |
| `zcode` | `0.18.4` | **1/1 (100.0%)** | 1/1 (100.0%) | 20/20 | 0 / 0 / 0 / 0 | 919,885 | 1/1 | 84.1% | 87,736 | 77,378 (1/1) | $0.1906 | 299.7 | 426.6 |

## Per-Task Matrix

| Task | `cogent` | `deepseek-harness` | `pi` | `zcode` |
| --- | --- | --- | --- | --- |
| `production-planning` | **1** (OK 20/20, 471s, $0.257) | **1** (OK 20/20, 672s, $0.269) | **1** (OK 20/20, 471s, $0.231) | **1** (OK 20/20, 427s, $0.191) |
