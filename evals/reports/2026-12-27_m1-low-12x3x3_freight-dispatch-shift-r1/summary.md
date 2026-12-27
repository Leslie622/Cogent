# Benchmark Archive: `2026-12-27_m1-low-12x3x3_freight-dispatch-shift-r1`

- **Grader**: `harbor-native-v2` · **Runtime SHA**: `68b99a300ccb` · **Archiver SHA**: `6a8d595228b1`
- **Dataset**: `terminal-bench/terminal-bench-cpu-only` · **Timeout**: `1800s` · **Reasoning**: `low`
- **Models**: `workbuddy/deepseek-v4.1-flash` · **Trials**: **3** (deduped 0) · **Known Est. Upper**: **`$0.9985`** (missing cost: 0)
- **Pricing**: Magpie 2026-12-25 prompt=$0.15/1M output=$0.60/1M (no cache discount; upper bound)
- **Budget note**: m1-low-12x3x3 detached concurrent(c=3) run (freight-dispatch-shift-r1, n_concurrent_trials=3, max_retries=0); uniform 1800s agent execution cap; NOT comparable to TB 4.1 official 28800s leaderboard. Magpie pricing 2026-12-26: prompt=USD 0.15/1M, input_cache_read=USD 0.003/1M, completion=USD 0.60/1M.
- **Alignment note**: Routed via sanitized metadata-only loopback tee proxy with unique per-trial /tag/<label> and fresh per-job proxy log; reasoning_effort, model, stream integrity, latencies, and per-response usage verified by reconcile-proxy-usage.py.
- **Raw evidence (local)**: `evals/runs/harbor-retest/m1-low-12x3x3/jobs/freight-dispatch-shift-r1`
- **Usage completeness**: **0/3** complete (**3** incomplete at timeout boundary: 2 aborted in-flight, 1 post-timeout unflushed; see `proxy-reconcile.json`)

## Agent Summary

| Agent | Version | Valid Pass | Full Pass | Sub-Criteria | TO / Setup / RunErr / BadRew | Input (incl. cache) | Tok Cov | Cache Hit | Output | Reasoning Tok (cov) | Known Est. Upper USD | Med Setup (s) | Med Exec (s) |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `cogent` | `68b99a300ccb-pi1.5.2` | **0/1 (0.0%)** | 0/1 (0.0%) | 5/9 | 1 / 0 / 0 / 0 | 2,306,297† | 0/1 (1 partial) | 85.7% | 141,255† | 98,816† (1/1) | $0.4307† | 6.4 | 1800.0 |
| `deepseek-harness` | `0.3.0-rc.4` | **0/1 (0.0%)** | 0/1 (0.0%) | 6/9 | 1 / 0 / 0 / 0 | 1,232,773† | 0/1 (1 partial) | 87.3% | 135,876† | unknown (0/1) | $0.2664† | 10.0 | 1800.6 |
| `pi` | `1.5.2` | **0/1 (0.0%)** | 0/1 (0.0%) | 7/9 | 1 / 0 / 0 / 0 | 1,548,883† | 0/1 (1 partial) | 86.4% | 115,106† | 82,250† (1/1) | $0.3014† | 5.1 | 1800.0 |

> `†` Client-flushed usage matches proxy for completed turns, but timeout boundary request(s) were aborted in-flight or arrived post-timeout without flushing to client JSONL; totals reflect client-recorded turns only and are NOT complete (see `proxy-reconcile.json`).

## Per-Task Matrix

| Task | `cogent` | `deepseek-harness` | `pi` |
| --- | --- | --- | --- |
| `freight-dispatch-shift` | **0** (TO† 5/9, 1800s, $0.431†) | **0** (TO† 6/9, 1801s, $0.266†) | **0** (TO† 7/9, 1800s, $0.301†) |
