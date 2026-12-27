"""Reconcile sanitized metadata proxy logs against Harbor trial results and client traces.

Checks per execution trial (regrade rows are skipped because they issue no model requests):
- Proxy tag parsed directly from ``trial_dir/config.json`` ``agent.base_url`` (``/tag/<label>/...``)
- Unique tag mapping (no missing tag, no duplicate tag across trials, no orphan tag in proxy log)
- Inference request health (HTTP 200, no proxy error, no error payload, SSE ``[DONE]``, usage present)
- Outgoing wire ``reasoning_effort`` and normalized ``model`` across EVERY inference request
- Exact metered token reconciliation: proxy ``usage`` vs client raw trace vs Harbor ``result.json``
  (including request count when reported by the client, e.g. Cogent/Pi/DSH events and ZCode ``modelRequestCount``)
- Transparent handling of absent provider fields: missing ``cached_tokens`` is never silently hidden,
  and missing client ``reasoningTokens`` (e.g. DSH) is reported as ``proxy_only_client_omitted``.
"""

from __future__ import annotations

import argparse
import json
import re
from collections import Counter, defaultdict
from datetime import datetime, timedelta
from pathlib import Path
from statistics import median
from typing import Any
from urllib.parse import urlsplit

from harbor_evidence import ResponseUsage, normalize_model_id, read_jsonl, trace_response_usage, verify_execution_count

_BASE_URL_TAG_RE = re.compile(r"^/tag/([A-Za-z0-9_.-]+)(?:/|$)")
_INFERENCE_PATHS = frozenset({"/v1/chat/completions", "/v1/responses"})
_EFFORT_WIRE_MAP = {"off": "none", "none": "none", "minimal": "minimal", "low": "low", "medium": "medium", "high": "high", "xhigh": "xhigh", "max": "max"}


def extract_proxy_tag(base_url: str | None) -> str | None:
    if not base_url:
        return None
    m = _BASE_URL_TAG_RE.match(urlsplit(base_url).path)
    return m.group(1) if m else None


def _is_nonneg_int(value: Any) -> bool:
    return type(value) is int and value >= 0


def _median_or_none(values: list[float]) -> float | None:
    return round(median(values), 1) if values else None


def _parse_iso(ts: Any) -> datetime | None:
    if not isinstance(ts, str) or not ts.strip():
        return None
    try:
        return datetime.fromisoformat(ts.strip().replace("Z", "+00:00"))
    except ValueError:
        return None


def _proxy_req_window(rec: dict[str, Any]) -> tuple[datetime, datetime] | None:
    start = _parse_iso(rec.get("timestamp"))
    total_ms = rec.get("total_ms")
    if start is None or not isinstance(total_ms, (int, float)) or isinstance(total_ms, bool):
        return None
    return start, start + timedelta(milliseconds=float(total_ms))


def _is_valid_timeout_trial(res: dict[str, Any]) -> tuple[bool, datetime | None, datetime | None]:
    if res.get("reward_valid") is not True:
        return False, None, None
    exc_type = (res.get("exception_info") or {}).get("exception_type")
    meta = (res.get("agent_result") or {}).get("metadata") or {}
    if exc_type != "AgentTimeoutError" and meta.get("cogentRunStatus") != "timeout":
        return False, None, None
    ae_end = _parse_iso((res.get("agent_execution") or {}).get("finished_at"))
    trial_end = _parse_iso(res.get("finished_at")) or (
        ae_end + timedelta(seconds=60.0) if ae_end is not None else None
    )
    return (ae_end is not None), ae_end, trial_end


def _is_terminal_timeout_abort(rec: dict[str, Any], ae_end: datetime, trial_end: datetime) -> bool:
    """True when an unmetered terminal request was cleanly severed by a valid wall-clock timeout."""
    if rec.get("has_error_payload") is True or rec.get("has_usage") is True:
        return False
    if rec.get("http_status") not in (None, 200):
        return False
    if rec.get("error") not in (None, "ConnectionAbortedError", "BrokenPipeError", "ConnectionResetError"):
        return False
    win = _proxy_req_window(rec)
    if win is None:
        return False
    req_start, req_end = win
    return req_start <= trial_end + timedelta(seconds=5.0) and req_end >= ae_end - timedelta(seconds=25.0)


def _is_post_timeout_unflushed(rec: dict[str, Any], ae_end: datetime, trial_end: datetime) -> bool:
    """True when a trailing metered proxy response finished at/after container timeout cutoff."""
    win = _proxy_req_window(rec)
    if win is None:
        return False
    req_start, req_end = win
    return req_start <= trial_end + timedelta(seconds=5.0) and req_end >= ae_end - timedelta(seconds=2.0)


def _sum_proxy_usage(records: list[dict[str, Any]]) -> dict[str, Any]:
    prompt_total = 0
    prompt_missing = 0
    output_total = 0
    output_missing = 0
    cache_known = 0
    cache_missing = 0
    cache_write_known = 0
    reasoning_known = 0
    reasoning_missing = 0
    dup_usage_events = 0
    for rec in records:
        u = rec.get("usage")
        if not isinstance(u, dict):
            prompt_missing += 1
            output_missing += 1
            cache_missing += 1
            reasoning_missing += 1
            continue
        if (rec.get("usage_events") or 0) > 1:
            dup_usage_events += 1
        if _is_nonneg_int(u.get("prompt_tokens")):
            prompt_total += u["prompt_tokens"]
        else:
            prompt_missing += 1
        if _is_nonneg_int(u.get("completion_tokens")):
            output_total += u["completion_tokens"]
        else:
            output_missing += 1
        if _is_nonneg_int(u.get("cached_tokens")):
            cache_known += u["cached_tokens"]
        else:
            cache_missing += 1
        if _is_nonneg_int(u.get("cache_write_tokens")):
            cache_write_known += u["cache_write_tokens"]
        if _is_nonneg_int(u.get("reasoning_tokens")):
            reasoning_known += u["reasoning_tokens"]
        else:
            reasoning_missing += 1
    return {
        "prompt_tokens": prompt_total if (records and prompt_missing == 0) else None,
        "prompt_missing": prompt_missing,
        "output_tokens": output_total if (records and output_missing == 0) else None,
        "output_missing": output_missing,
        "cached_tokens_known": cache_known,
        "cache_write_tokens_known": cache_write_known,
        "cache_tokens_total_known": cache_known + cache_write_known,
        "cache_missing": cache_missing,
        "reasoning_tokens": reasoning_known if (records and reasoning_missing == 0) else None,
        "reasoning_tokens_known": reasoning_known,
        "reasoning_missing": reasoning_missing,
        "dup_usage_events": dup_usage_events,
    }


def _compare_responses(
    records: list[dict[str, Any]], responses: list[ResponseUsage], mismatches: list[str],
) -> str:
    if not responses:
        return "totals_only"
    if len(responses) != len(records):
        mismatches.append(f"individual responses: proxy={len(records)} vs client={len(responses)}")
        return "incomplete"

    # 并发时代理按完成顺序落盘。带响应 ID 时按 ID 核对，否则比较用量和出现次数。
    use_ids = any(r.response_id for r in responses)
    if use_ids:
        ids = [r.response_id for r in responses]
        if not all(ids) or len(set(ids)) != len(ids):
            mismatches.append("missing or duplicate client response ID")
        if any(not rec.get("response_id") for rec in records):
            mismatches.append("missing proxy response ID")
    compare_reasoning = all(r.reasoning is not None for r in responses)
    expected = Counter(
        ResponseUsage(r.prompt, r.cached, r.output, r.reasoning if compare_reasoning else None, r.response_id)
        for r in responses
    )
    observed = Counter()
    for rec in records:
        usage = rec["usage"]
        cached = (usage.get("cached_tokens") or 0) + (usage.get("cache_write_tokens") or 0)
        observed[ResponseUsage(
            usage["prompt_tokens"], cached, usage["completion_tokens"],
            usage.get("reasoning_tokens") if compare_reasoning else None,
            rec.get("response_id") if use_ids else None,
        )] += 1
    if expected != observed:
        mismatches.append(f"response usage mismatch: {(expected - observed).total()} unmatched client response(s)")
    return "response_id" if use_ids else "usage_multiset"


def _summarize_timings(records: list[dict[str, Any]]) -> dict[str, Any]:
    def vals(key: str) -> list[float]:
        out: list[float] = []
        for rec in records:
            v = rec.get(key)
            if isinstance(v, (int, float)) and not isinstance(v, bool):
                out.append(float(v))
        return out

    preamble_gaps = 0
    for rec in records:
        d = rec.get("first_sse_data_ms")
        t = rec.get("first_token_ms")
        if isinstance(d, (int, float)) and isinstance(t, (int, float)) and (t - d) >= 50.0:
            preamble_gaps += 1
    return {
        "median_first_response_ms": _median_or_none(vals("first_response_ms")),
        "median_first_sse_data_ms": _median_or_none(vals("first_sse_data_ms")),
        "median_first_reasoning_ms": _median_or_none(vals("first_reasoning_ms")),
        "median_first_content_ms": _median_or_none(vals("first_content_ms")),
        "median_first_tool_call_ms": _median_or_none(vals("first_tool_call_ms")),
        "median_first_token_ms": _median_or_none(vals("first_token_ms")),
        "median_total_ms": _median_or_none(vals("total_ms")),
        "preamble_gap_ge_50ms_count": preamble_gaps,
    }


def reconcile_proxy_job(
    job_dir: Path,
    proxy_log: Path,
    *,
    allow_missing_stream_done: bool = False,
) -> dict[str, Any]:
    from harbor.models.trial.config import TrialConfig

    proxy_rows = list(read_jsonl(proxy_log))
    by_tag: dict[str | None, list[dict[str, Any]]] = defaultdict(list)
    for rec in proxy_rows:
        by_tag[rec.get("tag")].append(rec)

    job_mismatches: list[str] = []
    seqs = [rec.get("seq") for rec in proxy_rows]
    if any(not _is_nonneg_int(seq) for seq in seqs) or sorted(seqs) != list(range(1, len(seqs) + 1)):
        job_mismatches.append("missing or duplicate proxy sequence number")
    seen_trial_ids: set[str] = set()
    seen_tags: dict[str, str] = {}
    trial_reports: list[dict[str, Any]] = []

    for trial_dir in sorted(p for p in job_dir.iterdir() if p.is_dir()):
        rf = trial_dir / "result.json"
        if not rf.is_file():
            if (trial_dir / "config.json").is_file():
                job_mismatches.append(f"{trial_dir.name}: missing trial result.json")
            continue
        res = json.loads(rf.read_text(encoding="utf-8"))
        cfg_path = trial_dir / "config.json"
        disk_cfg = TrialConfig.model_validate_json(cfg_path.read_bytes()) if cfg_path.is_file() else None
        raw_cfg = res.get("config") or {}
        source_trial = raw_cfg.get("source_trial") or (
            disk_cfg.source_trial.model_dump() if disk_cfg and disk_cfg.source_trial else None
        )
        if isinstance(source_trial, dict) and source_trial.get("action") == "regrade":
            continue

        trial_id = res.get("id")
        if not trial_id or trial_id in seen_trial_ids:
            job_mismatches.append(f"{trial_dir.name}: missing or duplicate execution trial ID")
        else:
            seen_trial_ids.add(trial_id)
        ai = res.get("agent_info") or {}
        ar = res.get("agent_result") or {}
        agent = str(ai.get("name") or "unknown")
        mismatches: list[str] = []
        if disk_cfg is None:
            mismatches.append("missing trial config.json")
        base_url = disk_cfg.agent.base_url if disk_cfg else (raw_cfg.get("agent") or {}).get("base_url")
        tag = extract_proxy_tag(base_url)
        if not tag:
            mismatches.append("missing proxy /tag/<label> in base_url")
        elif tag in seen_tags:
            mismatches.append(f"duplicate proxy tag {tag!r} shared with {seen_tags[tag]}")
        else:
            seen_tags[tag] = trial_dir.name

        recs = by_tag.get(tag, []) if tag else []
        inference_recs: list[dict[str, Any]] = []
        other_recs: list[dict[str, Any]] = []
        for rec in recs:
            clean_path = urlsplit(str(rec.get("path") or "")).path
            if rec.get("method") == "POST" and clean_path in _INFERENCE_PATHS:
                inference_recs.append(rec)
            else:
                other_recs.append(rec)

        ok_metered: list[dict[str, Any]] = []
        failed_or_incomplete: list[dict[str, Any]] = []
        timeout_aborted: list[dict[str, Any]] = []
        post_timeout_unflushed: list[dict[str, Any]] = []
        is_valid_timeout, ae_end, trial_end = _is_valid_timeout_trial(res)
        response_ids: set[str] = set()
        for rec in inference_recs:
            response_id = rec.get("response_id")
            if response_id:
                if response_id in response_ids:
                    mismatches.append(f"duplicate proxy response ID at seq={rec.get('seq')}")
                response_ids.add(response_id)
            streamed = (
                rec.get("stream") is True or rec.get("first_sse_data_ms") is not None
                or rec.get("stream_done") is not None
            )
            stream_bad = streamed and rec.get("stream_done") is not True and not allow_missing_stream_done
            usage = rec.get("usage")
            valid_usage = isinstance(usage, dict) and all(
                usage.get(key) is None or _is_nonneg_int(usage[key])
                for key in ("cached_tokens", "cache_write_tokens", "reasoning_tokens")
            )
            if (
                rec.get("http_status") == 200
                and rec.get("error") is None
                and not rec.get("has_error_payload")
                and valid_usage
                and rec.get("has_usage") is True
                and _is_nonneg_int(rec.get("usage_events"))
                and rec["usage_events"] > 0
                and not stream_bad
            ):
                ok_metered.append(rec)
            else:
                failed_or_incomplete.append(rec)

        # Valid 1800s timeout boundary: allow at most one terminal in-flight request cleanly
        # severed by client/Harbor timeout (never an upstream error payload or mid-run failure).
        if (
            is_valid_timeout
            and ae_end is not None
            and trial_end is not None
            and len(failed_or_incomplete) == 1
            and inference_recs
            and failed_or_incomplete[0] is inference_recs[-1]
            and _is_terminal_timeout_abort(failed_or_incomplete[0], ae_end, trial_end)
        ):
            timeout_aborted = failed_or_incomplete
            failed_or_incomplete = []

        if tag and not inference_recs:
            mismatches.append(f"no proxy inference requests logged for tag {tag!r}")
        if failed_or_incomplete:
            mismatches.append(
                f"{len(failed_or_incomplete)} failed/incomplete/no-usage proxy inference request(s)"
            )

        expected_effort_raw = (disk_cfg.agent.kwargs or {}).get("reasoning_effort") if disk_cfg else None
        expected_effort = (
            _EFFORT_WIRE_MAP.get(str(expected_effort_raw).strip().lower(), str(expected_effort_raw))
            if expected_effort_raw is not None and str(expected_effort_raw) not in ("unverified", "n/a")
            else None
        )
        observed_efforts = sorted({str(r.get("reasoning_effort")) for r in inference_recs})
        effort_mismatches = 0
        if expected_effort is not None:
            effort_mismatches = sum(1 for r in inference_recs if r.get("reasoning_effort") != expected_effort)
            if effort_mismatches:
                mismatches.append(
                    f"reasoning_effort mismatch on {effort_mismatches}/{len(inference_recs)} request(s): "
                    f"expected {expected_effort!r}, observed {observed_efforts}"
                )

        expected_model = normalize_model_id(disk_cfg.agent.model_name if disk_cfg else None)
        observed_models = sorted({str(normalize_model_id(r.get("model"))) for r in inference_recs})
        model_mismatches = 0
        if expected_model is not None:
            model_mismatches = sum(1 for r in inference_recs if normalize_model_id(r.get("model")) != expected_model)
            if model_mismatches:
                mismatches.append(
                    f"model mismatch on {model_mismatches}/{len(inference_recs)} request(s): "
                    f"expected {expected_model!r}, observed {observed_models}"
                )

        client_stats: dict[str, int | None] | None = None
        responses: list[ResponseUsage] = []
        response_check = "incomplete"
        try:
            client_stats, responses = trace_response_usage(trial_dir, agent)
        except (OSError, KeyError, TypeError, ValueError) as exc:
            mismatches.append(f"client trace error: {exc}")

        reconciled_metered = ok_metered
        if (
            is_valid_timeout
            and ae_end is not None
            and trial_end is not None
            and client_stats is not None
            and client_stats["metered_count"] is not None
            and len(ok_metered) > client_stats["metered_count"]
        ):
            extra_n = len(ok_metered) - client_stats["metered_count"]
            tail_recs = ok_metered[-extra_n:]
            if all(_is_post_timeout_unflushed(rec, ae_end, trial_end) for rec in tail_recs):
                reconciled_metered = ok_metered[:-extra_n]
                post_timeout_unflushed = tail_recs

        proxy_usage = _sum_proxy_usage(reconciled_metered)
        if proxy_usage["dup_usage_events"]:
            mismatches.append(f"{proxy_usage['dup_usage_events']} SSE response(s) emitted multiple usage payloads")

        reasoning_status = "unknown"
        if client_stats is not None:
            if proxy_usage["prompt_tokens"] is not None and proxy_usage["output_tokens"] is not None:
                response_check = _compare_responses(reconciled_metered, responses, mismatches)
            if client_stats["metered_count"] is not None and len(reconciled_metered) != client_stats["metered_count"]:
                mismatches.append(
                    f"metered request count: proxy={len(reconciled_metered)} vs client={client_stats['metered_count']}"
                )
            if proxy_usage["prompt_tokens"] != client_stats["n_input_tokens"]:
                mismatches.append(
                    f"n_input_tokens: proxy={proxy_usage['prompt_tokens']} vs client={client_stats['n_input_tokens']}"
                )
            if proxy_usage["output_tokens"] != client_stats["n_output_tokens"]:
                mismatches.append(
                    f"n_output_tokens: proxy={proxy_usage['output_tokens']} vs client={client_stats['n_output_tokens']}"
                )
            if proxy_usage["cache_tokens_total_known"] != client_stats["n_cache_tokens"]:
                mismatches.append(
                    f"n_cache_tokens: proxy_known={proxy_usage['cache_tokens_total_known']} "
                    f"(missing={proxy_usage['cache_missing']}) vs client={client_stats['n_cache_tokens']}"
                )
            if client_stats["n_reasoning_tokens"] is not None:
                if proxy_usage["reasoning_tokens"] != client_stats["n_reasoning_tokens"]:
                    mismatches.append(
                        f"n_reasoning_tokens: proxy={proxy_usage['reasoning_tokens']} "
                        f"(missing={proxy_usage['reasoning_missing']}) vs client={client_stats['n_reasoning_tokens']}"
                    )
                    reasoning_status = "mismatch"
                else:
                    reasoning_status = "matched"
            else:
                reasoning_status = (
                    "unknown"
                    if not reconciled_metered
                    else ("proxy_only_client_omitted" if proxy_usage["reasoning_missing"] == 0 else "partial_or_absent")
                )

            for field in ("n_input_tokens", "n_cache_tokens", "n_output_tokens"):
                if client_stats[field] != ar.get(field):
                    mismatches.append(
                        f"result.json {field}={ar.get(field)!r} differs from client trace {client_stats[field]!r}"
                    )

        trial_reports.append({
            "trial_dir": trial_dir.name,
            "agent": agent,
            "tag": tag,
            "proxy_inference_requests": len(inference_recs),
            "proxy_ok_metered": len(ok_metered),
            "proxy_failed_or_incomplete": len(failed_or_incomplete),
            "proxy_timeout_aborted": len(timeout_aborted),
            "proxy_post_timeout_unflushed": len(post_timeout_unflushed),
            "usage_complete": len(timeout_aborted) == 0 and len(post_timeout_unflushed) == 0,
            "proxy_other_requests": len(other_recs),
            "expected_reasoning_effort": expected_effort,
            "observed_reasoning_efforts": observed_efforts,
            "effort_mismatches": effort_mismatches,
            "expected_model": expected_model,
            "observed_models": observed_models,
            "model_mismatches": model_mismatches,
            "proxy_usage": proxy_usage,
            "proxy_post_timeout_usage": _sum_proxy_usage(post_timeout_unflushed) if post_timeout_unflushed else None,
            "client_usage": client_stats,
            "result_usage": {
                "n_input_tokens": ar.get("n_input_tokens"),
                "n_cache_tokens": ar.get("n_cache_tokens"),
                "n_output_tokens": ar.get("n_output_tokens"),
            },
            "reasoning_status": reasoning_status,
            "response_check": response_check,
            "timings": _summarize_timings(ok_metered),
            "mismatches": mismatches,
            "ok": len(mismatches) == 0,
        })

    if not trial_reports:
        job_mismatches.append("no execution trials found in job_dir")
    try:
        verify_execution_count(job_dir, len(seen_trial_ids))
    except ValueError as exc:
        job_mismatches.append(str(exc))

    orphan_tags = sorted(str(t) for t in by_tag if t not in seen_tags)
    if orphan_tags:
        job_mismatches.append(f"orphan proxy tag(s) not mapped to any trial: {orphan_tags}")

    all_ok = (not job_mismatches) and all(t["ok"] for t in trial_reports)
    return {
        "job_dir": str(job_dir),
        "proxy_log": str(proxy_log),
        "proxy_total_records": len(proxy_rows),
        "orphan_tags": orphan_tags,
        "job_mismatches": job_mismatches,
        "trials": trial_reports,
        "ok": all_ok,
    }


def render_summary(report: dict[str, Any]) -> str:
    lines = [
        f"Proxy usage reconciliation: {'PASS' if report['ok'] else 'FAIL'}",
        f"Proxy records: {report['proxy_total_records']} | Trials checked: {len(report['trials'])}",
        "",
        "| Trial | Agent | Tag | OK/Total Req | Client Req | Cache Unknown | Reasoning | Response check | Med Resp/Data/Token/Total (ms) | Status |",
        "| --- | --- | --- | ---: | ---: | ---: | --- | --- | --- | --- |",
    ]
    for t in report["trials"]:
        c_req = t["client_usage"]["metered_count"] if t["client_usage"] else None
        tm = t["timings"]
        med_str = f"{tm['median_first_response_ms']} / {tm['median_first_sse_data_ms']} / {tm['median_first_token_ms']} / {tm['median_total_ms']}"
        lines.append(
            f"| `{t['trial_dir']}` | `{t['agent']}` | `{t['tag']}` | "
            f"{t['proxy_ok_metered']}/{t['proxy_inference_requests']} | "
            f"{c_req if c_req is not None else '-'} | {t['proxy_usage']['cache_missing']} | "
            f"{t['reasoning_status']} | {t['response_check']} | {med_str} | {'PASS' if t['ok'] else 'FAIL'} |"
        )
    if report["job_mismatches"]:
        lines.append("")
        lines.append("Job mismatches:")
        for m in report["job_mismatches"]:
            lines.append(f"- {m}")
    for t in report["trials"]:
        if t["mismatches"]:
            lines.append("")
            lines.append(f"Trial mismatches ({t['trial_dir']}):")
            for m in t["mismatches"]:
                lines.append(f"- {m}")
    return "\n".join(lines)


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("job_dir", type=Path)
    ap.add_argument("--proxy-log", type=Path, required=True)
    ap.add_argument("--json-out", type=Path, default=None)
    ap.add_argument("--allow-missing-stream-done", action="store_true")
    args = ap.parse_args()
    report = reconcile_proxy_job(
        args.job_dir.resolve(),
        args.proxy_log.resolve(),
        allow_missing_stream_done=args.allow_missing_stream_done,
    )
    if args.json_out:
        args.json_out.parent.mkdir(parents=True, exist_ok=True)
        args.json_out.write_text(json.dumps(report, indent=2, ensure_ascii=False), encoding="utf-8")
    print(render_summary(report))
    if not report["ok"]:
        raise SystemExit(1)


if __name__ == "__main__":
    main()
