# Benchmark Archive: `2026-12-26_gate-b-oracle-nop-10x2`

- **Grader**: `harbor-native-v2` · **Runtime SHA**: `unknown` · **Archiver SHA**: `68b99a300ccb`
- **Dataset**: `terminal-bench/terminal-bench-cpu-only` · **Timeout**: `0s` · **Reasoning**: `n/a`
- **Models**:  · **Trials**: **20** (deduped 0) · **Known Est. Upper**: **`$0.0000`** (missing cost: 20)
- **Pricing**: Magpie 2026-12-25 prompt=$0.15/1M output=$0.60/1M (no cache discount; upper bound)
- **Budget note**: Gate B environment/verifier check: Oracle must pass (1.0), Nop must fail (0.0).
- **Alignment note**: Zero LLM calls; official reference solutions and empty nop baselines.
- **Raw evidence (local)**: `evals/runs/harbor-gate-b/gate-b-oracle-nop-10x2`

## Agent Summary

| Agent | Version | Valid Pass | Full Pass | Sub-Criteria | TO / Setup / RunErr / BadRew | Input (incl. cache) | Tok Cov | Cache Hit | Output | Known Est. Upper USD | Med Setup (s) | Med Exec (s) |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `nop` | `1.0.0` | **0/10 (0.0%)** | 0/10 (0.0%) | 48/160 | 0 / 0 / 0 / 0 | unknown | 0/10 | - | unknown | unknown | 0.0 | 0.0 |
| `oracle` | `1.0.0` | **10/10 (100.0%)** | 10/10 (100.0%) | 160/160 | 0 / 0 / 0 / 0 | unknown | 0/10 | - | unknown | unknown | 0.0 | 1.2 |

> `*` Incomplete token/cost coverage; unknown entries are excluded from known sums and never treated as zero.

## Per-Task Matrix

| Task | `nop` | `oracle` |
| --- | --- | --- |
| `bun-sourcemap-leak` | **0** (OK 15/37, 0s, unk) | **1** (OK 37/37, 1s, unk) |
| `cargo-flight-dispatch` | **0** (OK 19/42, 0s, unk) | **1** (OK 42/42, 1s, unk) |
| `embedding-drift-monitor` | **0** (OK 3/11, 0s, unk) | **1** (OK 11/11, 1s, unk) |
| `foodstuff-beta-activity` | **0** (OK 0/13, 0s, unk) | **1** (OK 13/13, 15s, unk) |
| `nextjs-performance` | **0** (OK 2/7, 0s, unk) | **1** (OK 7/7, 1s, unk) |
| `production-planning` | **0** (OK 1/20, 0s, unk) | **1** (OK 20/20, 14s, unk) |
| `risk-scorer-replay` | **0** (OK 2/5, 0s, unk) | **1** (OK 5/5, 1s, unk) |
| `session-window-debug` | **0** (OK 4/9, 0s, unk) | **1** (OK 9/9, 1s, unk) |
| `shadow-relay` | **0** (OK 2/9, 0s, unk) | **1** (OK 9/9, 1s, unk) |
| `sound-change-cascade` | **0** (OK 0/7, 0s, unk) | **1** (OK 7/7, 1s, unk) |
