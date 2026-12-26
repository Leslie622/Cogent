"""Convert Cogent raw pi JSONL transcripts into validated Harbor ATIF trajectories.

Reuses Harbor 0.31.0's built-in ``Pi`` converter (``_read_events``,
``_active_session_events``, ``_convert_session_events_to_trajectory``) instead
of re-implementing session-to-ATIF parsing. Because those helpers are private
upstream methods, ``evals/tests/test_cogent_atif.py`` pins their behavior against
normal, timeout/abort, truncated-line, Cogent-custom, and multi-session fixtures.
"""

from __future__ import annotations

import json
import re
from pathlib import Path
from typing import Any

from harbor.agents.installed.pi import Pi
from harbor.models.trajectories.trajectory import Trajectory


_NUMERIC_PREFIX_RE = re.compile(r"^(\d+)-")


class _CogentPiConverter(Pi):
    """Thin subclass giving Harbor's Pi converter Cogent's identity & version."""

    def __init__(self, logs_dir: Path, agent_version: str, model_name: str | None) -> None:
        self.logs_dir = logs_dir
        self._cogent_version = agent_version
        self.model_name = model_name

    @staticmethod
    def name() -> str:
        return "cogent"

    def version(self) -> str | None:
        return self._cogent_version


def _sort_transcripts(transcript_dir: Path) -> list[Path]:
    files = [p for p in transcript_dir.glob("*.jsonl") if p.is_file()]

    def sort_key(p: Path) -> tuple[int, int, str]:
        m = _NUMERIC_PREFIX_RE.match(p.name)
        return (0, int(m.group(1)), p.name) if m else (1, 0, p.name)

    return sorted(files, key=sort_key)


def _extract_session_metadata(events: list[tuple[int, dict[str, Any]]]) -> tuple[list[tuple[int, str]], dict[str, int]]:
    thinking_changes: list[tuple[int, str]] = []
    custom_counts: dict[str, int] = {}
    for position, event in events:
        et = event.get("type")
        if et == "thinking_level_change":
            lvl = event.get("thinkingLevel")
            if isinstance(lvl, str) and lvl:
                thinking_changes.append((position, lvl))
        elif et == "custom":
            ctype = str(event.get("customType") or "custom")
            custom_counts[ctype] = custom_counts.get(ctype, 0) + 1
    return thinking_changes, custom_counts


def _annotate_thinking_levels(
    trajectory: Trajectory,
    events: list[tuple[int, dict[str, Any]]],
    thinking_changes: list[tuple[int, str]],
) -> None:
    if not thinking_changes:
        return
    pos_by_event_id: dict[str, int] = {}
    for position, event in events:
        eid = event.get("id")
        if isinstance(eid, str) and eid:
            pos_by_event_id[eid] = position

    for step in trajectory.steps:
        if step.source != "agent":
            continue
        extra = step.extra or {}
        eid = extra.get("pi_event_id")
        if not isinstance(eid, str) or eid not in pos_by_event_id:
            continue
        pos = pos_by_event_id[eid]
        active: str | None = None
        for ch_pos, lvl in thinking_changes:
            if ch_pos <= pos:
                active = lvl
            else:
                break
        if active is not None:
            step.reasoning_effort = active


def _convert_single_jsonl(
    converter: _CogentPiConverter,
    jsonl_path: Path,
    *,
    is_subagent: bool = False,
) -> Trajectory | None:
    raw_events = list(converter._read_events(jsonl_path))
    if not raw_events:
        return None
    active_events = converter._active_session_events(raw_events)
    thinking_changes, custom_counts = _extract_session_metadata(active_events)
    traj = converter._convert_session_events_to_trajectory(active_events, copied_until=0)
    if traj is None:
        return None
    _annotate_thinking_levels(traj, active_events, thinking_changes)
    extra = dict(traj.extra or {})
    extra["cogent_transcript_file"] = jsonl_path.name
    extra["cogent_is_subagent"] = is_subagent
    if thinking_changes:
        extra["requested_thinking_levels"] = [lvl for _, lvl in thinking_changes]
    if custom_counts:
        extra["cogent_custom_events"] = custom_counts
    # Check whether the source file ended with a truncated/unparseable line (e.g. crash/timeout).
    non_empty_lines = [ln for ln in jsonl_path.read_text(encoding="utf-8", errors="ignore").splitlines() if ln.strip()]
    skipped_lines = len(non_empty_lines) - len(raw_events)
    if skipped_lines > 0:
        extra["skipped_invalid_jsonl_lines"] = skipped_lines
    traj.extra = extra
    return Trajectory.model_validate(traj.to_json_dict())


def convert_cogent_transcripts_to_trajectory(
    transcript_dir: Path,
    *,
    logs_dir: Path,
    agent_version: str = "dev",
    model_name: str | None = None,
    raw_jsonl_paths: list[str] | None = None,
) -> Trajectory | None:
    """Convert Cogent's archived pi JSONL transcripts into one validated ATIF Trajectory.

    The primary session becomes the root trajectory; additional transcripts
    (e.g. subagent runs) are converted with the same Harbor Pi converter and
    attached to ``subagent_trajectories`` without double-counting ``final_metrics``.
    """
    if not transcript_dir.is_dir():
        return None
    files = _sort_transcripts(transcript_dir)
    if not files:
        return None

    converter = _CogentPiConverter(
        logs_dir=logs_dir,
        agent_version=agent_version,
        model_name=model_name,
    )
    main_traj: Trajectory | None = None
    sub_trajs: list[Trajectory] = []
    for idx, path in enumerate(files):
        is_sub = idx > 0
        if raw_jsonl_paths and idx < len(raw_jsonl_paths):
            is_sub = "/subagents/" in raw_jsonl_paths[idx].replace("\\", "/") or idx > 0
        converted = _convert_single_jsonl(converter, path, is_subagent=is_sub)
        if converted is None:
            continue
        if main_traj is None:
            main_traj = converted
        else:
            if not converted.trajectory_id:
                sid = converted.session_id if converted.session_id and converted.session_id != "unknown" else f"subagent-{idx}"
                converted.trajectory_id = f"{sid}" if idx == 1 else f"{sid}-{idx}"
            sub_trajs.append(converted)

    if main_traj is None:
        return None
    if sub_trajs:
        main_traj.subagent_trajectories = sub_trajs
        all_trajs = [main_traj, *sub_trajs]
        extra = dict(main_traj.extra or {})
        extra["combined_all_sessions"] = {
            "session_count": len(all_trajs),
            "total_prompt_tokens": sum((t.final_metrics.total_prompt_tokens or 0) for t in all_trajs if t.final_metrics),
            "total_completion_tokens": sum((t.final_metrics.total_completion_tokens or 0) for t in all_trajs if t.final_metrics),
            "total_cached_tokens": sum((t.final_metrics.total_cached_tokens or 0) for t in all_trajs if t.final_metrics),
            "total_reasoning_tokens": sum(
                int((t.final_metrics.extra or {}).get("reasoning_tokens") or 0)
                for t in all_trajs
                if t.final_metrics
            ),
        }
        main_traj.extra = extra
        main_traj.notes = (
            (main_traj.notes + " " if main_traj.notes else "")
            + "final_metrics covers the main session; combined_all_sessions in extra sums main + subagent_trajectories."
        )
    return Trajectory.model_validate(main_traj.to_json_dict())


def write_cogent_trajectory(
    logs_dir: Path,
    *,
    agent_version: str = "dev",
    model_name: str | None = None,
) -> Path | None:
    """Convert ``logs_dir/cogent-evidence/transcripts`` into ``logs_dir/trajectory.json``."""
    ev_dir = logs_dir / "cogent-evidence"
    ev_path = ev_dir / "evidence.json"
    raw_paths: list[str] | None = None
    if ev_path.is_file():
        try:
            ev = json.loads(ev_path.read_text(encoding="utf-8"))
            if isinstance(ev.get("rawJsonlPaths"), list):
                raw_paths = [str(p) for p in ev["rawJsonlPaths"]]
        except Exception:
            raw_paths = None
    traj = convert_cogent_transcripts_to_trajectory(
        ev_dir / "transcripts",
        logs_dir=logs_dir,
        agent_version=agent_version,
        model_name=model_name,
        raw_jsonl_paths=raw_paths,
    )
    if traj is None:
        return None
    out = logs_dir / "trajectory.json"
    out.write_text(json.dumps(traj.to_json_dict(), indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
    return out
