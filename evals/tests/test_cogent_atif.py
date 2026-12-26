"""Offline acceptance tests for Cogent -> Harbor ATIF trajectory conversion."""

from __future__ import annotations

import json
import sys
import tempfile
import unittest
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(REPO_ROOT))

from evals.harbor.cogent_atif import convert_cogent_transcripts_to_trajectory, write_cogent_trajectory
from harbor.models.trajectories.trajectory import Trajectory


def _session_lines(session_id: str, level: str, messages: list[dict], *, custom: bool = False) -> list[str]:
    lines = [
        json.dumps({"type": "session", "id": session_id, "cwd": "/app", "timestamp": "2026-12-26T01:00:00Z"}),
        json.dumps({"type": "model_change", "id": "m1", "parentId": None, "provider": "openai", "modelId": "workbuddy/deepseek-v4.1-flash"}),
        json.dumps({"type": "thinking_level_change", "id": "tl1", "parentId": "m1", "thinkingLevel": level}),
    ]
    if custom:
        lines.append(json.dumps({"type": "custom", "id": "c1", "parentId": "tl1", "customType": "cogent.outputs"}))
    parent = "c1" if custom else "tl1"
    for idx, msg in enumerate(messages, 1):
        eid = f"e{idx}"
        lines.append(json.dumps({"type": "message", "id": eid, "parentId": parent, "timestamp": f"2026-12-26T01:00:0{idx}Z", "message": msg}))
        parent = eid
    return lines


class CogentAtifTests(unittest.TestCase):
    def test_timeout_abort_truncated_line_and_custom_events(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            logs_dir = Path(td)
            tdir = logs_dir / "cogent-evidence" / "transcripts"
            tdir.mkdir(parents=True)
            lines = _session_lines(
                "sess-timeout",
                "low",
                [
                    {"role": "user", "content": "solve task"},
                    {
                        "role": "assistant",
                        "content": [{"type": "thinking", "thinking": "checking"}, {"type": "text", "text": "partial"}],
                        "stopReason": "aborted",
                        "usage": {"input": 100, "cacheRead": 50, "cacheWrite": 0, "output": 20, "reasoning": 10},
                    },
                    # Empty aborted assistant turn should be skipped cleanly by Harbor's Pi converter.
                    {
                        "role": "assistant",
                        "content": [],
                        "stopReason": "aborted",
                        "usage": {"input": 0, "cacheRead": 0, "cacheWrite": 0, "output": 0, "reasoning": 0},
                    },
                ],
                custom=True,
            )
            lines.append('{"type": "message", "truncated": ')
            (tdir / "1-main.jsonl").write_text("\n".join(lines) + "\n", encoding="utf-8")

            out = write_cogent_trajectory(logs_dir, agent_version="dev", model_name="openai/workbuddy/deepseek-v4.1-flash")
            self.assertIsNotNone(out)
            traj = Trajectory.model_validate_json(out.read_text(encoding="utf-8"))
            self.assertEqual(traj.agent.name, "cogent")
            self.assertEqual(traj.final_metrics.total_prompt_tokens, 150)
            self.assertEqual(traj.final_metrics.total_cached_tokens, 50)
            self.assertEqual(traj.final_metrics.total_completion_tokens, 20)
            self.assertEqual(traj.extra["cogent_custom_events"], {"cogent.outputs": 1})
            self.assertEqual(traj.extra["skipped_invalid_jsonl_lines"], 1)
            agent_steps = [s for s in traj.steps if s.source == "agent"]
            self.assertEqual(len(agent_steps), 1)
            self.assertEqual(agent_steps[0].reasoning_effort, "low")
            self.assertEqual(agent_steps[0].extra["stop_reason"], "aborted")

    def test_multi_session_subagent_attached_without_double_counting_final_metrics(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            logs_dir = Path(td)
            tdir = logs_dir / "cogent-evidence" / "transcripts"
            tdir.mkdir(parents=True)
            main_lines = _session_lines(
                "sess-main",
                "low",
                [
                    {"role": "user", "content": "main task"},
                    {"role": "assistant", "content": [{"type": "text", "text": "done"}], "stopReason": "stop", "usage": {"input": 100, "cacheRead": 20, "cacheWrite": 0, "output": 10, "reasoning": 4}},
                ],
            )
            sub_lines = _session_lines(
                "sess-sub",
                "low",
                [
                    {"role": "user", "content": "sub task"},
                    {"role": "assistant", "content": [{"type": "text", "text": "sub done"}], "stopReason": "stop", "usage": {"input": 40, "cacheRead": 10, "cacheWrite": 0, "output": 5, "reasoning": 2}},
                ],
            )
            (tdir / "1-main.jsonl").write_text("\n".join(main_lines) + "\n", encoding="utf-8")
            (tdir / "2-sub.jsonl").write_text("\n".join(sub_lines) + "\n", encoding="utf-8")

            traj = convert_cogent_transcripts_to_trajectory(
                tdir,
                logs_dir=logs_dir,
                agent_version="dev",
                model_name="openai/workbuddy/deepseek-v4.1-flash",
                raw_jsonl_paths=["/tmp/pi/sessions/main.jsonl", "/tmp/pi/subagents/sub.jsonl"],
            )
            self.assertIsNotNone(traj)
            self.assertEqual(traj.final_metrics.total_prompt_tokens, 120)
            self.assertEqual(len(traj.subagent_trajectories or []), 1)
            self.assertEqual(traj.subagent_trajectories[0].final_metrics.total_prompt_tokens, 50)
            self.assertEqual(traj.extra["combined_all_sessions"]["total_prompt_tokens"], 170)
            self.assertEqual(traj.extra["combined_all_sessions"]["total_reasoning_tokens"], 6)

    def test_historical_cogent_2x4_transcripts_if_present(self) -> None:
        base = REPO_ROOT / "evals" / "runs" / "harbor-trial" / "trial-tb-cpu-2x4-low-1800s"
        if not base.is_dir():
            self.skipTest("historical 2x4 trial directory not present locally")
        for trial_name in ("embedding-drift-monitor__zVoWqks", "production-planning__A87achM"):
            tdir = base / trial_name
            res = json.loads((tdir / "result.json").read_text(encoding="utf-8"))
            traj = convert_cogent_transcripts_to_trajectory(
                tdir / "agent" / "cogent-evidence" / "transcripts",
                logs_dir=tdir / "agent",
                agent_version=res["agent_info"]["version"],
                model_name=f"openai/{res['agent_info']['model_info']['name']}",
            )
            self.assertIsNotNone(traj, trial_name)
            ar = res["agent_result"]
            self.assertEqual(traj.final_metrics.total_prompt_tokens, ar["n_input_tokens"], trial_name)
            self.assertEqual(traj.final_metrics.total_cached_tokens, ar["n_cache_tokens"], trial_name)
            self.assertEqual(traj.final_metrics.total_completion_tokens, ar["n_output_tokens"], trial_name)
            agent_steps = [s for s in traj.steps if s.source == "agent"]
            self.assertTrue(all(s.reasoning_effort == "low" for s in agent_steps), trial_name)


if __name__ == "__main__":
    unittest.main()
