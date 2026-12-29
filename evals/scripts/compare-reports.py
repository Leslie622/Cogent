"""Compare two archived evals/reports/<run-id>/runs.json snapshots fairly.

Fixes implemented per M1 reliability plan (Gate C):
- Groups repeated trials per (task, agent) as lists (NEVER overwriting an earlier pass/fail).
- Deduplicates identical records by ``trial_id`` so re-submitted rows never double-count cost.
- Distinguishes setup errors, runtime errors, invalid rewards, and valid timeouts.
- Checks dataset, timeoutSec, models, reasoningEffort, task instructions and per-task task_checksum;
  excludes mismatched tasks from strict paired deltas (agentVersions are reported as the
  declared change variable).
- Reports token/cost coverage honestly; suppresses misleading % savings deltas whenever
  either side has missing/unknown token usage or cost.
"""

from __future__ import annotations

import argparse
import json
from collections import defaultdict
from pathlib import Path
from statistics import median
from typing import Any

from harbor_evidence import effective_error_kind


def _load_snap(path: Path) -> dict[str, Any]:
    target = path / "runs.json" if path.is_dir() else path
    return json.loads(target.read_text(encoding="utf-8"))


def _dedupe_trials(trials: list[dict[str, Any]]) -> tuple[list[dict[str, Any]], int]:
    out: list[dict[str, Any]] = []
    seen: set[str] = set()
    dupes = 0
    for idx, t in enumerate(trials):
        key = str(t.get("trial_id") or t.get("trial_dir") or f"row-{idx}")
        if key in seen:
            dupes += 1
            continue
        seen.add(key)
        out.append(t)
    return out, dupes


def _err_kind(x: dict[str, Any]) -> str:
    return effective_error_kind(x)


def _is_valid_attempt(x: dict[str, Any]) -> bool:
    return _err_kind(x) in ("none", "timeout") and x.get("reward_valid") is not False


def _is_valid_pass(x: dict[str, Any]) -> bool:
    return _is_valid_attempt(x) and x.get("reward") == 1.0


def _is_usage_complete(x: dict[str, Any]) -> bool:
    return (
        x.get("usage_complete") is not False
        and int(x.get("proxy_timeout_aborted") or 0) == 0
        and int(x.get("proxy_post_timeout_unflushed") or 0) == 0
    )


def _fmt_pct_delta(a: float | None, b: float | None, complete: bool) -> str:
    if not complete or a is None or b is None:
        return "n/a (incomplete)"
    if a == 0:
        return "n/a" if b else "0.0%"
    return f"{100.0 * (b - a) / a:+.1f}%"


def compare(base: dict[str, Any], curr: dict[str, Any]) -> str:
    base_trials, base_dupes = _dedupe_trials(base.get("trials", []))
    curr_trials, curr_dupes = _dedupe_trials(curr.get("trials", []))
    base_regrades = sum(1 for x in base_trials if x.get("is_regrade"))
    curr_regrades = sum(1 for x in curr_trials if x.get("is_regrade"))
    base_trials = [x for x in base_trials if not x.get("is_regrade")]
    curr_trials = [x for x in curr_trials if not x.get("is_regrade")]

    lines: list[str] = [
        f"# Comparison: `{base['runId']}` → `{curr['runId']}`",
        "",
        f"- Base: runtime `{base.get('runtimeGitSha', base.get('gitSha'))}` · `{base.get('dataset')}` · timeout `{base.get('timeoutSec')}s` · effort `{base.get('reasoningEffort', 'unspecified')}` · models `{base.get('models')}` (deduped {base_dupes})",
        f"- Curr: runtime `{curr.get('runtimeGitSha', curr.get('gitSha'))}` · `{curr.get('dataset')}` · timeout `{curr.get('timeoutSec')}s` · effort `{curr.get('reasoningEffort', 'unspecified')}` · models `{curr.get('models')}` (deduped {curr_dupes})",
        "",
    ]

    global_mismatches: list[str] = []
    if base.get("dataset") != curr.get("dataset"):
        global_mismatches.append(f"Dataset changed: `{base.get('dataset')}` → `{curr.get('dataset')}`")
    if base.get("timeoutSec") != curr.get("timeoutSec"):
        global_mismatches.append(f"Timeout changed: `{base.get('timeoutSec')}s` → `{curr.get('timeoutSec')}s`")
    if base.get("taskInstructionSha256") != curr.get("taskInstructionSha256"):
        global_mismatches.append("Effective task instruction changed or is unrecorded on one side.")
    if base.get("models") != curr.get("models"):
        global_mismatches.append(f"Models changed: `{base.get('models')}` → `{curr.get('models')}`")
    if base.get("reasoningEffort", "unspecified") != curr.get("reasoningEffort", "unspecified"):
        global_mismatches.append(
            f"Reasoning effort changed: `{base.get('reasoningEffort', 'unspecified')}` → `{curr.get('reasoningEffort', 'unspecified')}`"
        )

    notes: list[str] = []
    common_agents = sorted(set(base.get("agents", [])) & set(curr.get("agents", [])))
    for ag in common_agents:
        bv = (base.get("agentVersions") or {}).get(ag)
        cv = (curr.get("agentVersions") or {}).get(ag)
        if bv != cv:
            notes.append(f"Declared agent version change for `{ag}`: `{bv}` → `{cv}`")

    base_map: dict[tuple[str, str], list[dict[str, Any]]] = defaultdict(list)
    curr_map: dict[tuple[str, str], list[dict[str, Any]]] = defaultdict(list)
    for r in base_trials:
        base_map[(r["task"], r["agent"])].append(r)
    for r in curr_trials:
        curr_map[(r["task"], r["agent"])].append(r)

    common_tasks = sorted(set(base.get("tasks", [])) & set(curr.get("tasks", [])))
    only_base = sorted(set(base.get("tasks", [])) - set(curr.get("tasks", [])))
    only_curr = sorted(set(curr.get("tasks", [])) - set(base.get("tasks", [])))

    checksum_diffs: list[str] = []
    checksum_missing: list[str] = []
    strict_tasks: list[str] = []
    for t in common_tasks:
        b_rows = [x for a in common_agents for x in base_map.get((t, a), [])]
        c_rows = [x for a in common_agents for x in curr_map.get((t, a), [])]
        b_has_missing = (not b_rows) or any(not str(x.get("task_checksum") or "").strip() for x in b_rows)
        c_has_missing = (not c_rows) or any(not str(x.get("task_checksum") or "").strip() for x in c_rows)
        b_cs = {str(x["task_checksum"]).strip() for x in b_rows if str(x.get("task_checksum") or "").strip()}
        c_cs = {str(x["task_checksum"]).strip() for x in c_rows if str(x.get("task_checksum") or "").strip()}
        if b_has_missing or c_has_missing:
            checksum_missing.append(t)
        elif len(b_cs) != 1 or len(c_cs) != 1 or b_cs != c_cs:
            checksum_diffs.append(t)
        elif not global_mismatches:
            strict_tasks.append(t)

    if global_mismatches:
        lines.append("> **Strict Pairing Blocked (Global Condition Mismatch)**")
        for w in global_mismatches:
            lines.append(f"> - {w}")
        lines.append("> - Tasks are shown below for diagnostics only; strict Δ summary is suppressed.")
        lines.append("")
    if checksum_missing:
        lines.append("> **Excluded From Strict Pairing (Task Checksum Missing)**")
        lines.append(f"> - {', '.join(f'`{t}`' for t in checksum_missing)}")
        lines.append("")
    if checksum_diffs:
        lines.append("> **Excluded From Strict Pairing (Task Checksum Changed)**")
        lines.append(f"> - {', '.join(f'`{t}`' for t in checksum_diffs)}")
        lines.append("")
    if only_base or only_curr:
        lines.append(f"> Task sets differ: common={len(common_tasks)}, only_base={len(only_base)}, only_curr={len(only_curr)}.")
        lines.append("")
    if base_regrades or curr_regrades:
        lines.append(f"> **Regrade Rows Excluded From Execution/Token/Cost Pairing**: base={base_regrades}, curr={curr_regrades} (inherited usage never double-counted).")
        lines.append("")
    b_rec = sum(1 for x in base_trials if x.get("recovered_after_host_cancel"))
    c_rec = sum(1 for x in curr_trials if x.get("recovered_after_host_cancel"))
    if b_rec or c_rec:
        lines.append(f"> **Recovered Trials Disclosure**: base={b_rec}, curr={c_rec} trial(s) recovered after host cancel and graded offline with official verifier image.")
        lines.append("")
    b_inc = sum(1 for x in base_trials if _is_valid_attempt(x) and not _is_usage_complete(x))
    c_inc = sum(1 for x in curr_trials if _is_valid_attempt(x) and not _is_usage_complete(x))
    if b_inc or c_inc:
        lines.append(
            f"> **Incomplete Usage Disclosure**: base={b_inc}, curr={c_inc} valid trial(s) in archive have incomplete "
            "timeout-boundary usage (`†`); token/cost % deltas are suppressed for affected agents."
        )
        lines.append("")
    if notes:
        lines.append("> **Agent Version Changes (allowed pairing variable)**")
        for n in notes:
            lines.append(f"> - {n}")
        lines.append("")
    if not global_mismatches and not checksum_missing and not checksum_diffs and not only_base and not only_curr:
        lines.append("> Comparability check: dataset, timeout, models, reasoning effort, and task checksums all match.")
        if base.get("taskInstructionSha256"):
            lines.append("> Effective task instruction digests match.")
        lines.append("")

    if strict_tasks:
        lines.extend([
            f"## Per-Agent Delta (strictly paired on {len(strict_tasks)} matching tasks)",
            "",
            "| Agent | Valid Attempts (base → curr) | Equal-Weight Pass Rate | Sub-Criteria Avg (per-task) | TO (base→curr) | SetupErr | RunErr | BadRew | Input Δ | Output Δ | Est. Upper USD Δ | Med Exec s Δ |",
            "| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |",
        ])

        for ag in common_agents:
            b_rates: list[float] = []
            c_rates: list[float] = []
            b_sub_rates: list[float] = []
            c_sub_rates: list[float] = []
            b_valid_n = c_valid_n = 0
            b_to = c_to = b_se = c_se = b_re = c_re = b_ir = c_ir = 0
            b_in_vals: list[int] = []
            c_in_vals: list[int] = []
            b_out_vals: list[int] = []
            c_out_vals: list[int] = []
            b_usd_vals: list[float] = []
            c_usd_vals: list[float] = []
            b_ex: list[float] = []
            c_ex: list[float] = []
            tok_complete = True
            cost_complete = True

            for t in strict_tasks:
                b_list = base_map.get((t, ag), [])
                c_list = curr_map.get((t, ag), [])
                if not b_list or not c_list:
                    continue
                b_valid = [x for x in b_list if _is_valid_attempt(x)]
                c_valid = [x for x in c_list if _is_valid_attempt(x)]
                b_to += sum(1 for x in b_list if _err_kind(x) == "timeout" or (x.get("is_timeout") and _err_kind(x) == "invalid_reward"))
                c_to += sum(1 for x in c_list if _err_kind(x) == "timeout" or (x.get("is_timeout") and _err_kind(x) == "invalid_reward"))
                b_se += sum(1 for x in b_list if _err_kind(x) == "setup_error")
                c_se += sum(1 for x in c_list if _err_kind(x) == "setup_error")
                b_re += sum(1 for x in b_list if _err_kind(x) == "runtime_error")
                c_re += sum(1 for x in c_list if _err_kind(x) == "runtime_error")
                b_ir += sum(1 for x in b_list if _err_kind(x) == "invalid_reward")
                c_ir += sum(1 for x in c_list if _err_kind(x) == "invalid_reward")
                if not b_valid or not c_valid:
                    continue
                b_valid_n += len(b_valid)
                c_valid_n += len(c_valid)
                b_rates.append(sum(1 for x in b_valid if _is_valid_pass(x)) / len(b_valid))
                c_rates.append(sum(1 for x in c_valid if _is_valid_pass(x)) / len(c_valid))

                b_sub = [x["sub_passed"] / x["sub_total"] for x in b_valid if x.get("sub_passed") is not None and x.get("sub_total")]
                c_sub = [x["sub_passed"] / x["sub_total"] for x in c_valid if x.get("sub_passed") is not None and x.get("sub_total")]
                if b_sub and c_sub:
                    b_sub_rates.append(sum(b_sub) / len(b_sub))
                    c_sub_rates.append(sum(c_sub) / len(c_sub))

                for x in b_valid:
                    if not _is_usage_complete(x):
                        tok_complete = False
                        cost_complete = False
                    if x.get("n_input_tokens") is None or x.get("n_output_tokens") is None:
                        tok_complete = False
                    else:
                        b_in_vals.append(int(x["n_input_tokens"]))
                        b_out_vals.append(int(x["n_output_tokens"]))
                    if x.get("est_upper_usd") is None:
                        cost_complete = False
                    else:
                        b_usd_vals.append(float(x["est_upper_usd"]))
                    if x.get("agent_exec_sec") is not None:
                        b_ex.append(float(x["agent_exec_sec"]))
                for x in c_valid:
                    if not _is_usage_complete(x):
                        tok_complete = False
                        cost_complete = False
                    if x.get("n_input_tokens") is None or x.get("n_output_tokens") is None:
                        tok_complete = False
                    else:
                        c_in_vals.append(int(x["n_input_tokens"]))
                        c_out_vals.append(int(x["n_output_tokens"]))
                    if x.get("est_upper_usd") is None:
                        cost_complete = False
                    else:
                        c_usd_vals.append(float(x["est_upper_usd"]))
                    if x.get("agent_exec_sec") is not None:
                        c_ex.append(float(x["agent_exec_sec"]))

            b_pass_str = f"{100*sum(b_rates)/len(b_rates):.1f}%" if b_rates else "-"
            c_pass_str = f"{100*sum(c_rates)/len(c_rates):.1f}%" if c_rates else "-"
            d_pass_str = f"({100*(sum(c_rates)-sum(b_rates))/len(b_rates):+.1f}pp)" if b_rates else ""
            sub_str = (
                f"{100*sum(b_sub_rates)/len(b_sub_rates):.1f}% → {100*sum(c_sub_rates)/len(c_sub_rates):.1f}% ({100*(sum(c_sub_rates)-sum(b_sub_rates))/len(b_sub_rates):+.1f}pp)"
                if b_sub_rates
                else "-"
            )
            b_usd = sum(b_usd_vals) if cost_complete and b_usd_vals else None
            c_usd = sum(c_usd_vals) if cost_complete and c_usd_vals else None
            usd_cell = (
                f"${b_usd:.3f} → ${c_usd:.3f} ({_fmt_pct_delta(b_usd, c_usd, True)})"
                if b_usd is not None and c_usd is not None
                else "unknown (incomplete)"
            )
            med_cell = (
                f"{median(b_ex):.0f}s → {median(c_ex):.0f}s ({median(c_ex) - median(b_ex):+.0f}s)"
                if b_ex and c_ex
                else "-"
            )
            lines.append(
                f"| `{ag}` | {b_valid_n} → {c_valid_n} | {b_pass_str} → {c_pass_str} {d_pass_str} | {sub_str} | "
                f"{b_to}→{c_to} ({c_to-b_to:+d}) | {b_se}→{c_se} | {b_re}→{c_re} | {b_ir}→{c_ir} | "
                f"{_fmt_pct_delta(sum(b_in_vals) if b_in_vals else None, sum(c_in_vals) if c_in_vals else None, tok_complete)} | "
                f"{_fmt_pct_delta(sum(b_out_vals) if b_out_vals else None, sum(c_out_vals) if c_out_vals else None, tok_complete)} | "
                f"{usd_cell} | {med_cell} |"
            )
        lines.append("")

    lines.extend([
        "## Per-Task Matrix (base → curr, all attempts retained)",
        "",
        "| Task | " + " | ".join(f"`{a}`" for a in common_agents) + " |",
        "| --- | " + " | ".join("---" for _ in common_agents) + " |",
    ])
    for t in common_tasks:
        cells = []
        for a in common_agents:
            bl = base_map.get((t, a), [])
            cl = curr_map.get((t, a), [])
            if not bl or not cl:
                cells.append("unpaired")
                continue

            def fmt_group(items: list[dict[str, Any]]) -> str:
                valid = [x for x in items if _is_valid_attempt(x)]
                if not valid:
                    tags = "/".join(sorted({{"setup_error": "ENV", "runtime_error": "ERR", "invalid_reward": "BAD"}.get(_err_kind(x), "?") for x in items}))
                    return tags
                wins = sum(1 for x in valid if _is_valid_pass(x))
                if len(valid) == 1:
                    x = valid[0]
                    sub = f"({x['sub_passed']}/{x['sub_total']})" if x.get("sub_total") is not None else ""
                    to = " TO" if _err_kind(x) == "timeout" else ""
                    partial = "†" if not _is_usage_complete(x) else ""
                    rec = " REC" if x.get("recovered_after_host_cancel") else ""
                    return f"{wins}{sub}{to}{partial}{rec}"
                to_n = sum(1 for x in valid if _err_kind(x) == "timeout")
                to_str = f" {to_n}TO" if to_n else ""
                inc_n = sum(1 for x in valid if not _is_usage_complete(x))
                inc_str = f" {inc_n}†" if inc_n else ""
                rec_n = sum(1 for x in valid if x.get("recovered_after_host_cancel"))
                rec_str = f" {rec_n}REC" if rec_n else ""
                return f"{wins}/{len(valid)}{to_str}{inc_str}{rec_str}"

            cells.append(f"{fmt_group(bl)} → {fmt_group(cl)}")
        lines.append(f"| `{t}` | " + " | ".join(cells) + " |")
    lines.append("")
    return "\n".join(lines)


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("base", type=Path, help="Baseline archive dir or runs.json")
    ap.add_argument("curr", type=Path, help="New archive dir or runs.json")
    ap.add_argument("--out", type=Path, default=None, help="Optional Markdown output path")
    args = ap.parse_args()
    md = compare(_load_snap(args.base), _load_snap(args.curr))
    if args.out:
        args.out.parent.mkdir(parents=True, exist_ok=True)
        args.out.write_text(md, encoding="utf-8")
    print(md)


if __name__ == "__main__":
    main()
