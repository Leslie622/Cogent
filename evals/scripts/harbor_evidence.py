"""从各客户端原始轨迹复算 Harbor 用量，并核对独立判分文件。"""

from __future__ import annotations

import hashlib
import json
import sys
from pathlib import Path
from typing import TYPE_CHECKING, Any, Iterator, NamedTuple

if TYPE_CHECKING:
    from harbor.models.job.config import JobConfig
    from harbor.models.trial.config import TrialConfig

_REPO_ROOT = str(Path(__file__).resolve().parents[2])
if _REPO_ROOT not in sys.path:
    sys.path.insert(0, _REPO_ROOT)

from evals.harbor.pi_trace import (
    classify_pi_error_name,
    inspect_pi_terminal_error,
    is_unmetered_pi_error_message,
    pi_session_has_metered_usage,
)


TIME_LIMIT_NOTICE_PREFIX = "Time limit for this evaluation: "


def time_limit_notice(timeout_sec: int) -> str:
    return (
        f"{TIME_LIMIT_NOTICE_PREFIX}you have {timeout_sec} seconds to complete the task. "
        "This is the total time available and overrides the time limit in the original task statement."
    )


def task_instruction_sha256(instruction: str) -> str:
    # ATIF adapters may trim the outer whitespace of the user message.
    text = instruction.replace("\r\n", "\n").strip()
    return hashlib.sha256(text.encode("utf-8")).hexdigest()


def verify_time_limit_instructions(config: JobConfig | TrialConfig, timeout_sec: int) -> None:
    notices = [text for text in config.extra_instructions if text.startswith(TIME_LIMIT_NOTICE_PREFIX)]
    if notices != [time_limit_notice(timeout_sec)]:
        raise ValueError(f"expected exactly one evaluation time limit notice for {timeout_sec}s")
    multiplier = config.agent_timeout_multiplier
    if multiplier is None:
        multiplier = config.timeout_multiplier
    agents = config.agents if hasattr(config, "agents") else [config.agent]
    for agent in agents:
        if agent.override_timeout_sec is None:
            raise ValueError("missing Harbor execution timeout")
        harbor_timeout = min(agent.override_timeout_sec, agent.max_timeout_sec or float("inf")) * multiplier
        limit = agent.kwargs.get("max_wall_sec", harbor_timeout)
        if limit != timeout_sec or harbor_timeout < limit:
            raise ValueError(f"agent execution timeout differs from the {timeout_sec}s notice")


def effective_task_instruction(config: JobConfig) -> str:
    from harbor.models.task.task import Task

    if len(config.tasks) != 1 or config.tasks[0].path is None or config.user_agent is not None:
        raise ValueError("instruction verification requires one local task sent directly to the agent")
    task = Task(
        config.tasks[0].path,
        extra_instruction_paths=config.extra_instruction_paths,
        extra_instructions=config.extra_instructions,
    )
    if task.has_steps:
        raise ValueError("instruction verification requires a single-step task")
    return task.instruction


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


def verify_execution_count(job_dir: Path, count: int) -> None:
    result = job_dir / "result.json"
    planned = json.loads(result.read_text(encoding="utf-8")).get("n_total_trials") if result.is_file() else None
    if type(planned) is not int or planned < 1:
        raise ValueError("missing or invalid Harbor job n_total_trials")
    if count != planned:
        raise ValueError(f"batch count differs: {count} unique execution trial results for {planned} planned")


class ResponseUsage(NamedTuple):
    prompt: int
    cached: int
    output: int
    reasoning: int | None
    response_id: str | None = None


def _optional_tokens(value: Any) -> int | None:
    return _tokens(value) if value is not None else None


def normalize_model_id(model_name: str | None) -> str | None:
    if not model_name:
        return None
    if "/" in model_name:
        head, tail = model_name.split("/", 1)
        if head in ("openai", "openai-responses", "anthropic", "deepseek", "google", "zai"):
            return tail
    return model_name


def effective_error_kind(row: dict[str, Any]) -> str:
    """Resolve canonical error kind from an archived trial row without overriding setup failures."""
    ek = row.get("error_kind")
    if ek == "setup_error" or (ek is None and row.get("is_setup_error")):
        return "setup_error"
    if row.get("reward_valid") is False:
        return "invalid_reward"
    if ek:
        return str(ek)
    if row.get("is_timeout"):
        return "timeout"
    if row.get("exception"):
        return "runtime_error"
    return "none"


def trace_response_usage(
    trial_dir: Path, agent: str,
) -> tuple[dict[str, int | None], list[ResponseUsage]]:
    root = trial_dir / "agent"
    responses: list[ResponseUsage] = []
    if agent in ("cogent", "pi"):
        folder = root / ("cogent-evidence/transcripts" if agent == "cogent" else "pi/sessions")
        for path in sorted(folder.glob("*.jsonl")):
            for entry in read_jsonl(path):
                message = entry.get("message") or {}
                if entry.get("type") != "message" or message.get("role") != "assistant":
                    continue
                usage = message.get("usage")
                if usage is None or is_unmetered_pi_error_message(message):
                    continue
                cached = _tokens(usage["cacheRead"]) + _tokens(usage["cacheWrite"])
                responses.append(ResponseUsage(
                    _tokens(usage["input"]) + cached, cached, _tokens(usage["output"]),
                    _optional_tokens(usage.get("reasoning")), message.get("responseId"),
                ))
    elif agent == "deepseek-harness":
        for entry in read_jsonl(root / "dsh-events.jsonl"):
            if entry.get("type") != "status" or entry.get("usage") is None:
                continue
            usage = entry["usage"]
            cached = _tokens(usage.get("cacheReadTokens", 0)) + _tokens(usage.get("cacheWriteTokens", 0))
            responses.append(ResponseUsage(
                _tokens(usage["inputTokens"]) + cached, cached, _tokens(usage["outputTokens"]),
                _optional_tokens(usage.get("reasoningTokens")),
            ))
    elif agent == "zcode":
        results = []
        for entry in read_jsonl(root / "zcode.jsonl"):
            if entry.get("type") == "result" and entry.get("usage") is not None:
                results.append(entry["usage"])
            # 同一笔用量还会出现在会话快照中。只取请求完成事件。
            payload = entry.get("payload") or {}
            if entry.get("type") != "session.updated" or payload.get("type") != "model_request_completed":
                continue
            usage = payload.get("usage")
            if usage is None:
                continue
            responses.append(ResponseUsage(
                _tokens(usage["inputTokens"]),
                _tokens(usage.get("cacheReadTokens", 0)) + _tokens(usage.get("cacheWriteTokens", 0)),
                _tokens(usage["outputTokens"]), _optional_tokens(usage.get("reasoningTokens")),
            ))
        if len(results) != 1:
            raise ValueError(f"expected one ZCode final usage record, found {len(results)}")
        usage = results[0]
        cached = _tokens(usage["cacheReadTokens"]) + _tokens(usage.get("cacheWriteTokens", 0))
        total_input = _tokens(usage["inputTokens"])
        if cached > total_input:
            raise ValueError("cached tokens exceed total input")
        # 老版只有最终账单，保留原有总量校验口径。
        return {
            "n_input_tokens": total_input,
            "n_cache_tokens": cached,
            "n_output_tokens": _tokens(usage["outputTokens"]),
            "n_reasoning_tokens": _optional_tokens(usage.get("reasoningTokens")),
            "metered_count": _optional_tokens(usage.get("modelRequestCount")),
        }, responses
    else:
        raise ValueError(f"unsupported client trace format: {agent}")
    if not responses:
        raise ValueError("no metered responses in client trace")
    reasoning = [r.reasoning for r in responses if r.reasoning is not None]
    return {
        "n_input_tokens": sum(r.prompt for r in responses),
        "n_cache_tokens": sum(r.cached for r in responses),
        "n_output_tokens": sum(r.output for r in responses),
        "n_reasoning_tokens": sum(reasoning) if len(reasoning) == len(responses) else None,
        "metered_count": len(responses),
    }, responses


def trace_response_stats(trial_dir: Path, agent: str) -> dict[str, int | None]:
    return trace_response_usage(trial_dir, agent)[0]


def trace_usage(trial_dir: Path, agent: str) -> dict[str, int | None]:
    stats = trace_response_stats(trial_dir, agent)
    return {k: v for k, v in stats.items() if k != "metered_count"}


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
