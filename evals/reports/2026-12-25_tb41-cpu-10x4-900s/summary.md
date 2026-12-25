# Benchmark Archive: `2026-12-25_tb41-cpu-10x4-900s`

- **Git SHA**: `aa648cf968c9` · **Dataset**: `terminal-bench/terminal-bench-cpu-only` · **Timeout**: `900s`
- **Models**: `workbuddy/deepseek-v4.1-flash` · **Trials**: **40** · **Est. Upper Total**: **`$12.1032`**
- **Pricing**: Magpie 2026-12-25 prompt=$0.15/1M output=$0.60/1M (no cache discount; upper bound)
- **Budget note**: Uniform 900s agent execution cap (not comparable to TB 4.1 official 28800s leaderboard).
- **Alignment note**: Harbor built-in zcode adapter does not expose reasoning_effort (model default); cogent, pi, and deepseek-harness pass off.
- **Raw evidence (local)**: `evals/runs/harbor-pilot/pilot-tb-cpu-10x4-900s`

## Agent Summary

| Agent | Version | Valid Pass | Full Pass | Sub-Criteria | Timeouts | Setup Err | Total Input (incl. cache) | Uncached | Cache Hit | Output | Est. Upper USD | Med Setup (s) | Med Exec (s) |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `cogent` | `aa648cf968c9-pi1.5.2` | **1/9 (11.1%)** | 1/10 (10.0%) | 84/135 | 3 | 1 | 23,661,032 | 479,720 | 98.0% | 682,850 | $3.9589* | 22.7 | 615.3 |
| `deepseek-harness` | `0.3.0-rc.4` | **2/8 (25.0%)** | 2/10 (20.0%) | 54/93 | 4 | 2 | 16,839,023 | 468,719 | 97.2% | 678,746 | $2.9331* | 286.6 | 752.4 |
| `pi` | `1.5.2` | **1/9 (11.1%)** | 1/10 (10.0%) | 102/135 | 2 | 1 | 12,109,247 | 445,887 | 96.3% | 605,642 | $2.1798* | 69.3 | 442.4 |
| `zcode` | `0.18.4` | **2/9 (22.2%)** | 2/10 (20.0%) | 110/135 | 3 | 1 | 17,659,052 | 714,796 | 96.0% | 637,619 | $3.0314* | 308.4 | 417.4 |

> `*` Some trials missed token usage (setup/env errors); totals are lower bounds.

## Per-Task Matrix

| Task | `cogent` | `deepseek-harness` | `pi` | `zcode` |
| --- | --- | --- | --- | --- |
| `bun-sourcemap-leak` | **0** (OK 28/37, 225s, $0.071) | **0** (OK 28/37, 254s, $0.042) | **0** (OK 28/37, 88s, $0.035) | **0** (OK 33/37, 244s, $0.109) |
| `cargo-flight-dispatch` | **0** (OK 33/42, 144s, $0.063) | **-** (ENV, ?, ?) | **0** (OK 33/42, 226s, $0.047) | **0** (OK 33/42, 248s, $0.137) |
| `embedding-drift-monitor` | **1** (OK 11/11, 253s, $0.178) | **1** (OK 11/11, 463s, $0.210) | **1** (OK 11/11, 352s, $0.221) | **1** (OK 11/11, 417s, $0.157) |
| `foodstuff-beta-activity` | **0** (OK, 615s, $0.226) | **0** (TO, 900s, $0.197) | **0** (OK, 476s, $0.189) | **0** (TO, 900s, $0.105) |
| `nextjs-performance` | **0** (OK 2/7, 872s, $0.613) | **0** (OK 3/7, 605s, $0.447) | **0** (OK 2/7, 656s, $0.437) | **0** (OK 3/7, 837s, $0.870) |
| `production-planning` | **0** (TO 1/20, 900s, $0.153) | **0** (TO 1/20, 900s, $0.169) | **0** (OK 19/20, 323s, $0.180) | **1** (OK 20/20, 347s, $0.354) |
| `risk-scorer-replay` | **-** (ENV, ?, ?) | **-** (ENV, ?, ?) | **0** (ENV 2/5, 0s, ?) | **0** (ENV 2/5, 1s, ?) |
| `session-window-debug` | **0** (OK 7/9, 318s, $0.087) | **1** (OK 9/9, 370s, $0.120) | **0** (OK 7/9, 442s, $0.091) | **0** (OK 8/9, 409s, $0.116) |
| `shadow-relay` | **0** (TO 2/9, 900s, $2.018) | **0** (TO 2/9, 900s, $1.089) | **0** (TO 2/9, 900s, $0.564) | **0** (TO 2/9, 900s, $0.856) |
| `sound-change-cascade` | **0** (TO, 900s, $0.549) | **0** (TO, 900s, $0.659) | **0** (TO, 900s, $0.417) | **0** (TO, 900s, $0.326) |
