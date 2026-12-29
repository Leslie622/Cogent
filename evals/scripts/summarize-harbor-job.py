"""Aggregate a Harbor job directory into durable, comparable JSON, Markdown, and offline HTML reports.

Fixes implemented per M1 reliability plan (Gate C):
- Recursively extracts sub-criteria from both ``reward.criteria`` and grouped
  ``reward.components[].detail.criteria``.
- Tracks unique ``trial_id`` and deduplicates repeated submissions without double-counting.
- Distinguishes setup/env errors, runtime errors, invalid rewards, and valid timeouts
  using phase timestamps + message evidence (never classifying all RuntimeErrors as setup).
- Reports token/cost coverage honestly; never treats missing tokens as zero or computes
  savings percentages from incomplete/unknown usage.
- Refuses to silently overwrite an existing ``evals/reports/<run-id>/`` archive.
"""

from __future__ import annotations

import argparse
import html
import json
import re
import shutil
import subprocess
from collections import Counter, defaultdict
from datetime import datetime, timezone
from pathlib import Path
from statistics import median
from typing import Any

from harbor_evidence import (
    TIME_LIMIT_NOTICE_PREFIX,
    classify_pi_error_name,
    effective_task_instruction,
    effective_error_kind,
    inspect_pi_terminal_error,
    normalize_model_id,
    pi_session_has_metered_usage,
    task_instruction_sha256,
    trace_usage,
    verify_execution_count,
    verify_time_limit_instructions,
    verify_trial_evidence,
)

SCHEMA_VERSION = 2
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


def extract_subcriteria_from_data(data: Any) -> tuple[int | None, int | None]:
    """Extract (passed, total) from flat or grouped Harbor reward-details JSON."""
    if not isinstance(data, dict):
        return None, None
    reward = data.get("reward") if isinstance(data.get("reward"), dict) else data
    crit = reward.get("criteria")
    if isinstance(crit, list) and crit:
        passed = sum(1 for c in crit if isinstance(c, dict) and (c.get("value", 0) == 1.0 or c.get("raw") is True))
        return passed, len(crit)
    components = reward.get("components")
    if isinstance(components, list) and components:
        total_p = 0
        total_c = 0
        for comp in components:
            if not isinstance(comp, dict):
                continue
            detail = comp.get("detail")
            if isinstance(detail, dict) and isinstance(detail.get("criteria"), list):
                items = detail["criteria"]
                total_c += len(items)
                total_p += sum(
                    1 for c in items if isinstance(c, dict) and (c.get("value", 0) == 1.0 or c.get("raw") is True)
                )
        if total_c > 0:
            return total_p, total_c
    return None, None


def _extract_subcriteria(trial_dir: Path) -> tuple[int | None, int | None]:
    rd = trial_dir / "verifier" / "reward-details.json"
    ctrf = trial_dir / "verifier" / "ctrf.json"
    so = trial_dir / "verifier" / "test-stdout.txt"
    if rd.is_file():
        try:
            data = json.loads(rd.read_text(encoding="utf-8"))
            p, t = extract_subcriteria_from_data(data)
            if t is not None:
                return p, t
        except Exception:
            pass
    if ctrf.is_file():
        try:
            cdata = json.loads(ctrf.read_text(encoding="utf-8"))
            results = cdata.get("results") if isinstance(cdata, dict) else None
            if isinstance(results, dict):
                summary = results.get("summary")
                if isinstance(summary, dict):
                    tot = summary.get("tests")
                    pas = summary.get("passed")
                    if isinstance(tot, int) and tot > 0 and isinstance(pas, int) and 0 <= pas <= tot:
                        return pas, tot
                tests = results.get("tests")
                if isinstance(tests, list) and tests:
                    pas = sum(1 for item in tests if isinstance(item, dict) and item.get("status") == "passed")
                    return pas, len(tests)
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


def classify_error_kind(r: dict[str, Any]) -> str:
    """Return one of: none | timeout | setup_error | runtime_error | invalid_reward."""
    exc_info = r.get("exception_info") or {}
    exc = exc_info.get("exception_type")
    meta = (r.get("agent_result") or {}).get("metadata") or {}
    exec_block = r.get("agent_execution") or {}
    exec_started = bool(exec_block.get("started_at"))
    msg = str(exc_info.get("exception_message") or "")
    n_in = (r.get("agent_result") or {}).get("n_input_tokens")
    # Setup failures never reach agent execution or verifier; Harbor marks
    # reward_valid=False with reward=None, which must stay setup_error (not invalid_reward).
    if exc == "AgentSetupTimeoutError":
        return "setup_error"
    if exc is not None and not exec_started and exc != "AgentTimeoutError":
        return "setup_error"
    if exc == "NonZeroAgentExitCodeError" and n_in in (None, 0) and (
        "Operation not permitted" in msg or "Permission denied" in msg
    ):
        return "setup_error"
    if r.get("reward_valid") is False:
        return "invalid_reward"
    if meta.get("cogentRunStatus") == "timeout" or exc == "AgentTimeoutError":
        return "timeout"
    if meta.get("cogentRunStatus") in ("driver_error", "aborted", "ask_skip_limit"):
        return "runtime_error"
    if exc is not None:
        return "runtime_error"
    return "none"


def _extract_reasoning_tokens(trial_dir: Path, agent_name: str, meta: dict[str, Any]) -> int | None:
    """Return total reasoning tokens when explicitly reported for EVERY metered turn, else None.

    Reads directly from the raw client trace truth source (``harbor_evidence.trace_usage``)
    so absent reasoning fields are never coerced to 0 (e.g. Harbor's Pi ATIF
    ``final_metrics.extra.reasoning_tokens`` defaults missing values to 0).
    """
    if agent_name in ("cogent", "pi", "zcode", "deepseek-harness"):
        try:
            return trace_usage(trial_dir, agent_name).get("n_reasoning_tokens")
        except (OSError, KeyError, TypeError, ValueError):
            pass
    if agent_name == "cogent":
        if meta.get("cogentReasoningTokens") is not None:
            return int(meta["cogentReasoningTokens"])
        ev_path = trial_dir / "agent" / "cogent-evidence" / "evidence.json"
        if ev_path.is_file():
            try:
                ev = json.loads(ev_path.read_text(encoding="utf-8"))
                events = [e for e in (ev.get("billingEvents") or []) if isinstance(e, dict)]
                vals = [int(e["reasoningTokens"]) for e in events if e.get("reasoningTokens") is not None]
                if events and len(vals) == len(events):
                    return sum(vals)
            except Exception:
                pass
        return None
    if agent_name == "zcode":
        if meta.get("zcodeReasoningTokens") is not None:
            return int(meta["zcodeReasoningTokens"])
        return None
    return None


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


def _proxy_reconcile_by_trial(proxy_reconcile: dict[str, Any] | None) -> dict[str, dict[str, Any]]:
    if not proxy_reconcile:
        return {}
    if proxy_reconcile.get("ok") is not True:
        raise ValueError("proxy-reconcile JSON reports ok != true")
    by_trial: dict[str, dict[str, Any]] = {}
    for item in proxy_reconcile.get("trials") or []:
        if isinstance(item, dict) and item.get("trial_dir"):
            by_trial[str(item["trial_dir"])] = item
    return by_trial


def _apply_proxy_completeness(
    rows: list[dict[str, Any]], proxy_reconcile: dict[str, Any] | None
) -> None:
    by_trial = _proxy_reconcile_by_trial(proxy_reconcile)
    if not by_trial:
        return
    for row in rows:
        if row.get("is_regrade"):
            continue
        rec = by_trial.get(row["trial_dir"])
        if rec is None:
            raise ValueError(f"proxy-reconcile missing trial entry for {row['trial_dir']}")
        aborted = int(rec.get("proxy_timeout_aborted") or 0)
        unflushed = int(rec.get("proxy_post_timeout_unflushed") or 0)
        failed = int(rec.get("proxy_failed_or_incomplete") or 0)
        if "usage_complete" in rec:
            complete = bool(rec["usage_complete"])
        else:
            complete = (aborted == 0 and unflushed == 0 and failed == 0)
        row["usage_complete"] = complete
        row["proxy_timeout_aborted"] = aborted
        row["proxy_post_timeout_unflushed"] = unflushed
        row["proxy_post_timeout_usage"] = rec.get("proxy_post_timeout_usage")


def load_trials(
    job_dir: Path,
    repo_root: Path,
    *,
    proxy_reconcile: dict[str, Any] | None = None,
) -> tuple[list[dict[str, Any]], int]:
    """Load trials deduplicated by unique trial_id. Returns (rows, duplicate_count)."""
    rows: list[dict[str, Any]] = []
    seen_ids: set[str] = set()
    duplicates = 0
    for d in sorted(p for p in job_dir.iterdir() if p.is_dir()):
        rf = d / "result.json"
        if not rf.is_file():
            continue
        r = json.loads(rf.read_text(encoding="utf-8"))
        trial_id = str(r.get("id") or d.name)
        if trial_id in seen_ids:
            duplicates += 1
            continue
        seen_ids.add(trial_id)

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
        meta = ar.get("metadata") or {}
        err_kind = classify_error_kind(r)
        reward_valid = r.get("reward_valid")
        exc_summary = str(exc_info.get("exception_message") or "").splitlines()[0][:180] if exc else None

        # Detect silent Pi upstream stream failures (pi exited 0 after auto_retry_end(success=false)
        # / stopReason="error") and clear zero-token placeholders when zero metered calls completed.
        if agent_name == "pi":
            agent_dir = d / "agent"
            if exc is None:
                pi_err = inspect_pi_terminal_error(agent_dir)
                if pi_err is not None:
                    exc = classify_pi_error_name(pi_err)
                    status = f"error:{exc}"
                    exc_summary = pi_err.splitlines()[0][:180]
                    reward_valid = False
                    err_kind = "invalid_reward"
            if (
                pi_session_has_metered_usage(agent_dir) is False
                and n_in in (None, 0)
                and n_cache in (None, 0)
                and n_out in (None, 0)
            ):
                n_in = None
                n_cache = None
                n_out = None

        is_timeout = bool(meta.get("cogentRunStatus") == "timeout" or exc == "AgentTimeoutError")
        is_setup_err = err_kind == "setup_error"
        exec_sec = _dur_sec(r.get("agent_execution"))
        if meta.get("cogentElapsedMs") is not None:
            exec_sec = round(float(meta["cogentElapsedMs"]) / 1000.0, 2)
        sub_passed, sub_total = _extract_subcriteria(d)
        n_reasoning = _extract_reasoning_tokens(d, agent_name, meta)
        uncached = (n_in - (n_cache or 0)) if (n_in is not None and n_cache is not None) else None
        native_cost = ar.get("cost_usd") if (n_in is not None or n_out is not None) else None
        est_upper = _est_usd(n_in, n_out)
        pricing_status = "reported" if native_cost is not None else ("estimated" if est_upper is not None else "unknown")

        disk_cfg: dict[str, Any] = {}
        if (d / "config.json").is_file():
            try:
                disk_cfg = json.loads((d / "config.json").read_text(encoding="utf-8"))
            except Exception:
                disk_cfg = {}
        cfg = r.get("config") or disk_cfg
        cfg_agent = (cfg.get("agent") or {})
        cfg_kwargs = cfg_agent.get("kwargs") or {}
        req_effort = cfg_kwargs.get("reasoning_effort")
        if req_effort is None:
            req_effort = ((disk_cfg.get("agent") or {}).get("kwargs") or {}).get("reasoning_effort")
        source_trial = cfg.get("source_trial")
        is_regrade = isinstance(source_trial, dict) and source_trial.get("action") == "regrade"
        source_trial_id = str(source_trial["trial_id"]) if is_regrade and source_trial.get("trial_id") else None
        source_trial_path = str(source_trial["path"]) if is_regrade and source_trial.get("path") else None
        recovered = bool(meta.get("recoveredAfterHostCancel"))
        recovery_note = meta.get("recoveryNote") if recovered else None

        rows.append(
            {
                "trial_id": trial_id,
                "trial_dir": d.name,
                "raw_trial_ref": _repo_rel(d, repo_root),
                "task": task_name,
                "task_checksum": r.get("task_checksum"),
                "agent": agent_name,
                "agent_version": ai.get("version"),
                "model": (ai.get("model_info") or {}).get("name"),
                "requested_reasoning_effort": req_effort,
                "status": status,
                "error_kind": err_kind,
                "is_timeout": is_timeout,
                "is_setup_error": is_setup_err,
                "reward": float(reward) if reward is not None else None,
                "reward_valid": reward_valid,
                "sub_passed": sub_passed,
                "sub_total": sub_total,
                "exception": exc,
                "exception_summary": exc_summary,
                "verifier_mode": r.get("verifier_environment_mode"),
                "recovered_after_host_cancel": recovered,
                "recovery_note": recovery_note,
                "is_regrade": is_regrade,
                "product_executed": not is_regrade,
                "source_trial_id": source_trial_id,
                "source_trial_path": source_trial_path,
                "n_input_tokens": n_in,
                "n_cache_tokens": n_cache,
                "n_uncached_tokens": uncached,
                "n_output_tokens": n_out,
                "n_reasoning_tokens": n_reasoning,
                "native_cost_usd": native_cost,
                "est_upper_usd": est_upper,
                "pricing_status": pricing_status,
                "env_setup_sec": _dur_sec(r.get("environment_setup")),
                "agent_setup_sec": _dur_sec(r.get("agent_setup")),
                "agent_exec_sec": exec_sec,
                "verifier_sec": _dur_sec(r.get("verifier")),
                "retry_of": source_trial,
                "cogent_auto_continue": meta.get("cogentAutoContinueCount"),
                "cogent_turns": meta.get("cogentBillingEventCount"),
                "cogent_missing_reasons": meta.get("cogentMissingReasons"),
                "cogent_leaked_markers": meta.get("cogentLeakedMarkers"),
            }
        )
    _apply_proxy_completeness(rows, proxy_reconcile)
    return rows, duplicates


def build_snapshot(
    *,
    run_id: str,
    job_dir: Path,
    repo_root: Path,
    rows: list[dict[str, Any]],
    duplicate_count: int,
    dataset: str,
    timeout_sec: int,
    reasoning_effort: str,
    budget_note: str,
    alignment_note: str,
    config_ref: str | None,
    rescore_of: str | None = None,
    grader_version: str = "harbor-native-v2",
    proxy_reconcile_ref: str | None = None,
    instruction_sha256: str | None = None,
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
    exec_rows = [r for r in rows if not r.get("is_regrade")]
    regrade_count = sum(1 for r in rows if r.get("is_regrade"))
    known_upper = round(sum(r["est_upper_usd"] for r in exec_rows if r.get("est_upper_usd") is not None), 4)
    missing_cost = sum(1 for r in exec_rows if r.get("est_upper_usd") is None and r.get("native_cost_usd") is None)
    recovered_count = sum(1 for r in exec_rows if r.get("recovered_after_host_cancel"))
    job_stats = job_meta.get("stats") or {}
    job_stats_warning: str | None = None
    if job_meta:
        n_comp = job_stats.get("n_completed_trials")
        n_run = job_stats.get("n_running_trials")
        if (n_comp is not None and n_comp != len(rows)) or (n_run not in (None, 0)):
            job_stats_warning = (
                f"Harbor job result.json stale: n_completed_trials={n_comp}, n_running_trials={n_run}, "
                f"finished_at={job_meta.get('finished_at')} (on-disk trial result.json count={len(rows)})"
            )
    snap: dict[str, Any] = {
        "schemaVersion": SCHEMA_VERSION,
        "runId": run_id,
        "graderVersion": grader_version,
        "rescoreOf": rescore_of,
        "archivedAt": datetime.now(timezone.utc).isoformat(),
        "runtimeGitSha": next(
            (str(r["agent_version"]).split("-")[0] for r in rows if r["agent"] == "cogent" and r.get("agent_version")),
            "unknown",
        ),
        "archiverGitSha": _git_sha(repo_root),
        "dataset": dataset,
        "jobDirRef": _repo_rel(job_dir, repo_root),
        "configRef": config_ref,
        "startedAt": job_meta.get("started_at"),
        "finishedAt": job_meta.get("finished_at"),
        "timeoutSec": timeout_sec,
        "reasoningEffort": reasoning_effort,
        "models": models,
        "tasks": tasks,
        "agents": agents,
        "agentVersions": versions,
        "priceNote": PRICE_NOTE,
        "budgetNote": budget_note,
        "alignmentNote": alignment_note,
        "inputUsdPerM": INPUT_USD_PER_M,
        "outputUsdPerM": OUTPUT_USD_PER_M,
        "knownEstUpperUsd": known_upper,
        "missingCostCount": missing_cost,
        "duplicateCount": duplicate_count,
        "regradeCount": regrade_count,
        "recoveredCount": recovered_count,
        "jobStatsWarning": job_stats_warning,
        "trialCount": len(rows),
        "trials": rows,
    }
    if instruction_sha256:
        snap["taskInstructionSha256"] = instruction_sha256
    if any("usage_complete" in r for r in exec_rows):
        snap["usageCompleteCount"] = sum(1 for r in exec_rows if r.get("usage_complete") is True)
        snap["usageIncompleteCount"] = sum(1 for r in exec_rows if r.get("usage_complete") is False)
        snap["proxyTimeoutAbortedCount"] = sum(int(r.get("proxy_timeout_aborted") or 0) for r in exec_rows)
        snap["proxyPostTimeoutUnflushedCount"] = sum(
            int(r.get("proxy_post_timeout_unflushed") or 0) for r in exec_rows
        )
        if proxy_reconcile_ref is not None:
            snap["proxyReconcileRef"] = proxy_reconcile_ref
    return snap


def _agent_stats(rows: list[dict[str, Any]]) -> list[dict[str, Any]]:
    by_agent: dict[str, list[dict[str, Any]]] = defaultdict(list)
    for r in rows:
        by_agent[r["agent"]].append(r)
    stats: list[dict[str, Any]] = []
    for ag in sorted(by_agent):
        all_items = by_agent[ag]
        regrade_items = [x for x in all_items if x.get("is_regrade")]
        # Regrade rows copy original trial token counts and create new UUIDs; exclude them
        # from execution counts, token sums, cost sums, and timing medians to avoid double-counting.
        items = [x for x in all_items if not x.get("is_regrade")]
        valid_items = [
            x
            for x in items
            if effective_error_kind(x) in ("none", "timeout")
        ]
        n_all = len(items)
        n_valid = len(valid_items)
        passed = sum(1 for x in valid_items if x["reward"] == 1.0)
        timeouts = sum(1 for x in items if x.get("is_timeout"))
        setup_err = sum(1 for x in items if effective_error_kind(x) == "setup_error")
        runtime_err = sum(1 for x in items if effective_error_kind(x) == "runtime_error")
        invalid_rew = sum(1 for x in items if effective_error_kind(x) == "invalid_reward")

        tok_items = [x for x in items if x.get("n_input_tokens") is not None and x.get("n_output_tokens") is not None]
        tok_missing = n_all - len(tok_items)
        usage_incomplete_n = sum(1 for x in items if x.get("usage_complete") is False)
        usage_complete_n = sum(1 for x in tok_items if x.get("usage_complete") is not False)
        t_in = sum(x["n_input_tokens"] for x in tok_items) if tok_items else None
        t_cache = sum(x["n_cache_tokens"] or 0 for x in tok_items) if tok_items else None
        t_unc = (t_in - t_cache) if (t_in is not None and t_cache is not None) else None
        t_out = sum(x["n_output_tokens"] for x in tok_items) if tok_items else None
        hit = (100.0 * t_cache / t_in) if (t_in and t_cache is not None) else None
        rt_items = [x for x in items if x.get("n_reasoning_tokens") is not None]
        t_rt = sum(int(x["n_reasoning_tokens"]) for x in rt_items) if rt_items else None
        rec_n = sum(1 for x in items if x.get("recovered_after_host_cancel"))

        cost_items = [x for x in items if x.get("est_upper_usd") is not None]
        est_known = sum(x["est_upper_usd"] for x in cost_items) if cost_items else None
        est_missing = n_all - len(cost_items)

        sub_items = [x for x in valid_items if x.get("sub_passed") is not None and x.get("sub_total") is not None]
        sub_p = sum(x["sub_passed"] for x in sub_items)
        sub_t = sum(x["sub_total"] for x in sub_items)
        setups = [x["agent_setup_sec"] for x in items if x.get("agent_setup_sec") is not None]
        execs = [x["agent_exec_sec"] for x in valid_items if x.get("agent_exec_sec") is not None]
        stats.append(
            {
                "agent": ag,
                "version": (items[0] if items else all_items[0]).get("agent_version") or "?",
                "n_all": n_all,
                "n_valid": n_valid,
                "regrade_count": len(regrade_items),
                "inherited_regrade_t_in": sum(int(x["n_input_tokens"]) for x in regrade_items if x.get("n_input_tokens") is not None) if regrade_items else None,
                "passed": passed,
                "valid_rate": (passed / n_valid) if n_valid else None,
                "all_rate": (passed / n_all) if n_all else None,
                "timeouts": timeouts,
                "setup_err": setup_err,
                "runtime_err": runtime_err,
                "invalid_rew": invalid_rew,
                "tok_covered": len(tok_items),
                "tok_missing": tok_missing,
                "usage_complete_n": usage_complete_n,
                "usage_incomplete_n": usage_incomplete_n,
                "t_in": t_in,
                "t_cache": t_cache,
                "t_unc": t_unc,
                "cache_hit_pct": hit,
                "t_out": t_out,
                "t_reasoning": t_rt,
                "rt_covered": len(rt_items),
                "recovered_n": rec_n,
                "est_known": est_known,
                "est_missing": est_missing,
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
    rescore_line = f" · **Rescore of**: `{snap['rescoreOf']}`" if snap.get("rescoreOf") else ""
    lines: list[str] = [
        f"# Benchmark Archive: `{snap['runId']}`",
        "",
        f"- **Grader**: `{snap['graderVersion']}`{rescore_line} · **Runtime SHA**: `{snap['runtimeGitSha']}` · **Archiver SHA**: `{snap['archiverGitSha']}`",
        f"- **Dataset**: `{snap['dataset']}` · **Timeout**: `{snap['timeoutSec']}s` · **Reasoning**: `{snap['reasoningEffort']}`",
        f"- **Models**: {', '.join(f'`{m}`' for m in snap['models'])} · **Trials**: **{len(rows)}** (deduped {snap.get('duplicateCount', 0)}) · **Known Est. Upper**: **`${snap['knownEstUpperUsd']:.4f}`** (missing cost: {snap['missingCostCount']})",
        f"- **Pricing**: {snap['priceNote']}",
        f"- **Budget note**: {snap['budgetNote']}",
        f"- **Alignment note**: {snap['alignmentNote']}",
        f"- **Raw evidence (local)**: `{snap['jobDirRef']}`",
    ]
    if snap.get("taskInstructionSha256"):
        lines.append(f"- **Effective task instruction SHA-256**: `{snap['taskInstructionSha256']}`")
    if snap.get("regradeCount"):
        lines.append(f"- **Regrade rows excluded from execution/token/cost totals**: **{snap['regradeCount']}** (never double-counted)")
    if snap.get("recoveredCount"):
        lines.append(f"- **Recovered trials**: **{snap['recoveredCount']}** (finished in container after host cancel; graded offline with official verifier image)")
    if snap.get("usageIncompleteCount"):
        exec_n = sum(1 for r in rows if not r.get("is_regrade"))
        lines.append(
            f"- **Usage completeness**: **{snap.get('usageCompleteCount', exec_n - snap['usageIncompleteCount'])}/{exec_n}** complete"
            f" (**{snap['usageIncompleteCount']}** incomplete at timeout boundary: "
            f"{snap.get('proxyTimeoutAbortedCount', 0)} aborted in-flight, "
            f"{snap.get('proxyPostTimeoutUnflushedCount', 0)} post-timeout unflushed; see `proxy-reconcile.json`)"
        )
    if snap.get("jobStatsWarning"):
        lines.append(f"- **Job reconciliation warning**: {snap['jobStatsWarning']}")
    lines.extend([
        "",
        "## Agent Summary",
        "",
        "| Agent | Version | Valid Pass | Full Pass | Sub-Criteria | TO / Setup / RunErr / BadRew | Input (incl. cache) | Tok Cov | Cache Hit | Output | Reasoning Tok (cov) | Known Est. Upper USD | Med Setup (s) | Med Exec (s) |",
        "| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |",
    ])
    for s in stats:
        vr = f"{s['passed']}/{s['n_valid']} ({100*s['valid_rate']:.1f}%)" if s["valid_rate"] is not None else "-"
        ar = f"{s['passed']}/{s['n_all']} ({100*s['all_rate']:.1f}%)" if s["all_rate"] is not None else "-"
        sub = f"{s['sub_passed']}/{s['sub_total']}" if s["sub_total"] else "-"
        tok_flag = ("*" if s["tok_missing"] else "") + ("†" if s["usage_incomplete_n"] else "")
        t_in = f"{s['t_in']:,}{tok_flag}" if s["t_in"] is not None else "unknown"
        t_out = f"{s['t_out']:,}{tok_flag}" if s["t_out"] is not None else "unknown"
        t_rt = f"{s['t_reasoning']:,}{('†' if s['usage_incomplete_n'] else '')} ({s['rt_covered']}/{s['n_all']})" if s["t_reasoning"] is not None else f"unknown (0/{s['n_all']})"
        tok_cov_col = (
            f"{s['usage_complete_n']}/{s['n_all']} ({s['usage_incomplete_n']} partial)"
            if s["usage_incomplete_n"]
            else f"{s['tok_covered']}/{s['n_all']}"
        )
        hit = f"{s['cache_hit_pct']:.1f}%" if s["cache_hit_pct"] is not None else "-"
        est = f"${s['est_known']:.4f}{('†' if s['usage_incomplete_n'] else '')}" + (f" (+{s['est_missing']} unk)" if s["est_missing"] else "") if s["est_known"] is not None else "unknown"
        ms = f"{s['med_setup']:.1f}" if s["med_setup"] is not None else "-"
        me = f"{s['med_exec']:.1f}" if s["med_exec"] is not None else "-"
        err_col = f"{s['timeouts']} / {s['setup_err']} / {s['runtime_err']} / {s['invalid_rew']}"
        lines.append(
            f"| `{s['agent']}` | `{s['version']}` | **{vr}** | {ar} | {sub} | {err_col} | {t_in} | {tok_cov_col} | {hit} | {t_out} | {t_rt} | {est} | {ms} | {me} |"
        )
    lines.append("")
    if any(r.get("n_input_tokens") is None for r in rows):
        lines.append("> `*` Incomplete token/cost coverage; unknown entries are excluded from known sums and never treated as zero.")
        lines.append("")
    if any(r.get("usage_complete") is False for r in rows):
        lines.append("> `†` Client-flushed usage matches proxy for completed turns, but timeout boundary request(s) were aborted in-flight or arrived post-timeout without flushing to client JSONL; totals reflect client-recorded turns only and are NOT complete (see `proxy-reconcile.json`).")
        lines.append("")

    agents = snap["agents"]
    tasks = snap["tasks"]
    by_key: dict[tuple[str, str], list[dict[str, Any]]] = defaultdict(list)
    for r in rows:
        by_key[(r["task"], r["agent"])].append(r)

    lines.extend(["## Per-Task Matrix", ""])
    lines.append("| Task | " + " | ".join(f"`{a}`" for a in agents) + " |")
    lines.append("| --- | " + " | ".join("---" for _ in agents) + " |")
    for t in tasks:
        cells = []
        for a in agents:
            items = by_key.get((t, a), [])
            if not items:
                cells.append("missing")
                continue
            parts = []
            for r in items:
                rew = "-" if r["reward"] is None else f"{r['reward']:.2g}"
                ek = r.get("error_kind", "none")
                tag = {"setup_error": "ENV", "runtime_error": "ERR", "invalid_reward": "BAD", "timeout": "TO"}.get(ek, "OK")
                sub = f" {r['sub_passed']}/{r['sub_total']}" if r.get("sub_total") is not None else ""
                ex = f"{r['agent_exec_sec']:.0f}s" if r.get("agent_exec_sec") is not None else "?"
                cost = f"${r['est_upper_usd']:.3f}" if r.get("est_upper_usd") is not None else "unk"
                if r.get("usage_complete") is False and r.get("est_upper_usd") is not None:
                    cost += "†"
                rec = " REC" if r.get("recovered_after_host_cancel") else ""
                partial = "†" if r.get("usage_complete") is False else ""
                parts.append(f"**{rew}** ({tag}{partial}{rec}{sub}, {ex}, {cost})")
            cells.append("<br>".join(parts))
        lines.append(f"| `{t}` | " + " | ".join(cells) + " |")
    lines.append("")
    return "\n".join(lines)


def render_html(snap: dict[str, Any]) -> str:
    esc = html.escape
    stats = _agent_stats(snap["trials"])
    max_in = max((s["t_in"] or 0 for s in stats), default=1) or 1
    max_cost = max((s["est_known"] or 0.0 for s in stats), default=1.0) or 1.0
    agents = snap["agents"]
    by_key: dict[tuple[str, str], list[dict[str, Any]]] = defaultdict(list)
    for r in snap["trials"]:
        by_key[(r["task"], r["agent"])].append(r)

    def bar(pct: float, color: str) -> str:
        w = max(0.0, min(100.0, pct))
        return f'<div class="bar-bg"><div class="bar-fg" style="width:{w:.1f}%;background:{color}"></div></div>'

    summary_rows = []
    for s in stats:
        vr_pct = (100.0 * s["valid_rate"]) if s["valid_rate"] is not None else 0.0
        sub_pct = (100.0 * s["sub_passed"] / s["sub_total"]) if s["sub_total"] else 0.0
        in_val = s["t_in"] or 0
        cost_val = s["est_known"] or 0.0
        tok_flag = ("*" if s["tok_missing"] else "") + ("†" if s["usage_incomplete_n"] else "")
        in_str = f"{s['t_in']:,}{tok_flag}" if s["t_in"] is not None else "unknown"
        hit_str = f"{s['cache_hit_pct']:.1f}%" if s["cache_hit_pct"] is not None else "-"
        cost_str = f"${s['est_known']:.4f}{('†' if s['usage_incomplete_n'] else '')}" + (f" (+{s['est_missing']} unk)" if s["est_missing"] else "") if s["est_known"] is not None else "unknown"
        cov_sub = (
            f"完整 {s['usage_complete_n']}/{s['n_all']}（{s['usage_incomplete_n']} 不完整） · 命中 {hit_str}"
            if s["usage_incomplete_n"]
            else f"覆盖 {s['tok_covered']}/{s['n_all']} · 命中 {hit_str}"
        )
        med_setup_str = f"{s['med_setup']:.1f}s" if s["med_setup"] is not None else "-"
        med_exec_str = f"{s['med_exec']:.1f}s" if s["med_exec"] is not None else "-"
        summary_rows.append(
            f"<tr>"
            f"<td><code>{esc(s['agent'])}</code><div class='sub'>{esc(str(s['version']))}</div></td>"
            f"<td><strong>{s['passed']}/{s['n_valid']}</strong> ({vr_pct:.1f}%){bar(vr_pct, '#16a34a')}<div class='sub'>全分母 {s['passed']}/{s['n_all']}</div></td>"
            f"<td>{s['sub_passed']}/{s['sub_total']} ({sub_pct:.1f}%){bar(sub_pct, '#2563eb')}</td>"
            f"<td>{s['timeouts']} / {s['setup_err']} / {s['runtime_err']} / {s['invalid_rew']}</td>"
            f"<td>{in_str}{bar(100*in_val/max_in, '#7c3aed')}<div class='sub'>{cov_sub}</div></td>"
            f"<td>{cost_str}{bar(100*cost_val/max_cost, '#ea580c')}</td>"
            f"<td>{med_setup_str}</td>"
            f"<td>{med_exec_str}</td>"
            f"</tr>"
        )

    matrix_rows = []
    for t in snap["tasks"]:
        tds = [f"<td><code>{esc(t)}</code></td>"]
        for a in agents:
            items = by_key.get((t, a), [])
            if not items:
                tds.append("<td class='cell-miss'>missing</td>")
                continue
            r = items[0]
            any_pass = any(x["reward"] == 1.0 and x.get("reward_valid") is not False for x in items)
            cls = "cell-pass" if any_pass else ("cell-env" if all(x.get("error_kind") == "setup_error" for x in items) else ("cell-to" if all(x.get("error_kind") == "timeout" for x in items) else "cell-fail"))
            body_parts = []
            for x in items:
                rew = "-" if x["reward"] is None else f"{x['reward']:.2g}"
                ek = x.get("error_kind", "none")
                tag = {"setup_error": "ENV", "runtime_error": "ERR", "invalid_reward": "BAD", "timeout": "TO"}.get(ek, "OK")
                sub = f"{x['sub_passed']}/{x['sub_total']}" if x.get("sub_total") is not None else "-"
                ex = f"{x['agent_exec_sec']:.0f}s" if x.get("agent_exec_sec") is not None else "?"
                cost = f"${x['est_upper_usd']:.3f}" if x.get("est_upper_usd") is not None else "unk"
                if x.get("usage_complete") is False and x.get("est_upper_usd") is not None:
                    cost += "†"
                partial = "†" if x.get("usage_complete") is False else ""
                rec_badge = " <span class='tag'>REC</span>" if x.get("recovered_after_host_cancel") else ""
                body_parts.append(f"<div><strong>{rew}</strong> <span class='tag'>{tag}{partial}</span>{rec_badge}<div class='sub'>子项 {sub} · {ex} · {cost}</div></div>")
            title = esc(r.get("exception_summary") or r["status"])
            tds.append(f"<td class='{cls}' title='{title}' data-agent='{esc(a)}'>{''.join(body_parts)}</td>")
        matrix_rows.append("<tr>" + "".join(tds) + "</tr>")

    usage_meta_html = ""
    usage_note_html = ""
    if snap.get("usageIncompleteCount"):
        exec_n = sum(1 for r in snap["trials"] if not r.get("is_regrade"))
        complete_n = snap.get("usageCompleteCount", exec_n - snap["usageIncompleteCount"])
        usage_meta_html = f" · 完整用量 <strong>{complete_n}/{exec_n}</strong>（不完整 {snap['usageIncompleteCount']}）"
        usage_note_html = (
            f"\n      <li>† 超时边界用量不完整：{snap['usageIncompleteCount']} 次试验存在被切断的在途请求（"
            f"{snap.get('proxyTimeoutAbortedCount', 0)}）或超时后未落盘响应（"
            f"{snap.get('proxyPostTimeoutUnflushedCount', 0)}）；表中数字仅含客户端已落盘轮次，详见 <code>proxy-reconcile.json</code>。</li>"
        )

    return f"""<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1" />
<title>Cogent Evals · {esc(snap['runId'])}</title>
<style>
  :root {{ color-scheme: light dark; font-family: system-ui, -apple-system, "Segoe UI", sans-serif; }}
  body {{ margin: 0; padding: 24px; max-width: 1320px; margin-inline: auto; background: #f8fafc; color: #0f172a; line-height: 1.45; }}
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
    Grader <code>{esc(snap['graderVersion'])}</code> · Runtime <code>{esc(snap['runtimeGitSha'])}</code> · 数据集 <code>{esc(snap['dataset'])}</code> · 模型 <code>{esc(', '.join(snap['models']))}</code> · 超时 <code>{snap['timeoutSec']}s</code> · 思考 <code>{esc(snap['reasoningEffort'])}</code> · 试验 <strong>{snap['trialCount']}</strong> · 已知估价上界 <strong>${snap['knownEstUpperUsd']:.4f}</strong>（缺失 {snap['missingCostCount']}）{usage_meta_html}
  </div>
  <div class="card">
    <h2>口径与限制</h2>
    <ul class="notes">
      <li>{esc(snap['priceNote'])}</li>
      <li>{esc(snap['budgetNote'])}</li>
      <li>{esc(snap['alignmentNote'])}</li>{usage_note_html}
      <li>原始轨迹留存在本机：<code>{esc(snap['jobDirRef'])}</code>（未入 Git）。</li>
    </ul>
  </div>
  <div class="card">
    <h2>四组总览（含有效分母 / 全分母 / 分组子项得分）</h2>
    <table>
      <thead><tr><th>Agent</th><th>有效通过率</th><th>子项汇总</th><th>TO / 安装 / 运行错 / 坏分</th><th>总输入（含缓存）</th><th>已知估价上界</th><th>中位安装</th><th>中位执行</th></tr></thead>
      <tbody>{''.join(summary_rows)}</tbody>
    </table>
  </div>
  <div class="card">
    <h2>逐题矩阵（绿色=有通过，红色=未通过，黄色=全超时，灰色=全环境错）</h2>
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


def _agent_plan_key(agent_cfg: Any) -> tuple[str | None, str | None]:
    return (agent_cfg.name or None, agent_cfg.import_path or None)


def _task_plan_name(task_cfg: Any) -> str:
    raw = task_cfg.name or (Path(str(task_cfg.path)).name if task_cfg.path else "")
    return str(raw).split("/")[-1]


def _normalize_model_id(model_name: str | None) -> str | None:
    return normalize_model_id(model_name)


def verify_evidence(
    job_dir: Path,
    rows: list[dict[str, Any]],
    duplicates: int,
    reasoning_effort: str,
    *,
    timeout_sec: int | None = None,
) -> None:
    from harbor.models.job.config import JobConfig
    from harbor.models.trial.config import TrialConfig

    if not rows:
        raise ValueError("no trial results found")
    if duplicates:
        raise ValueError(f"duplicate trial IDs: {duplicates} result records")
    exec_rows = [r for r in rows if not r.get("is_regrade")]
    verify_execution_count(job_dir, len(exec_rows))

    job_cfg_path = job_dir / "config.json"
    if not job_cfg_path.is_file():
        raise ValueError("missing Harbor job config.json (cannot verify planned matrix/budget)")
    job_cfg = JobConfig.model_validate_json(job_cfg_path.read_bytes())

    expected_pairs: Counter[tuple[tuple[str | None, str | None], str]] | None = None
    if job_cfg.tasks:
        expected_pairs = Counter(
            (_agent_plan_key(a), _task_plan_name(t))
            for a in job_cfg.agents
            for t in job_cfg.tasks
            for _ in range(job_cfg.n_samples)
        )
    actual_pairs: Counter[tuple[tuple[str | None, str | None], str]] = Counter()
    checksums_by_task: dict[str, set[str]] = defaultdict(set)
    versions_by_agent: dict[str, set[str]] = defaultdict(set)

    check_effort = reasoning_effort not in ("unverified", "n/a")
    check_timeout = timeout_sec is not None and timeout_sec > 0
    for row in exec_rows:
        trial_dir = job_dir / row["trial_dir"]
        try:
            disk_config = trial_dir / "config.json"
            if not disk_config.is_file():
                raise ValueError("missing trial config.json")
            trial_cfg = TrialConfig.model_validate_json(disk_config.read_bytes())
            cfg_task = _task_plan_name(trial_cfg.task)
            if row["task"] != cfg_task:
                raise ValueError(f"result task {row['task']!r} differs from config.json task {cfg_task!r}")
            actual_pairs[(_agent_plan_key(trial_cfg.agent), cfg_task)] += 1

            cs = str(row.get("task_checksum") or "").strip()
            if not cs:
                raise ValueError("missing task_checksum")
            checksums_by_task[row["task"]].add(cs)

            av = str(row.get("agent_version") or "").strip()
            if av:
                versions_by_agent[row["agent"]].add(av)

            if trial_cfg.agent.model_name:
                expected_model = _normalize_model_id(trial_cfg.agent.model_name)
                if row.get("model") != expected_model:
                    raise ValueError(
                        f"result model {row.get('model')!r} differs from config.json model {expected_model!r}"
                    )

            if check_effort:
                configured = row["requested_reasoning_effort"]
                if configured != reasoning_effort:
                    raise ValueError(
                        f"configured reasoning effort {configured!r} differs from report {reasoning_effort!r}"
                    )
                disk_effort = (trial_cfg.agent.kwargs or {}).get("reasoning_effort")
                if disk_effort != configured:
                    raise ValueError(
                        f"config.json reasoning effort {disk_effort!r} differs from result {configured!r}"
                    )

            if check_timeout:
                mult = (
                    trial_cfg.agent_timeout_multiplier
                    if trial_cfg.agent_timeout_multiplier is not None
                    else trial_cfg.timeout_multiplier
                ) or 1.0
                max_wall = (trial_cfg.agent.kwargs or {}).get("max_wall_sec")
                override = trial_cfg.agent.override_timeout_sec
                if max_wall is not None:
                    effective_timeout = float(max_wall)
                    if override is not None and float(override) * float(mult) < effective_timeout:
                        raise ValueError(
                            f"override_timeout_sec ({override}) * {mult} is below max_wall_sec ({max_wall})"
                        )
                elif override is not None:
                    effective_timeout = float(override) * float(mult)
                else:
                    raise ValueError("trial config has no explicit agent execution timeout")
                if int(round(effective_timeout)) != int(timeout_sec):
                    raise ValueError(
                        f"configured timeout {effective_timeout:g}s differs from report timeoutSec {timeout_sec}s"
                    )

            verify_trial_evidence(trial_dir, row)
        except (OSError, KeyError, TypeError, ValueError) as exc:
            raise ValueError(f"{row['trial_dir']}: {exc}") from exc

    if expected_pairs is not None and actual_pairs != expected_pairs:
        missing = expected_pairs - actual_pairs
        extra = actual_pairs - expected_pairs
        raise ValueError(
            f"planned (agent, task) matrix mismatch: missing={dict(missing)}, unexpected={dict(extra)}"
        )
    for task_name, cs_set in sorted(checksums_by_task.items()):
        if len(cs_set) > 1:
            raise ValueError(f"inconsistent task_checksum within job for {task_name}: {sorted(cs_set)}")
    for agent_name, ver_set in sorted(versions_by_agent.items()):
        if len(ver_set) > 1:
            raise ValueError(f"inconsistent agent_version within job for {agent_name}: {sorted(ver_set)}")


def verify_instruction_evidence(
    job_dir: Path,
    rows: list[dict[str, Any]],
    timeout_sec: int,
    frozen_sha256: str | None = None,
) -> str | None:
    from harbor.models.job.config import JobConfig
    from harbor.models.trial.config import TrialConfig

    config_path = job_dir / "config.json"
    config_data = json.loads(config_path.read_bytes()) if config_path.is_file() else {}
    notices = config_data.get("extra_instructions") or []
    if frozen_sha256 is None and not any(text.startswith(TIME_LIMIT_NOTICE_PREFIX) for text in notices):
        return None
    config = JobConfig.model_validate(config_data)
    verify_time_limit_instructions(config, timeout_sec)
    expected_sha256 = task_instruction_sha256(effective_task_instruction(config))
    if frozen_sha256 is not None and expected_sha256 != frozen_sha256:
        raise ValueError("effective task instruction differs from the frozen digest")
    for row in rows:
        if row.get("is_regrade") or row["error_kind"] == "setup_error":
            continue
        trial_dir = job_dir / row["trial_dir"]
        trial = TrialConfig.model_validate_json((trial_dir / "config.json").read_bytes())
        verify_time_limit_instructions(trial, timeout_sec)
        if (
            trial.extra_instructions != config.extra_instructions
            or trial.extra_instruction_paths != config.extra_instruction_paths
        ):
            raise ValueError(f"{row['trial_dir']}: extra instructions differ from the job config")
        trajectory = json.loads((trial_dir / "agent" / "trajectory.json").read_bytes())
        message = next((s.get("message") for s in trajectory["steps"] if s["source"] == "user"), None)
        if not isinstance(message, str) or task_instruction_sha256(message) != expected_sha256:
            raise ValueError(f"{row['trial_dir']}: ATIF user message differs from the effective task instruction")
    return expected_sha256


def verify_archive(job_dir: Path, archive: Path, repo_root: Path, *, verify_traces: bool) -> int:
    snap = json.loads((archive / "runs.json").read_text(encoding="utf-8"))
    if snap.get("schemaVersion") != SCHEMA_VERSION:
        raise ValueError(f"expected archive schema {SCHEMA_VERSION}")
    use_proxy_reconcile = (
        "usageIncompleteCount" in snap
        or any("usage_complete" in t for t in snap.get("trials", []))
    )
    proxy_reconcile: dict[str, Any] | None = None
    if use_proxy_reconcile:
        pr_path = archive / "proxy-reconcile.json"
        if not pr_path.is_file():
            raise ValueError("missing proxy-reconcile.json required to verify usage completeness fields")
        proxy_reconcile = json.loads(pr_path.read_text(encoding="utf-8"))
    rows, duplicates = load_trials(job_dir, repo_root, proxy_reconcile=proxy_reconcile)
    if not rows:
        raise ValueError("no trial results found")
    instruction_sha256 = verify_instruction_evidence(
        job_dir, rows, snap["timeoutSec"], snap.get("taskInstructionSha256"),
    )
    rebuilt = build_snapshot(
        run_id=snap["runId"], job_dir=job_dir, repo_root=repo_root, rows=rows,
        duplicate_count=duplicates, dataset=snap["dataset"], timeout_sec=snap["timeoutSec"],
        reasoning_effort=snap["reasoningEffort"], budget_note=snap["budgetNote"],
        alignment_note=snap["alignmentNote"], config_ref=snap["configRef"],
        rescore_of=snap["rescoreOf"], grader_version=snap["graderVersion"],
        proxy_reconcile_ref=snap.get("proxyReconcileRef"),
        instruction_sha256=instruction_sha256,
    )
    # 重算时的归档时间、脚本版本及本机路径会因复查环境变化。
    local_fields = {"archivedAt", "archiverGitSha", "jobDirRef", "trials"}
    fields = [key for key in rebuilt if key not in local_fields and rebuilt[key] != snap.get(key)]
    if fields:
        raise ValueError(f"runs.json batch fields differ: {', '.join(fields)}")
    original = snap["trials"]
    if len(original) != len(rows):
        raise ValueError("runs.json trial count differs from raw results")
    for expected, actual in zip(rows, original, strict=True):
        fields = [
            name for name in expected
            if name != "raw_trial_ref" and expected[name] != actual.get(name)
        ]
        if fields:
            raise ValueError(f"runs.json {expected['trial_dir']} differs: {', '.join(fields)}")
    for name, rendered in (("summary.md", render_markdown(snap)), ("dashboard.html", render_html(snap))):
        if (archive / name).read_text(encoding="utf-8") != rendered:
            raise ValueError(f"{name} differs from runs.json rendering")
    if verify_traces:
        verify_evidence(
            job_dir,
            rows,
            duplicates,
            snap["reasoningEffort"],
            timeout_sec=snap["timeoutSec"],
        )
    return len(rows)


def main() -> None:
    repo_root = Path(__file__).resolve().parents[2]
    ap = argparse.ArgumentParser()
    ap.add_argument("job_dir", type=Path)
    ap.add_argument("--verify-archive", type=Path, help="Verify an existing archive without writing any files.")
    ap.add_argument(
        "--verify-traces", action="store_true",
        help="Verify plan matrix, budgets, checksums, reasoning effort, raw client usage, and verifier scores (enabled automatically for --archive unless --no-verify-traces is passed).",
    )
    ap.add_argument(
        "--no-verify-traces", action="store_true",
        help="Explicitly bypass automatic trace/plan verification when writing an archive.",
    )
    ap.add_argument("--out-dir", type=Path, default=None)
    ap.add_argument("--archive", type=str, default=None, help="Save lightweight Git-trackable archive under evals/reports/<run-id>/.")
    ap.add_argument("--overwrite", action="store_true", help="Allow overwriting an existing archive dir (disabled by default).")
    ap.add_argument("--rescore-of", type=str, default=None, help="Optional base run-id if this archive is an offline rescore.")
    ap.add_argument("--config-path", type=Path, default=None, help="Optional YAML config file to freeze alongside the archive.")
    ap.add_argument(
        "--proxy-reconcile",
        type=Path,
        default=None,
        help="Optional passing proxy-reconcile.json to record per-trial usage completeness (aborted/post-timeout unflushed requests).",
    )
    ap.add_argument("--dataset", type=str, default="terminal-bench/terminal-bench-cpu-only")
    ap.add_argument("--timeout-sec", type=int, default=900)
    ap.add_argument("--task-instruction-sha256", help="Expected digest of the effective instruction in the frozen run plan.")
    ap.add_argument("--reasoning-effort", type=str, default="unverified")
    ap.add_argument(
        "--budget-note",
        type=str,
        default="Uniform 900s agent execution cap (not comparable to TB 4.1 official 28800s leaderboard).",
    )
    ap.add_argument(
        "--alignment-note",
        type=str,
        default="Reasoning effort records the adapter configuration. Verify outgoing requests separately.",
    )
    args = ap.parse_args()
    job_dir = args.job_dir.resolve()
    if args.verify_archive:
        if args.archive or args.out_dir or args.overwrite:
            ap.error("--verify-archive cannot be combined with archive write options")
        try:
            count = verify_archive(job_dir, args.verify_archive, repo_root, verify_traces=args.verify_traces)
        except (OSError, KeyError, TypeError, ValueError) as exc:
            raise SystemExit(f"Verification failed: {exc}") from exc
        print(f"Verified {count} trial records and both report files.")
        return

    if args.archive:
        arch_dir = repo_root / "evals" / "reports" / args.archive
        if arch_dir.exists() and not args.overwrite:
            raise SystemExit(
                f"Refusing to overwrite existing archive: {arch_dir}. Use a new --archive id (e.g. *_rescore-v2) or pass --overwrite explicitly."
            )

    out_dir = (args.out_dir or job_dir).resolve()
    proxy_reconcile: dict[str, Any] | None = None
    proxy_reconcile_ref: str | None = None
    if args.proxy_reconcile is not None:
        pr_path = args.proxy_reconcile.resolve()
        proxy_reconcile = json.loads(pr_path.read_text(encoding="utf-8"))
        if proxy_reconcile.get("ok") is not True:
            raise SystemExit(f"Verification failed: proxy-reconcile reports ok != true: {pr_path}")
        if args.archive:
            proxy_reconcile_ref = f"evals/reports/{args.archive}/proxy-reconcile.json"
        else:
            proxy_reconcile_ref = _repo_rel(pr_path, repo_root)
    rows, dupes = load_trials(job_dir, repo_root, proxy_reconcile=proxy_reconcile)
    try:
        instruction_sha256 = verify_instruction_evidence(
            job_dir, rows, args.timeout_sec, args.task_instruction_sha256,
        )
    except (OSError, KeyError, TypeError, ValueError) as exc:
        raise SystemExit(f"Verification failed: {exc}") from exc
    should_verify = args.verify_traces or (bool(args.archive) and not args.no_verify_traces)
    if should_verify:
        try:
            verify_evidence(
                job_dir,
                rows,
                dupes,
                args.reasoning_effort,
                timeout_sec=args.timeout_sec,
            )
        except (OSError, KeyError, TypeError, ValueError) as exc:
            raise SystemExit(f"Verification failed: {exc}") from exc
    run_id = args.archive or job_dir.name
    config_ref = _repo_rel(args.config_path, repo_root) if args.config_path else None
    snap = build_snapshot(
        run_id=run_id,
        job_dir=job_dir,
        repo_root=repo_root,
        rows=rows,
        duplicate_count=dupes,
        dataset=args.dataset,
        timeout_sec=args.timeout_sec,
        reasoning_effort=args.reasoning_effort,
        budget_note=args.budget_note,
        alignment_note=args.alignment_note,
        config_ref=config_ref,
        rescore_of=args.rescore_of,
        proxy_reconcile_ref=proxy_reconcile_ref,
        instruction_sha256=instruction_sha256,
    )
    md = render_markdown(snap)
    html_text = render_html(snap)

    out_dir.mkdir(parents=True, exist_ok=True)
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
