"""Aggregate a Harbor job directory into durable, comparable JSON, Markdown, and offline HTML reports.

Preserves Harbor native rewards/exceptions verbatim, separates setup/env errors from model
failures (reporting both valid and full denominators), extracts sub-criteria pass counts,
aligns input tokens (includes cache), and computes a unified Magpie upper-bound cost estimate
(no cache discount assumed) when providers do not return cost_usd.
"""

from __future__ import annotations

import argparse
import html
import json
import re
import shutil
import subprocess
from collections import defaultdict
from datetime import datetime, timezone
from pathlib import Path
from statistics import median
from typing import Any

SCHEMA_VERSION = 1
INPUT_USD_PER_M = 0.15
OUTPUT_USD_PER_M = 0.60
PRICE_NOTE = "Magpie 2026-12-25 prompt=$0.15/1M output=$0.60/1M (no cache discount; upper bound)"


def _dur_sec(block: dict[str, Any] | None) -> float | None:
    if not block or not block.get("started_at") or not block.get("finished_at"):
        return None
    t0 = datetime.fromisoformat(str(block["started_at"]).replace("Z", "+00:00"))
    t1 = datetime.fromisoformat(str(block["finished_at"]).replace("Z", "+00:00"))
    return round((t1 - t0).total_seconds(), 2)


def _est_usd(n_input: int | None, n_output: int | None) -> float | None:
    if n_input is None or n_output is None:
        return None
    return round((n_input * INPUT_USD_PER_M + n_output * OUTPUT_USD_PER_M) / 1_000_000.0, 6)


def _classify_status(r: dict[str, Any]) -> str:
    exc = (r.get("exception_info") or {}).get("exception_type")
    meta = (r.get("agent_result") or {}).get("metadata") or {}
    if meta.get("cogentRunStatus"):
        return str(meta["cogentRunStatus"])
    if exc == "AgentTimeoutError":
        return "timeout"
    if exc:
        return f"error:{exc}"
    return "completed"


def _extract_subcriteria(trial_dir: Path) -> tuple[int | None, int | None]:
    rd = trial_dir / "verifier" / "reward-details.json"
    so = trial_dir / "verifier" / "test-stdout.txt"
    if rd.is_file():
        try:
            data = json.loads(rd.read_text(encoding="utf-8"))
            crit = ((data.get("reward") or {}).get("criteria")) or data.get("criteria") or []
            if isinstance(crit, list) and crit:
                passed = sum(1 for c in crit if c.get("value", 0) == 1.0 or c.get("raw") is True)
                return passed, len(crit)
        except Exception:
            pass
    if so.is_file():
        txt = so.read_text(encoding="utf-8", errors="ignore")
        m_crit = re.search(r'"criteria":\s*(\d+),\s*"passed":\s*(\d+)', txt)
        if m_crit:
            return int(m_crit.group(2)), int(m_crit.group(1))
        m_p = re.search(r"(\d+)\s+passed", txt)
        m_f = re.search(r"(\d+)\s+failed", txt)
        if m_p or m_f:
            p = int(m_p.group(1)) if m_p else 0
            f = int(m_f.group(1)) if m_f else 0
            return p, p + f
    return None, None


def _is_setup_error(r: dict[str, Any], exc: str | None) -> bool:
    if exc in ("AgentSetupTimeoutError", "RuntimeError"):
        return True
    if exc == "NonZeroAgentExitCodeError":
        msg = str((r.get("exception_info") or {}).get("exception_message") or "")
        if "Operation not permitted" in msg or "Permission denied" in msg:
            return True
    return False


def _git_sha(repo_root: Path) -> str:
    try:
        return subprocess.check_output(
            ["git", "-C", str(repo_root), "rev-parse", "--short=12", "HEAD"],
            text=True,
            stderr=subprocess.DEVNULL,
        ).strip()
    except Exception:
        return "unknown"


def _repo_rel(path: Path, repo_root: Path) -> str:
    try:
        return path.resolve().relative_to(repo_root.resolve()).as_posix()
    except ValueError:
        return path.as_posix()


def load_trials(job_dir: Path, repo_root: Path) -> list[dict[str, Any]]:
    rows: list[dict[str, Any]] = []
    for d in sorted(p for p in job_dir.iterdir() if p.is_dir()):
        rf = d / "result.json"
        if not rf.is_file():
            continue
        r = json.loads(rf.read_text(encoding="utf-8"))
        ai = r.get("agent_info") or {}
        ar = r.get("agent_result") or {}
        vr = r.get("verifier_result") or {}
        rewards = vr.get("rewards") or {}
        reward = rewards.get("reward")
        exc_info = r.get("exception_info") or {}
        exc = exc_info.get("exception_type")
        n_in = ar.get("n_input_tokens")
        n_cache = ar.get("n_cache_tokens")
        n_out = ar.get("n_output_tokens")
        task_name = str(r.get("task_name") or d.name).split("/")[-1]
        agent_name = str(ai.get("name") or "unknown")
        status = _classify_status(r)
        is_timeout = status == "timeout"
        is_setup_err = _is_setup_error(r, exc)
        meta = ar.get("metadata") or {}
        exec_sec = _dur_sec(r.get("agent_execution"))
        if meta.get("cogentElapsedMs") is not None:
            exec_sec = round(float(meta["cogentElapsedMs"]) / 1000.0, 2)
        sub_passed, sub_total = _extract_subcriteria(d)
        uncached = (n_in - (n_cache or 0)) if n_in is not None else None
        rows.append(
            {
                "trial_dir": d.name,
                "raw_trial_ref": _repo_rel(d, repo_root),
                "task": task_name,
                "task_checksum": r.get("task_checksum"),
                "agent": agent_name,
                "agent_version": ai.get("version"),
                "model": (ai.get("model_info") or {}).get("name"),
                "status": status,
                "is_timeout": is_timeout,
                "is_setup_error": is_setup_err,
                "reward": float(reward) if reward is not None else None,
                "reward_valid": r.get("reward_valid"),
                "sub_passed": sub_passed,
                "sub_total": sub_total,
                "exception": exc,
                "exception_summary": str(exc_info.get("exception_message") or "").splitlines()[0][:180] if exc else None,
                "verifier_mode": r.get("verifier_environment_mode"),
                "n_input_tokens": n_in,
                "n_cache_tokens": n_cache,
                "n_uncached_tokens": uncached,
                "n_output_tokens": n_out,
                "native_cost_usd": ar.get("cost_usd"),
                "est_upper_usd": _est_usd(n_in, n_out),
                "env_setup_sec": _dur_sec(r.get("environment_setup")),
                "agent_setup_sec": _dur_sec(r.get("agent_setup")),
                "agent_exec_sec": exec_sec,
                "verifier_sec": _dur_sec(r.get("verifier")),
                "cogent_auto_continue": meta.get("cogentAutoContinueCount"),
                "cogent_turns": meta.get("cogentBillingEventCount"),
                "cogent_missing_reasons": meta.get("cogentMissingReasons"),
                "cogent_leaked_markers": meta.get("cogentLeakedMarkers"),
            }
        )
    return rows


def build_snapshot(
    *,
    run_id: str,
    job_dir: Path,
    repo_root: Path,
    rows: list[dict[str, Any]],
    dataset: str,
    timeout_sec: int,
    budget_note: str,
    alignment_note: str,
    config_ref: str | None,
) -> dict[str, Any]:
    job_res = job_dir / "result.json"
    job_meta = json.loads(job_res.read_text(encoding="utf-8")) if job_res.is_file() else {}
    models = sorted({r["model"] for r in rows if r.get("model")})
    tasks = sorted({r["task"] for r in rows})
    agents = sorted({r["agent"] for r in rows})
    versions = {
        ag: sorted({r["agent_version"] for r in rows if r["agent"] == ag and r.get("agent_version")})
        for ag in agents
    }
    total_upper = round(sum(r["est_upper_usd"] or 0.0 for r in rows), 4)
    return {
        "schemaVersion": SCHEMA_VERSION,
        "runId": run_id,
        "archivedAt": datetime.now(timezone.utc).isoformat(),
        "gitSha": _git_sha(repo_root),
        "dataset": dataset,
        "jobDirRef": _repo_rel(job_dir, repo_root),
        "configRef": config_ref,
        "startedAt": job_meta.get("started_at"),
        "finishedAt": job_meta.get("finished_at"),
        "timeoutSec": timeout_sec,
        "models": models,
        "tasks": tasks,
        "agents": agents,
        "agentVersions": versions,
        "priceNote": PRICE_NOTE,
        "budgetNote": budget_note,
        "alignmentNote": alignment_note,
        "inputUsdPerM": INPUT_USD_PER_M,
        "outputUsdPerM": OUTPUT_USD_PER_M,
        "totalEstUpperUsd": total_upper,
        "trialCount": len(rows),
        "trials": rows,
    }


def _agent_stats(rows: list[dict[str, Any]]) -> list[dict[str, Any]]:
    by_agent: dict[str, list[dict[str, Any]]] = defaultdict(list)
    for r in rows:
        by_agent[r["agent"]].append(r)
    stats: list[dict[str, Any]] = []
    for ag in sorted(by_agent):
        items = by_agent[ag]
        valid_items = [x for x in items if not x["is_setup_error"]]
        n_all = len(items)
        n_valid = len(valid_items)
        passed = sum(1 for x in items if x["reward"] == 1.0 and x["reward_valid"] is not False)
        timeouts = sum(1 for x in items if x["is_timeout"])
        setup_err = sum(1 for x in items if x["is_setup_error"])
        other_err = sum(1 for x in items if x["exception"] and x["exception"] != "AgentTimeoutError" and not x["is_setup_error"])
        t_in = sum(x["n_input_tokens"] or 0 for x in items)
        t_cache = sum(x["n_cache_tokens"] or 0 for x in items)
        t_unc = t_in - t_cache
        t_out = sum(x["n_output_tokens"] or 0 for x in items)
        hit = (100.0 * t_cache / t_in) if t_in else 0.0
        missing_tok = sum(1 for x in items if x["n_input_tokens"] is None)
        est = sum(x["est_upper_usd"] or 0.0 for x in items)
        sub_p = sum(x["sub_passed"] for x in valid_items if x["sub_passed"] is not None and x["sub_total"] is not None)
        sub_t = sum(x["sub_total"] for x in valid_items if x["sub_passed"] is not None and x["sub_total"] is not None)
        setups = [x["agent_setup_sec"] for x in items if x["agent_setup_sec"] is not None]
        execs = [x["agent_exec_sec"] for x in valid_items if x["agent_exec_sec"] is not None]
        stats.append(
            {
                "agent": ag,
                "version": items[0].get("agent_version") or "?",
                "n_all": n_all,
                "n_valid": n_valid,
                "passed": passed,
                "valid_rate": (passed / n_valid) if n_valid else None,
                "all_rate": (passed / n_all) if n_all else None,
                "timeouts": timeouts,
                "setup_err": setup_err,
                "other_err": other_err,
                "t_in": t_in,
                "t_cache": t_cache,
                "t_unc": t_unc,
                "cache_hit_pct": hit,
                "t_out": t_out,
                "missing_tok": missing_tok,
                "est_upper_usd": est,
                "sub_passed": sub_p,
                "sub_total": sub_t,
                "med_setup": median(setups) if setups else None,
                "med_exec": median(execs) if execs else None,
            }
        )
    return stats


def render_markdown(snap: dict[str, Any]) -> str:
    rows = snap["trials"]
    stats = _agent_stats(rows)
    lines: list[str] = [
        f"# Benchmark Archive: `{snap['runId']}`",
        "",
        f"- **Git SHA**: `{snap['gitSha']}` · **Dataset**: `{snap['dataset']}` · **Timeout**: `{snap['timeoutSec']}s`",
        f"- **Models**: {', '.join(f'`{m}`' for m in snap['models'])} · **Trials**: **{len(rows)}** · **Est. Upper Total**: **`${snap['totalEstUpperUsd']:.4f}`**",
        f"- **Pricing**: {snap['priceNote']}",
        f"- **Budget note**: {snap['budgetNote']}",
        f"- **Alignment note**: {snap['alignmentNote']}",
        f"- **Raw evidence (local)**: `{snap['jobDirRef']}`",
        "",
        "## Agent Summary",
        "",
        "| Agent | Version | Valid Pass | Full Pass | Sub-Criteria | Timeouts | Setup Err | Total Input (incl. cache) | Uncached | Cache Hit | Output | Est. Upper USD | Med Setup (s) | Med Exec (s) |",
        "| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |",
    ]
    for s in stats:
        vr = f"{s['passed']}/{s['n_valid']} ({100*s['valid_rate']:.1f}%)" if s["valid_rate"] is not None else "-"
        ar = f"{s['passed']}/{s['n_all']} ({100*s['all_rate']:.1f}%)" if s["all_rate"] is not None else "-"
        sub = f"{s['sub_passed']}/{s['sub_total']}" if s["sub_total"] else "-"
        est = f"${s['est_upper_usd']:.4f}" + ("*" if s["missing_tok"] else "")
        ms = f"{s['med_setup']:.1f}" if s["med_setup"] is not None else "-"
        me = f"{s['med_exec']:.1f}" if s["med_exec"] is not None else "-"
        lines.append(
            f"| `{s['agent']}` | `{s['version']}` | **{vr}** | {ar} | {sub} | {s['timeouts']} | {s['setup_err']} | {s['t_in']:,} | {s['t_unc']:,} | {s['cache_hit_pct']:.1f}% | {s['t_out']:,} | {est} | {ms} | {me} |"
        )
    lines.append("")
    if any(r["n_input_tokens"] is None for r in rows):
        lines.append("> `*` Some trials missed token usage (setup/env errors); totals are lower bounds.")
        lines.append("")

    agents = snap["agents"]
    tasks = snap["tasks"]
    by_key = {(r["task"], r["agent"]): r for r in rows}
    lines.extend(["## Per-Task Matrix", ""])
    lines.append("| Task | " + " | ".join(f"`{a}`" for a in agents) + " |")
    lines.append("| --- | " + " | ".join("---" for _ in agents) + " |")
    for t in tasks:
        cells = []
        for a in agents:
            r = by_key.get((t, a))
            if not r:
                cells.append("missing")
                continue
            rew = "-" if r["reward"] is None else f"{r['reward']:.2g}"
            st = "ENV" if r["is_setup_error"] else ("TO" if r["is_timeout"] else ("OK" if r["status"] == "completed" else r["status"]))
            sub = f" {r['sub_passed']}/{r['sub_total']}" if r["sub_total"] is not None else ""
            ex = f"{r['agent_exec_sec']:.0f}s" if r["agent_exec_sec"] is not None else "?"
            cost = f"${r['est_upper_usd']:.3f}" if r["est_upper_usd"] is not None else "?"
            cells.append(f"**{rew}** ({st}{sub}, {ex}, {cost})")
        lines.append(f"| `{t}` | " + " | ".join(cells) + " |")
    lines.append("")
    return "\n".join(lines)


def render_html(snap: dict[str, Any]) -> str:
    esc = html.escape
    stats = _agent_stats(snap["trials"])
    max_in = max((s["t_in"] for s in stats), default=1) or 1
    max_cost = max((s["est_upper_usd"] for s in stats), default=1.0) or 1.0
    agents = snap["agents"]
    by_key = {(r["task"], r["agent"]): r for r in snap["trials"]}

    def bar(pct: float, color: str) -> str:
        w = max(0.0, min(100.0, pct))
        return f'<div class="bar-bg"><div class="bar-fg" style="width:{w:.1f}%;background:{color}"></div></div>'

    summary_rows = []
    for s in stats:
        vr_pct = (100.0 * s["valid_rate"]) if s["valid_rate"] is not None else 0.0
        sub_pct = (100.0 * s["sub_passed"] / s["sub_total"]) if s["sub_total"] else 0.0
        med_setup_str = f"{s['med_setup']:.1f}s" if s["med_setup"] is not None else "-"
        med_exec_str = f"{s['med_exec']:.1f}s" if s["med_exec"] is not None else "-"
        summary_rows.append(
            f"<tr>"
            f"<td><code>{esc(s['agent'])}</code><div class='sub'>{esc(str(s['version']))}</div></td>"
            f"<td><strong>{s['passed']}/{s['n_valid']}</strong> ({vr_pct:.1f}%){bar(vr_pct, '#16a34a')}<div class='sub'>全分母 {s['passed']}/{s['n_all']}</div></td>"
            f"<td>{s['sub_passed']}/{s['sub_total']} ({sub_pct:.1f}%){bar(sub_pct, '#2563eb')}</td>"
            f"<td>{s['timeouts']} / {s['setup_err']}</td>"
            f"<td>{s['t_in']:,}{bar(100*s['t_in']/max_in, '#7c3aed')}<div class='sub'>未缓存 {s['t_unc']:,} · 命中 {s['cache_hit_pct']:.1f}%</div></td>"
            f"<td>${s['est_upper_usd']:.4f}{'*' if s['missing_tok'] else ''}{bar(100*s['est_upper_usd']/max_cost, '#ea580c')}</td>"
            f"<td>{med_setup_str}</td>"
            f"<td>{med_exec_str}</td>"
            f"</tr>"
        )

    matrix_rows = []
    for t in snap["tasks"]:
        tds = [f"<td><code>{esc(t)}</code></td>"]
        for a in agents:
            r = by_key.get((t, a))
            if not r:
                tds.append("<td class='cell-miss'>missing</td>")
                continue
            cls = "cell-pass" if r["reward"] == 1.0 else ("cell-env" if r["is_setup_error"] else ("cell-to" if r["is_timeout"] else "cell-fail"))
            rew = "-" if r["reward"] is None else f"{r['reward']:.2g}"
            st = "ENV" if r["is_setup_error"] else ("TO" if r["is_timeout"] else "OK")
            sub = f"{r['sub_passed']}/{r['sub_total']}" if r["sub_total"] is not None else "-"
            ex = f"{r['agent_exec_sec']:.0f}s" if r["agent_exec_sec"] is not None else "?"
            cost = f"${r['est_upper_usd']:.3f}" if r["est_upper_usd"] is not None else "?"
            title = esc(r.get("exception_summary") or r["status"])
            tds.append(
                f"<td class='{cls}' title='{title}' data-agent='{esc(a)}'>"
                f"<strong>{rew}</strong> <span class='tag'>{st}</span>"
                f"<div class='sub'>子项 {sub} · {ex} · {cost}</div></td>"
            )
        matrix_rows.append("<tr>" + "".join(tds) + "</tr>")

    return f"""<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1" />
<title>Cogent Evals · {esc(snap['runId'])}</title>
<style>
  :root {{ color-scheme: light dark; font-family: system-ui, -apple-system, "Segoe UI", sans-serif; }}
  body {{ margin: 0; padding: 24px; max-width: 1280px; margin-inline: auto; background: #f8fafc; color: #0f172a; line-height: 1.45; }}
  @media (prefers-color-scheme: dark) {{
    body {{ background: #0f172a; color: #e2e8f0; }}
    .card {{ background: #1e293b !important; border-color: #334155 !important; }}
    th {{ background: #0f172a !important; }}
    td, th {{ border-color: #334155 !important; }}
    .cell-pass {{ background: #14532d !important; color: #dcfce7; }}
    .cell-to {{ background: #78350f !important; color: #fef3c7; }}
    .cell-env {{ background: #334155 !important; color: #e2e8f0; }}
    .cell-fail {{ background: #450a0a !important; color: #fee2e2; }}
  }}
  h1 {{ margin: 0 0 8px; font-size: 22px; }}
  .meta {{ font-size: 13px; color: #64748b; margin-bottom: 18px; }}
  .card {{ background: #fff; border: 1px solid #e2e8f0; border-radius: 10px; padding: 16px; margin-bottom: 18px; overflow-x: auto; }}
  h2 {{ margin: 0 0 12px; font-size: 16px; }}
  table {{ width: 100%; border-collapse: collapse; font-size: 13px; }}
  th, td {{ border: 1px solid #e2e8f0; padding: 8px 10px; text-align: left; vertical-align: top; }}
  th {{ background: #f1f5f9; font-weight: 600; white-space: nowrap; }}
  .sub {{ font-size: 11px; color: #64748b; margin-top: 2px; }}
  .bar-bg {{ height: 6px; background: #cbd5e155; border-radius: 99px; overflow: hidden; margin-top: 4px; }}
  .bar-fg {{ height: 100%; border-radius: 99px; }}
  .cell-pass {{ background: #dcfce7; }}
  .cell-fail {{ background: #fee2e2; }}
  .cell-to {{ background: #fef3c7; }}
  .cell-env {{ background: #e2e8f0; }}
  .tag {{ font-size: 11px; padding: 1px 5px; border-radius: 4px; border: 1px solid #0002; }}
  .notes {{ font-size: 12px; color: #475569; margin: 0; padding-left: 18px; }}
  input[type=search] {{ padding: 6px 10px; border: 1px solid #cbd5e1; border-radius: 6px; width: 260px; margin-bottom: 10px; background: transparent; color: inherit; }}
</style>
</head>
<body>
  <h1>Cogent Evals 离线报告 · <code>{esc(snap['runId'])}</code></h1>
  <div class="meta">
    Git <code>{esc(snap['gitSha'])}</code> · 数据集 <code>{esc(snap['dataset'])}</code> · 模型 <code>{esc(', '.join(snap['models']))}</code> · 超时 <code>{snap['timeoutSec']}s</code> · 试验 <strong>{snap['trialCount']}</strong> · 估价上界 <strong>${snap['totalEstUpperUsd']:.4f}</strong>
  </div>
  <div class="card">
    <h2>口径与限制</h2>
    <ul class="notes">
      <li>{esc(snap['priceNote'])}</li>
      <li>{esc(snap['budgetNote'])}</li>
      <li>{esc(snap['alignmentNote'])}</li>
      <li>原始轨迹留存在本机：<code>{esc(snap['jobDirRef'])}</code>（未入 Git）。</li>
    </ul>
  </div>
  <div class="card">
    <h2>四组总览（含有效分母 / 全分母 / 子项得分）</h2>
    <table>
      <thead><tr><th>Agent</th><th>有效通过率</th><th>子项汇总</th><th>超时 / 环境错</th><th>总输入（含缓存）</th><th>估价上界</th><th>中位安装</th><th>中位执行</th></tr></thead>
      <tbody>{''.join(summary_rows)}</tbody>
    </table>
  </div>
  <div class="card">
    <h2>逐题矩阵（绿色=通过，红色=未通过，黄色=超时，灰色=环境/安装错误）</h2>
    <input id="q" type="search" placeholder="过滤题名..." />
    <table id="matrix">
      <thead><tr><th>Task</th>{''.join(f'<th><code>{esc(a)}</code></th>' for a in agents)}</tr></thead>
      <tbody>{''.join(matrix_rows)}</tbody>
    </table>
  </div>
  <script>
    const q = document.getElementById('q');
    q.addEventListener('input', () => {{
      const s = q.value.trim().toLowerCase();
      for (const tr of document.querySelectorAll('#matrix tbody tr')) {{
        tr.style.display = !s || tr.cells[0].textContent.toLowerCase().includes(s) ? '' : 'none';
      }}
    }});
  </script>
</body>
</html>
"""


def main() -> None:
    repo_root = Path(__file__).resolve().parents[2]
    ap = argparse.ArgumentParser()
    ap.add_argument("job_dir", type=Path)
    ap.add_argument("--out-dir", type=Path, default=None)
    ap.add_argument("--archive", type=str, default=None, help="Save lightweight Git-trackable archive under evals/reports/<run-id>/.")
    ap.add_argument("--config-path", type=Path, default=None, help="Optional YAML config file to freeze alongside the archive.")
    ap.add_argument("--dataset", type=str, default="terminal-bench/terminal-bench-cpu-only")
    ap.add_argument("--timeout-sec", type=int, default=900)
    ap.add_argument(
        "--budget-note",
        type=str,
        default="Uniform 900s agent execution cap (not comparable to TB 4.1 official 28800s leaderboard).",
    )
    ap.add_argument(
        "--alignment-note",
        type=str,
        default="Harbor built-in zcode adapter does not expose reasoning_effort (model default); cogent, pi, and deepseek-harness pass off.",
    )
    args = ap.parse_args()

    job_dir = args.job_dir.resolve()
    out_dir = (args.out_dir or job_dir).resolve()
    out_dir.mkdir(parents=True, exist_ok=True)
    rows = load_trials(job_dir, repo_root)
    run_id = args.archive or job_dir.name
    config_ref = _repo_rel(args.config_path, repo_root) if args.config_path else None
    snap = build_snapshot(
        run_id=run_id,
        job_dir=job_dir,
        repo_root=repo_root,
        rows=rows,
        dataset=args.dataset,
        timeout_sec=args.timeout_sec,
        budget_note=args.budget_note,
        alignment_note=args.alignment_note,
        config_ref=config_ref,
    )
    md = render_markdown(snap)
    html_text = render_html(snap)

    (out_dir / "summary.json").write_text(json.dumps(rows, indent=2, ensure_ascii=False), encoding="utf-8")
    (out_dir / "summary.md").write_text(md, encoding="utf-8")

    if args.archive:
        arch_dir = repo_root / "evals" / "reports" / args.archive
        arch_dir.mkdir(parents=True, exist_ok=True)
        if args.config_path and args.config_path.is_file():
            shutil.copy2(args.config_path, arch_dir / "config.yaml")
            snap["configRef"] = _repo_rel(arch_dir / "config.yaml", repo_root)
        (arch_dir / "runs.json").write_text(json.dumps(snap, indent=2, ensure_ascii=False), encoding="utf-8")
        (arch_dir / "summary.md").write_text(md, encoding="utf-8")
        (arch_dir / "dashboard.html").write_text(html_text, encoding="utf-8")
        print(f"Archived to {arch_dir}")
        print()

    print(md)


if __name__ == "__main__":
    main()
