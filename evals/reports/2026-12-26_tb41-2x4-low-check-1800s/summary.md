# Benchmark Archive: `2026-12-26_tb41-2x4-low-check-1800s`

- **Grader**: `harbor-native-v2` · **Runtime SHA**: `68b99a300ccb` · **Archiver SHA**: `68b99a300ccb`
- **Dataset**: `terminal-bench/terminal-bench-cpu-only` · **Timeout**: `1800s` · **Reasoning**: `low`
- **Models**: `workbuddy/deepseek-v4.1-flash` · **Trials**: **8** (deduped 0) · **Known Est. Upper**: **`$1.9611`** (missing cost: 0)
- **Pricing**: Magpie 2026-12-25 prompt=$0.15/1M output=$0.60/1M (no cache discount; upper bound)
- **Budget note**: M1 retest plan 3.1 small acceptance trial (2x4, n=1): 1800s execution cap (not comparable to 900s pilot or TB 4.1 28800s official leaderboard). Real Magpie cache-discounted total across 8 trials = USD 0.4957 (prompt=USD 0.15/1M, input_cache_read=USD 0.003/1M, completion=USD 0.60/1M).
- **Alignment note**: All 4 adapters verified on reasoning_effort=low via Gate A (turn 1 500 retry + turn 2 tool result). Note: production-planning dsh (h8AnffH) and zcode (siopAbn) finished in containers at 01:37:52Z and 01:39:12Z after host task-1299 canceled at 01:37:47Z; outputs recovered and graded with official production-planning verifier image (verified consistent via reconciliation.json).
- **Raw evidence (local)**: `evals/runs/harbor-trial/trial-tb-cpu-2x4-low-1800s`
- **Recovered trials**: **2** (finished in container after host cancel; graded offline with official verifier image)
- **Job reconciliation warning**: Harbor job result.json stale: n_completed_trials=6, n_running_trials=2, finished_at=None (on-disk trial result.json count=8)

## Agent Summary

| Agent | Version | Valid Pass | Full Pass | Sub-Criteria | TO / Setup / RunErr / BadRew | Input (incl. cache) | Tok Cov | Cache Hit | Output | Reasoning Tok (cov) | Known Est. Upper USD | Med Setup (s) | Med Exec (s) |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `cogent` | `68b99a300ccb-pi1.5.2` | **2/2 (100.0%)** | 2/2 (100.0%) | 31/31 | 0 / 0 / 0 / 0 | 4,019,346 | 2/2 | 95.9% | 159,011 | 134,236 (2/2) | $0.6983 | 19.2 | 539.3 |
| `deepseek-harness` | `0.3.0-rc.4` | **2/2 (100.0%)** | 2/2 (100.0%) | 31/31 | 0 / 0 / 0 / 0 | 2,323,277 | 2/2 | 94.8% | 158,398 | unknown (0/2) | $0.4435 | 324.6 | 513.9 |
| `pi` | `1.5.2` | **1/2 (50.0%)** | 1/2 (50.0%) | 30/31 | 0 / 0 / 0 / 0 | 1,211,852 | 2/2 | 89.9% | 123,595 | 104,297 (2/2) | $0.2559 | 61.5 | 391.4 |
| `zcode` | `0.18.4` | **2/2 (100.0%)** | 2/2 (100.0%) | 31/31 | 0 / 0 / 0 / 0 | 3,080,805 | 2/2 | 91.7% | 168,757 | 144,772 (2/2) | $0.5634 | 316.1 | 573.4 |

## Per-Task Matrix

| Task | `cogent` | `deepseek-harness` | `pi` | `zcode` |
| --- | --- | --- | --- | --- |
| `embedding-drift-monitor` | **1** (OK 11/11, 356s, $0.120) | **1** (OK 11/11, 403s, $0.127) | **1** (OK 11/11, 289s, $0.075) | **1** (OK 11/11, 492s, $0.249) |
| `production-planning` | **1** (OK 20/20, 723s, $0.578) | **1** (OK REC 20/20, 625s, $0.317) | **0** (OK 19/20, 494s, $0.181) | **1** (OK REC 20/20, 655s, $0.314) |
