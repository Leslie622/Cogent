"""Pure-stdlib helpers for inspecting Pi session/output traces and upstream stream errors.

Shared by ``evals/harbor/pi_agent.py`` (runtime detection) and
``evals/scripts/harbor_evidence.py`` / ``summarize-harbor-job.py`` (archiving and
evidence verification) so both layers apply the exact same rules:
- Zero-token assistant stubs emitted with ``stopReason == "error"`` or ``"aborted"``
  are never counted as metered model responses.
- Unrecovered upstream stream/API errors (e.g. ``auto_retry_end`` with
  ``success: false`` or a terminal assistant ``stopReason: "error"``) are
  surfaced as structured Harbor API/network errors rather than silent ``reward=0``
  product failures.
"""

from __future__ import annotations

import json
import re
from collections.abc import Iterable
from pathlib import Path
from typing import Any

_ABORTED_ERROR_MESSAGE = "This operation was aborted"

_PI_ERROR_CLASSIFIERS: tuple[tuple[re.Pattern[str], str], ...] = (
    (re.compile(r"rate.?limit|too many requests|\b429\b", re.IGNORECASE), "ApiRateLimitError"),
    (
        re.compile(r"usage limit|quota|credit balance|unpaid invoice|no credits remaining", re.IGNORECASE),
        "ApiUsageLimitError",
    ),
    (
        re.compile(r"context.?window|prompt is too long|exceeds.*maximum.*tokens", re.IGNORECASE),
        "ContextWindowExceededError",
    ),
    (
        re.compile(r"unauthorized|\b401\b|invalid.?api.?key|authentication|not logged in", re.IGNORECASE),
        "AgentAuthenticationError",
    ),
    (
        re.compile(
            r"ECONNRESET|socket connection was closed|connection closed|connection lost|"
            r"stream closed|unexpected eof",
            re.IGNORECASE,
        ),
        "ApiConnectionClosedError",
    ),
    (
        re.compile(r"\b50[234]\b|overloaded|service unavailable|bad gateway|gateway timeout", re.IGNORECASE),
        "ApiOverloadedError",
    ),
    (re.compile(r"\b500\b|internal server error|server error", re.IGNORECASE), "ApiInternalServerError"),
    (
        re.compile(r"timed out|timeout|ECONNREFUSED|ENOTFOUND|ETIMEDOUT|SSL_|TLS", re.IGNORECASE),
        "NetworkConnectionError",
    ),
)


def _is_zero_or_none(value: Any) -> bool:
    if value is None:
        return True
    return isinstance(value, (int, float)) and not isinstance(value, bool) and value == 0


def is_unmetered_pi_error_message(message: dict[str, Any]) -> bool:
    """Return True for zero-token error/aborted stubs that do not represent a metered call."""
    if message.get("role") != "assistant":
        return False
    if message.get("stopReason") not in ("error", "aborted"):
        return False
    usage = message.get("usage")
    if not isinstance(usage, dict):
        return True
    return all(
        _is_zero_or_none(usage.get(key))
        for key in ("input", "output", "cacheRead", "cacheWrite", "reasoning", "totalTokens")
    )


def classify_pi_error_name(error_message: str) -> str:
    """Map a Pi upstream error message to Harbor's canonical exception class name."""
    for pattern, exc_name in _PI_ERROR_CLASSIFIERS:
        if pattern.search(error_message):
            return exc_name
    return "UnknownApiError"


def inspect_pi_output_lines(lines: Iterable[str]) -> str | None:
    """Inspect Pi ``--mode json`` output lines for an unrecovered terminal error."""
    last_terminal_error: str | None = None
    for raw_line in lines:
        line = raw_line.strip()
        if not line.startswith("{"):
            continue
        try:
            event = json.loads(line)
        except ValueError:
            continue
        if not isinstance(event, dict):
            continue
        ev_type = event.get("type")
        if ev_type == "message_end":
            message = event.get("message")
            if not isinstance(message, dict) or message.get("role") != "assistant":
                continue
            stop_reason = message.get("stopReason")
            err_msg = message.get("errorMessage")
            if stop_reason == "error" and err_msg != _ABORTED_ERROR_MESSAGE:
                last_terminal_error = str(err_msg or "pi assistant terminated with stopReason=error")
            elif stop_reason not in (None, "pending"):
                last_terminal_error = None
        elif ev_type == "auto_retry_end":
            if event.get("success") is False:
                last_terminal_error = str(
                    event.get("finalError") or last_terminal_error or "pi auto_retry exhausted"
                )
            elif event.get("success") is True:
                last_terminal_error = None
    return last_terminal_error


def _inspect_session_terminal_error(session_dir: Path) -> str | None:
    if not session_dir.is_dir():
        return None
    session_files = sorted(
        session_dir.glob("*.jsonl"),
        key=lambda p: (p.stat().st_mtime_ns, p.name),
    )
    if not session_files:
        return None
    last_assistant: dict[str, Any] | None = None
    with session_files[-1].open(encoding="utf-8-sig", errors="replace") as stream:
        for raw_line in stream:
            line = raw_line.strip()
            if not line.startswith("{"):
                continue
            try:
                entry = json.loads(line)
            except ValueError:
                continue
            if not isinstance(entry, dict) or entry.get("type") != "message":
                continue
            message = entry.get("message")
            if isinstance(message, dict) and message.get("role") == "assistant":
                last_assistant = message
    if last_assistant is None:
        return None
    if last_assistant.get("stopReason") == "error" and last_assistant.get("errorMessage") != _ABORTED_ERROR_MESSAGE:
        return str(last_assistant.get("errorMessage") or "pi assistant terminated with stopReason=error")
    return None


def inspect_pi_terminal_error(agent_dir: Path) -> str | None:
    """Return the upstream error message if a Pi run ended in an unrecovered error, else None."""
    output_file = agent_dir / "pi.txt"
    if output_file.is_file():
        with output_file.open(encoding="utf-8-sig", errors="replace") as stream:
            err = inspect_pi_output_lines(stream)
        if err is not None:
            return err
    return _inspect_session_terminal_error(agent_dir / "pi" / "sessions")


def pi_session_has_metered_usage(agent_dir: Path) -> bool | None:
    """Return True if Pi session logs contain >=1 metered call, False if 0, None if no session logs."""
    session_dir = agent_dir / "pi" / "sessions"
    if not session_dir.is_dir():
        return None
    session_files = sorted(session_dir.glob("*.jsonl"))
    if not session_files:
        return None
    for path in session_files:
        with path.open(encoding="utf-8-sig", errors="replace") as stream:
            for raw_line in stream:
                line = raw_line.strip()
                if not line.startswith("{"):
                    continue
                try:
                    entry = json.loads(line)
                except ValueError:
                    continue
                if not isinstance(entry, dict):
                    continue
                ev_type = entry.get("type")
                if ev_type in ("compaction", "branch_summary") and isinstance(entry.get("usage"), dict):
                    if not all(
                        _is_zero_or_none(entry["usage"].get(k))
                        for k in ("input", "output", "cacheRead", "cacheWrite", "totalTokens")
                    ):
                        return True
                    continue
                if ev_type != "message":
                    continue
                message = entry.get("message")
                if not isinstance(message, dict):
                    continue
                usage = message.get("usage")
                if not isinstance(usage, dict):
                    continue
                if message.get("role") == "assistant":
                    if not is_unmetered_pi_error_message(message):
                        return True
                elif message.get("role") == "toolResult":
                    if not all(
                        _is_zero_or_none(usage.get(k))
                        for k in ("input", "output", "cacheRead", "cacheWrite", "totalTokens")
                    ):
                        return True
    return False
