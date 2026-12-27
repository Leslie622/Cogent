# Benchmark Archive: `2026-12-26_m1-low-3x3x3-r2r3_embedding-drift-monitor-r3`

- **Grader**: `harbor-native-v2` · **Runtime SHA**: `68b99a300ccb` · **Archiver SHA**: `be7ae9bf6603`
- **Dataset**: `terminal-bench/terminal-bench-cpu-only` · **Timeout**: `1800s` · **Reasoning**: `low`
- **Models**: `workbuddy/deepseek-v4.1-flash` · **Trials**: **3** (deduped 0) · **Known Est. Upper**: **`$0.1821`** (missing cost: 2)
- **Pricing**: Magpie 2026-12-25 prompt=$0.15/1M output=$0.60/1M (no cache discount; upper bound)
- **Budget note**: m1-low-3x3x3-r2r3 original attempt (embedding-drift-monitor-r3); cogent passed 11/11 (25/25 response_id); pi and deepseek-harness hit upstream WorkBuddy ECONNRESET (HTTP 200 + SSE error payload + stream_done=False) and were retried in 2026-12-27_m1-low-3x3x3-r2r3_embedding-drift-monitor-r3-retry1.
- **Alignment note**: Routed via sanitized metadata-only loopback tee proxy with unique per-trial /tag/<label> and fresh per-job proxy log; archived with strict --verify-traces (pi upstream stream error and zero-metered token absence normalized honestly; raw proxy-reconcile.json preserved verbatim).
- **Raw evidence (local)**: `evals/runs/harbor-retest/m1-low-3x3x3-r2r3/jobs/embedding-drift-monitor-r3`

## Agent Summary

| Agent | Version | Valid Pass | Full Pass | Sub-Criteria | TO / Setup / RunErr / BadRew | Input (incl. cache) | Tok Cov | Cache Hit | Output | Reasoning Tok (cov) | Known Est. Upper USD | Med Setup (s) | Med Exec (s) |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `cogent` | `68b99a300ccb-pi1.5.2` | **1/1 (100.0%)** | 1/1 (100.0%) | 11/11 | 0 / 0 / 0 / 0 | 1,027,165 | 1/1 | 95.6% | 46,788 | 33,387 (1/1) | $0.1821 | 4.1 | 535.2 |
| `deepseek-harness` | `0.3.0-rc.4` | **-** | 0/1 (0.0%) | - | 0 / 0 / 0 / 1 | unknown | 0/1 | - | unknown | unknown (0/1) | unknown | 9.7 | - |
| `pi` | `1.5.2` | **-** | 0/1 (0.0%) | - | 0 / 0 / 0 / 1 | unknown | 0/1 | - | unknown | unknown (0/1) | unknown | 3.2 | - |

> `*` Incomplete token/cost coverage; unknown entries are excluded from known sums and never treated as zero.

## Per-Task Matrix

| Task | `cogent` | `deepseek-harness` | `pi` |
| --- | --- | --- | --- |
| `embedding-drift-monitor` | **1** (OK 11/11, 535s, $0.182) | **0** (BAD 3/11, 159s, unk) | **0** (BAD 3/11, 55s, unk) |
