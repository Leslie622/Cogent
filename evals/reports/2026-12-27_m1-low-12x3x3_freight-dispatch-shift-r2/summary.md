# Benchmark Archive: `2026-12-27_m1-low-12x3x3_freight-dispatch-shift-r2`

- **Grader**: `harbor-native-v2` · **Runtime SHA**: `68b99a300ccb` · **Archiver SHA**: `84af7c136406`
- **Dataset**: `terminal-bench/terminal-bench-cpu-only` · **Timeout**: `1800s` · **Reasoning**: `low`
- **Models**: `workbuddy/deepseek-v4.1-flash` · **Trials**: **3** (deduped 0) · **Known Est. Upper**: **`$0.9385`** (missing cost: 0)
- **Pricing**: Magpie 2026-12-25 prompt=$0.15/1M output=$0.60/1M (no cache discount; upper bound)
- **Budget note**: m1-low-12x3x3 detached concurrent(c=3) run (freight-dispatch-shift-r2, n_concurrent_trials=3, max_retries=0); uniform 1800s agent execution cap; NOT comparable to TB 4.1 official 28800s leaderboard. Magpie pricing 2026-12-26: prompt=USD 0.15/1M, input_cache_read=USD 0.003/1M, completion=USD 0.60/1M.
- **Alignment note**: Routed via sanitized metadata-only loopback tee proxy with unique per-trial /tag/<label> and fresh per-job proxy log; reasoning_effort, model, stream integrity, latencies, and per-response usage verified by reconcile-proxy-usage.py.
- **Raw evidence (local)**: `evals/runs/harbor-retest/m1-low-12x3x3/jobs/freight-dispatch-shift-r2`
- **Usage completeness**: **0/3** complete (**3** incomplete at timeout boundary: 1 aborted in-flight, 2 post-timeout unflushed; see `proxy-reconcile.json`)

## Agent Summary

| Agent | Version | Valid Pass | Full Pass | Sub-Criteria | TO / Setup / RunErr / BadRew | Input (incl. cache) | Tok Cov | Cache Hit | Output | Reasoning Tok (cov) | Known Est. Upper USD | Med Setup (s) | Med Exec (s) |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `cogent` | `68b99a300ccb-pi1.5.2` | **0/1 (0.0%)** | 0/1 (0.0%) | 5/9 | 1 / 0 / 0 / 0 | 3,289,779† | 0/1 (1 partial) | 94.0% | 141,091† | 98,680† (1/1) | $0.5781† | 5.8 | 1800.0 |
| `deepseek-harness` | `0.3.0-rc.4` | **0/1 (0.0%)** | 0/1 (0.0%) | 1/9 | 1 / 0 / 0 / 0 | 790,631† | 0/1 (1 partial) | 68.6% | 74,950† | unknown (0/1) | $0.1636† | 9.0 | 1800.0 |
| `pi` | `1.5.2` | **0/1 (0.0%)** | 0/1 (0.0%) | 7/9 | 1 / 0 / 0 / 0 | 821,364† | 0/1 (1 partial) | 83.3% | 122,667† | 89,766† (1/1) | $0.1968† | 4.8 | 1800.0 |

> `†` Client-flushed usage matches proxy for completed turns, but timeout boundary request(s) were aborted in-flight or arrived post-timeout without flushing to client JSONL; totals reflect client-recorded turns only and are NOT complete (see `proxy-reconcile.json`).

## Per-Task Matrix

| Task | `cogent` | `deepseek-harness` | `pi` |
| --- | --- | --- | --- |
| `freight-dispatch-shift` | **0** (TO† 5/9, 1800s, $0.578†) | **0** (TO† 1/9, 1800s, $0.164†) | **0** (TO† 7/9, 1800s, $0.197†) |
