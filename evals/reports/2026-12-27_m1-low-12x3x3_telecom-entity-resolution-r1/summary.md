# Benchmark Archive: `2026-12-27_m1-low-12x3x3_telecom-entity-resolution-r1`

- **Grader**: `harbor-native-v2` · **Runtime SHA**: `68b99a300ccb` · **Archiver SHA**: `6a8d595228b1`
- **Dataset**: `terminal-bench/terminal-bench-cpu-only` · **Timeout**: `1800s` · **Reasoning**: `low`
- **Models**: `workbuddy/deepseek-v4.1-flash` · **Trials**: **3** (deduped 0) · **Known Est. Upper**: **`$8.8459`** (missing cost: 0)
- **Pricing**: Magpie 2026-12-25 prompt=$0.15/1M output=$0.60/1M (no cache discount; upper bound)
- **Budget note**: m1-low-12x3x3 detached concurrent(c=2) run (telecom-entity-resolution-r1, n_concurrent_trials=2, max_retries=0); uniform 1800s agent execution cap; NOT comparable to TB 4.1 official 28800s leaderboard. Magpie pricing 2026-12-26: prompt=USD 0.15/1M, input_cache_read=USD 0.003/1M, completion=USD 0.60/1M.
- **Alignment note**: Routed via sanitized metadata-only loopback tee proxy with unique per-trial /tag/<label> and fresh per-job proxy log; reasoning_effort, model, stream integrity, latencies, and per-response usage verified by reconcile-proxy-usage.py.
- **Raw evidence (local)**: `evals/runs/harbor-retest/m1-low-12x3x3/jobs/telecom-entity-resolution-r1`
- **Usage completeness**: **0/3** complete (**3** incomplete at timeout boundary: 2 aborted in-flight, 2 post-timeout unflushed; see `proxy-reconcile.json`)

## Agent Summary

| Agent | Version | Valid Pass | Full Pass | Sub-Criteria | TO / Setup / RunErr / BadRew | Input (incl. cache) | Tok Cov | Cache Hit | Output | Reasoning Tok (cov) | Known Est. Upper USD | Med Setup (s) | Med Exec (s) |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `cogent` | `68b99a300ccb-pi1.5.2` | **0/1 (0.0%)** | 0/1 (0.0%) | 0/10 | 1 / 0 / 0 / 0 | 22,654,965† | 0/1 (1 partial) | 99.1% | 210,011† | 133,889† (1/1) | $3.5243† | 4.5 | 1800.0 |
| `deepseek-harness` | `0.3.0-rc.4` | **0/1 (0.0%)** | 0/1 (0.0%) | 0/10 | 1 / 0 / 0 / 0 | 28,486,870† | 0/1 (1 partial) | 99.1% | 230,791† | unknown (0/1) | $4.4115† | 8.5 | 1800.0 |
| `pi` | `1.5.2` | **0/1 (0.0%)** | 0/1 (0.0%) | 0/10 | 1 / 0 / 0 / 0 | 5,532,635† | 0/1 (1 partial) | 95.8% | 133,679† | 88,346† (1/1) | $0.9101† | 4.4 | 1800.0 |

> `†` Client-flushed usage matches proxy for completed turns, but timeout boundary request(s) were aborted in-flight or arrived post-timeout without flushing to client JSONL; totals reflect client-recorded turns only and are NOT complete (see `proxy-reconcile.json`).

## Per-Task Matrix

| Task | `cogent` | `deepseek-harness` | `pi` |
| --- | --- | --- | --- |
| `telecom-entity-resolution` | **0** (TO† 0/10, 1800s, $3.524†) | **0** (TO† 0/10, 1800s, $4.412†) | **0** (TO† 0/10, 1800s, $0.910†) |
