# Benchmark Archive: `2026-12-27_m1-low-12x3x3_telecom-entity-resolution-r2`

- **Grader**: `harbor-native-v2` · **Runtime SHA**: `68b99a300ccb` · **Archiver SHA**: `84af7c136406`
- **Dataset**: `terminal-bench/terminal-bench-cpu-only` · **Timeout**: `1800s` · **Reasoning**: `low`
- **Models**: `workbuddy/deepseek-v4.1-flash` · **Trials**: **3** (deduped 0) · **Known Est. Upper**: **`$8.2110`** (missing cost: 0)
- **Pricing**: Magpie 2026-12-25 prompt=$0.15/1M output=$0.60/1M (no cache discount; upper bound)
- **Budget note**: m1-low-12x3x3 detached concurrent(c=2) run (telecom-entity-resolution-r2, n_concurrent_trials=2, max_retries=0); uniform 1800s agent execution cap; NOT comparable to TB 4.1 official 28800s leaderboard. Magpie pricing 2026-12-26: prompt=USD 0.15/1M, input_cache_read=USD 0.003/1M, completion=USD 0.60/1M.
- **Alignment note**: Routed via sanitized metadata-only loopback tee proxy with unique per-trial /tag/<label> and fresh per-job proxy log; reasoning_effort, model, stream integrity, latencies, and per-response usage verified by reconcile-proxy-usage.py.
- **Raw evidence (local)**: `evals/runs/harbor-retest/m1-low-12x3x3/jobs/telecom-entity-resolution-r2`
- **Usage completeness**: **0/3** complete (**3** incomplete at timeout boundary: 3 aborted in-flight, 0 post-timeout unflushed; see `proxy-reconcile.json`)

## Agent Summary

| Agent | Version | Valid Pass | Full Pass | Sub-Criteria | TO / Setup / RunErr / BadRew | Input (incl. cache) | Tok Cov | Cache Hit | Output | Reasoning Tok (cov) | Known Est. Upper USD | Med Setup (s) | Med Exec (s) |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `cogent` | `68b99a300ccb-pi1.5.2` | **0/1 (0.0%)** | 0/1 (0.0%) | 0/10 | 1 / 0 / 0 / 0 | 23,036,987† | 0/1 (1 partial) | 98.8% | 192,857† | 121,595† (1/1) | $3.5713† | 5.3 | 1800.0 |
| `deepseek-harness` | `0.3.0-rc.4` | **0/1 (0.0%)** | 0/1 (0.0%) | 0/10 | 1 / 0 / 0 / 0 | 22,399,385† | 0/1 (1 partial) | 99.2% | 270,616† | unknown (0/1) | $3.5223† | 8.8 | 1800.0 |
| `pi` | `1.5.2` | **0/1 (0.0%)** | 0/1 (0.0%) | 0/10 | 1 / 0 / 0 / 0 | 6,960,268† | 0/1 (1 partial) | 96.2% | 122,376† | 83,179† (1/1) | $1.1175† | 3.4 | 1800.0 |

> `†` Client-flushed usage matches proxy for completed turns, but timeout boundary request(s) were aborted in-flight or arrived post-timeout without flushing to client JSONL; totals reflect client-recorded turns only and are NOT complete (see `proxy-reconcile.json`).

## Per-Task Matrix

| Task | `cogent` | `deepseek-harness` | `pi` |
| --- | --- | --- | --- |
| `telecom-entity-resolution` | **0** (TO† 0/10, 1800s, $3.571†) | **0** (TO† 0/10, 1800s, $3.522†) | **0** (TO† 0/10, 1800s, $1.117†) |
