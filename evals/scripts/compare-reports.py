"""Compare two archived evals/reports/<run-id>/runs.json snapshots fairly.

Pairs strictly on the common (task, agent) intersection, warns about any change in model,
timeout, dataset, agent version, or task_checksum, and reports deltas in pass count,
sub-criteria pass count, timeouts, setup errors, tokens, upper-bound USD, and median runtime.
"""

from __future__ import annotations

import argparse
import json
from pathlib import Path
from statistics import median
from typing import Any


def _load_snap(path: Path) -> dict[str, Any]:
    target = path / "runs.json" if path.is_dir() else path
    return json.loads(target.read_text(encoding="utf-8"))


def _fmt_delta(a: float | int, b: float | int, fmt: str = "+d") -> str:
    d = b - a
    if fmt == "+d":
        return f"{int(d):+d}"
    return f"{d:+.1f}"


def _fmt_pct_delta(a: float, b: float) -> str:
    if a == 0:
        return "n/a" if b else "0.0%"
    return f"{100.0 * (b - a) / a:+.1f}%"


def compare(base: dict[str, Any], curr: dict[str, Any]) -> str:
    lines: list[str] = [
        f"# Comparison: `{base['runId']}` → `{curr['runId']}`",
        "",
        f"- Base: Git `{base.get('gitSha')}` · `{base.get('dataset')}` · timeout `{base.get('timeoutSec')}s` · models `{base.get('models')}`",
        f"- Curr: Git `{curr.get('gitSha')}` · `{curr.get('dataset')}` · timeout `{curr.get('timeoutSec')}s` · models `{curr.get('models')}`",
        "",
    ]

    warnings: list[str] = []
    if base.get("dataset") != curr.get("dataset"):
        warnings.append(f"Dataset changed: `{base.get('dataset')}` → `{curr.get('dataset')}`")
    if base.get("timeoutSec") != curr.get("timeoutSec"):
        warnings.append(f"Timeout changed: `{base.get('timeoutSec')}s` → `{curr.get('timeoutSec')}s`")
    if base.get("models") != curr.get("models"):
        warnings.append(f"Models changed: `{base.get('models')}` → `{curr.get('models')}`")
    for ag in sorted(set(base.get("agents", [])) & set(curr.get("agents", []))):
        bv = (base.get("agentVersions") or {}).get(ag)
        cv = (curr.get("agentVersions") or {}).get(ag)
        if bv != cv:
            warnings.append(f"Agent `{ag}` version changed: `{bv}` → `{cv}`")

    base_map = {(r["task"], r["agent"]): r for r in base["trials"]}
    curr_map = {(r["task"], r["agent"]): r for r in curr["trials"]}
    common_tasks = sorted(set(base["tasks"]) & set(curr["tasks"]))
    only_base = sorted(set(base["tasks"]) - set(curr["tasks"]))
    only_curr = sorted(set(curr["tasks"]) - set(base["tasks"]))
    common_agents = sorted(set(base["agents"]) & set(curr["agents"]))

    checksum_diffs = []
    for t in common_tasks:
        b_cs = {base_map[(t, a)]["task_checksum"] for a in common_agents if (t, a) in base_map and base_map[(t, a)].get("task_checksum")}
        c_cs = {curr_map[(t, a)]["task_checksum"] for a in common_agents if (t, a) in curr_map and curr_map[(t, a)].get("task_checksum")}
        if b_cs and c_cs and b_cs != c_cs:
            checksum_diffs.append(t)
    if checksum_diffs:
        warnings.append(f"Task checksum changed on: {', '.join(f'`{t}`' for t in checksum_diffs)}")
    if only_base or only_curr:
        warnings.append(f"Task sets differ (common={len(common_tasks)}, only_base={len(only_base)}, only_curr={len(only_curr)}); summary uses common tasks only.")

    if warnings:
        lines.append("> **Comparability Warnings**")
        for w in warnings:
            lines.append(f"> - {w}")
        lines.append("")
    else:
        lines.append("> Comparability check: dataset, timeout, models, agent versions, and task checksums all match.")
        lines.append("")

    lines.extend([
        f"## Per-Agent Delta (paired on {len(common_tasks)} common tasks)",
        "",
        "| Agent | Valid Pairs | Pass (base → curr, Δ) | Sub-Criteria Δ | TO Δ | Env Err Δ | Input Tokens Δ | Output Tokens Δ | Est. Upper USD Δ | Med Exec s Δ |",
        "| --- | ---: | --- | --- | ---: | ---: | --- | --- | --- | --- |",
    ])

    for ag in common_agents:
        pairs = [
            (base_map[(t, ag)], curr_map[(t, ag)])
            for t in common_tasks
            if (t, ag) in base_map and (t, ag) in curr_map
        ]
        valid_pairs = [(b, c) for b, c in pairs if not b["is_setup_error"] and not c["is_setup_error"]]
        bp = sum(1 for b, _ in valid_pairs if b["reward"] == 1.0)
        cp = sum(1 for _, c in valid_pairs if c["reward"] == 1.0)
        bsub_pairs = [(b, c) for b, c in valid_pairs if b["sub_passed"] is not None and c["sub_passed"] is not None and b["sub_total"] == c["sub_total"]]
        b_sp = sum(b["sub_passed"] for b, _ in bsub_pairs)
        c_sp = sum(c["sub_passed"] for _, c in bsub_pairs)
        c_st = sum(c["sub_total"] for _, c in bsub_pairs)
        sub_cell = f"{b_sp}/{c_st} → {c_sp}/{c_st} ({c_sp - b_sp:+d})" if bsub_pairs else "-"
        b_to = sum(1 for b, _ in pairs if b["is_timeout"])
        c_to = sum(1 for _, c in pairs if c["is_timeout"])
        b_er = sum(1 for b, _ in pairs if b["is_setup_error"])
        c_er = sum(1 for _, c in pairs if c["is_setup_error"])
        b_in = sum(b["n_input_tokens"] or 0 for b, _ in valid_pairs)
        c_in = sum(c["n_input_tokens"] or 0 for _, c in valid_pairs)
        b_out = sum(b["n_output_tokens"] or 0 for b, _ in valid_pairs)
        c_out = sum(c["n_output_tokens"] or 0 for _, c in valid_pairs)
        b_usd = sum(b["est_upper_usd"] or 0.0 for b, _ in valid_pairs)
        c_usd = sum(c["est_upper_usd"] or 0.0 for _, c in valid_pairs)
        b_ex = [b["agent_exec_sec"] for b, _ in valid_pairs if b["agent_exec_sec"] is not None]
        c_ex = [c["agent_exec_sec"] for _, c in valid_pairs if c["agent_exec_sec"] is not None]
        med_cell = (
            f"{median(b_ex):.0f}s → {median(c_ex):.0f}s ({median(c_ex) - median(b_ex):+.0f}s)"
            if b_ex and c_ex
            else "-"
        )
        lines.append(
            f"| `{ag}` | {len(valid_pairs)}/{len(pairs)} | {bp} → {cp} ({cp - bp:+d}) | {sub_cell} | "
            f"{c_to - b_to:+d} | {c_er - b_er:+d} | {_fmt_pct_delta(b_in, c_in)} | {_fmt_pct_delta(b_out, c_out)} | "
            f"${b_usd:.3f} → ${c_usd:.3f} ({_fmt_pct_delta(b_usd, c_usd)}) | {med_cell} |"
        )
    lines.append("")

    lines.extend([
        "## Per-Task Matrix (base → curr)",
        "",
        "| Task | " + " | ".join(f"`{a}`" for a in common_agents) + " |",
        "| --- | " + " | ".join("---" for _ in common_agents) + " |",
    ])
    for t in common_tasks:
        cells = []
        for a in common_agents:
            b = base_map.get((t, a))
            c = curr_map.get((t, a))
            if not b or not c:
                cells.append("unpaired")
                continue
            def fmt_one(x: dict[str, Any]) -> str:
                rew = "-" if x["reward"] is None else f"{x['reward']:.2g}"
                sub = f"({x['sub_passed']}/{x['sub_total']})" if x["sub_total"] is not None else ""
                if x["is_setup_error"]:
                    return "ENV"
                if x["is_timeout"]:
                    return f"{rew}{sub} TO"
                return f"{rew}{sub}"
            mark = ""
            if b["reward"] != c["reward"] and None not in (b["reward"], c["reward"]):
                mark = " ↑" if c["reward"] > b["reward"] else " ↓"
            elif b["sub_passed"] is not None and c["sub_passed"] is not None and b["sub_total"] == c["sub_total"] and b["sub_passed"] != c["sub_passed"]:
                mark = f" ({c['sub_passed'] - b['sub_passed']:+d})"
            cells.append(f"{fmt_one(b)} → {fmt_one(c)}{mark}")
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
