"""从各客户端原始轨迹复算 Harbor 用量，并核对独立判分文件。"""

from __future__ import annotations

import json
from pathlib import Path
from typing import Any, Iterator


def read_jsonl(path: Path) -> Iterator[dict[str, Any]]:
    with path.open(encoding="utf-8-sig") as stream:
        for line_number, line in enumerate(stream, 1):
            if line.strip():
                try:
                    yield json.loads(line)
                except ValueError as exc:
                    raise ValueError(f"{path}:{line_number}: invalid JSON") from exc


def _tokens(value: Any) -> int:
    if type(value) is not int or value < 0:
        raise ValueError("expected a non-negative integer token count")
    return value


def _sum_usage(records: list[dict[str, Any]], keys: tuple[str, str, str, str, str],
               cache_defaults_to_zero: bool = False) -> dict[str, int | None]:
    if not records:
        raise ValueError("no metered responses in client trace")
    inp, read, write, out, thinking = keys
    uncached = sum(_tokens(r[inp]) for r in records)
    cached = sum(
        _tokens(r.get(read, 0) if cache_defaults_to_zero else r[read])
        + _tokens(r.get(write, 0) if cache_defaults_to_zero else r[write])
        for r in records
    )
    return {
        "n_input_tokens": uncached + cached,
        "n_cache_tokens": cached,
        "n_output_tokens": sum(_tokens(r[out]) for r in records),
        "n_reasoning_tokens": (
            sum(_tokens(r[thinking]) for r in records)
            if all(r.get(thinking) is not None for r in records) else None
        ),
    }


def trace_usage(trial_dir: Path, agent: str) -> dict[str, int | None]:
    root = trial_dir / "agent"
    if agent in ("cogent", "pi"):
        folder = root / ("cogent-evidence/transcripts" if agent == "cogent" else "pi/sessions")
        records = [
            entry["message"]["usage"]
            for path in sorted(folder.glob("*.jsonl"))
            for entry in read_jsonl(path)
            if entry.get("type") == "message"
            and (entry.get("message") or {}).get("role") == "assistant"
            and entry["message"].get("usage") is not None
        ]
        return _sum_usage(records, ("input", "cacheRead", "cacheWrite", "output", "reasoning"))
    if agent == "deepseek-harness":
        records = [
            entry["usage"] for entry in read_jsonl(root / "dsh-events.jsonl")
            if entry.get("type") == "status" and entry.get("usage") is not None
        ]
        return _sum_usage(
            records, ("inputTokens", "cacheReadTokens", "cacheWriteTokens", "outputTokens", "reasoningTokens"),
            cache_defaults_to_zero=True,
        )
    if agent == "zcode":
        results = [
            entry["usage"] for entry in read_jsonl(root / "zcode.jsonl")
            if entry.get("type") == "result" and entry.get("usage") is not None
        ]
        if len(results) != 1:
            raise ValueError(f"expected one ZCode final usage record, found {len(results)}")
        usage = results[0]
        cached = _tokens(usage["cacheReadTokens"]) + _tokens(usage.get("cacheWriteTokens", 0))
        total_input = _tokens(usage["inputTokens"])
        if cached > total_input:
            raise ValueError("cached tokens exceed total input")
        return {
            "n_input_tokens": total_input,
            "n_cache_tokens": cached,
            "n_output_tokens": _tokens(usage["outputTokens"]),
            "n_reasoning_tokens": (
                _tokens(usage["reasoningTokens"]) if usage.get("reasoningTokens") is not None else None
            ),
        }
    raise ValueError(f"unsupported client trace format: {agent}")


def verify_trial_evidence(trial_dir: Path, row: dict[str, Any]) -> None:
    score = row["reward"]
    if score is None and (row["error_kind"] in ("none", "timeout") or row["reward_valid"] is True):
        raise ValueError("trial has no verifier score")
    if score is not None:
        verifier_dir = trial_dir / "verifier"
        reward_json = verifier_dir / "reward.json"
        reward_text = verifier_dir / "reward.txt"
        if not (reward_json.is_file() or reward_text.is_file()):
            raise ValueError("scored trial is missing verifier reward.json and reward.txt")
        if reward_json.is_file() and json.loads(reward_json.read_text(encoding="utf-8")).get("reward") != score:
            raise ValueError("verifier/reward.json differs from trial result")
        if reward_text.is_file() and float(reward_text.read_text(encoding="utf-8")) != score:
            raise ValueError("verifier/reward.txt differs from trial result")
        details = verifier_dir / "reward-details.json"
        if details.is_file():
            detail_score = (json.loads(details.read_text(encoding="utf-8")).get("reward") or {}).get("score")
            if detail_score is not None and detail_score != score:
                raise ValueError("verifier/reward-details.json differs from trial result")

    metered = any(row.get(key) is not None for key in ("n_input_tokens", "n_cache_tokens", "n_output_tokens", "n_reasoning_tokens"))
    if not metered and row["error_kind"] not in ("none", "timeout"):
        return
    # Oracle 与 Nop 只验证判分，本身没有模型请求。
    if not metered and row["agent"] in ("oracle", "nop"):
        return
    for field, actual in trace_usage(trial_dir, row["agent"]).items():
        if actual != row.get(field):
            raise ValueError(f"{field}: client trace {actual!r} differs from trial result {row.get(field)!r}")
