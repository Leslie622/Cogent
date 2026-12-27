# Benchmark Archive: `2026-12-27_gate-b-oracle-nop-8newx2`

- **Grader**: `harbor-native-v2` · **Runtime SHA**: `unknown` · **Archiver SHA**: `34f266a2be51`
- **Dataset**: `terminal-bench/terminal-bench-cpu-only` · **Timeout**: `0s` · **Reasoning**: `n/a`
- **Models**:  · **Trials**: **16** (deduped 0) · **Known Est. Upper**: **`$0.0000`** (missing cost: 16)
- **Pricing**: Magpie 2026-12-25 prompt=$0.15/1M output=$0.60/1M (no cache discount; upper bound)
- **Budget note**: Gate B environment/verifier check for 8 newly selected expansion tasks: Oracle must pass (1.0), Nop must fail (0.0).
- **Alignment note**: Zero LLM calls; official reference solutions and empty nop baselines.
- **Raw evidence (local)**: `evals/runs/harbor-gate-b/gate-b-oracle-nop-8newx2`

## Agent Summary

| Agent | Version | Valid Pass | Full Pass | Sub-Criteria | TO / Setup / RunErr / BadRew | Input (incl. cache) | Tok Cov | Cache Hit | Output | Reasoning Tok (cov) | Known Est. Upper USD | Med Setup (s) | Med Exec (s) |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `nop` | `1.0.0` | **0/8 (0.0%)** | 0/8 (0.0%) | 87/259 | 0 / 0 / 0 / 0 | unknown | 0/8 | - | unknown | unknown (0/8) | unknown | 0.0 | 0.0 |
| `oracle` | `1.0.0` | **7/7 (100.0%)** | 7/8 (87.5%) | 187/187 | 0 / 0 / 1 / 0 | unknown | 0/8 | - | unknown | unknown (0/8) | unknown | 0.0 | 4.5 |

> `*` Incomplete token/cost coverage; unknown entries are excluded from known sums and never treated as zero.

## Per-Task Matrix

| Task | `nop` | `oracle` |
| --- | --- | --- |
| `batched-eval-parity` | **0** (OK 0/5, 0s, unk) | **1** (OK 5/5, 1s, unk) |
| `freight-dispatch-shift` | **0** (OK 0/9, 0s, unk) | **1** (OK 9/9, 1s, unk) |
| `intrastat-meldung` | **0** (OK 0/47, 0s, unk) | **1** (OK 47/47, 7s, unk) |
| `mp-checkpoint-consolidation` | **0** (OK 0/4, 0s, unk) | **1** (OK 4/4, 5s, unk) |
| `mvcc-lsm-compaction` | **0** (OK 3/15, 0s, unk) | **1** (OK 15/15, 10s, unk) |
| `react-lead-form` | **0** (OK 83/167, 0s, unk) | **1** (ERR 167/167, 1s, unk) |
| `telecom-entity-resolution` | **0** (OK 0/10, 0s, unk) | **1** (OK 10/10, 49s, unk) |
| `wal-recovery-ordering` | **0** (OK 1/2, 0s, unk) | **1** (OK 97/97, 1s, unk) |
