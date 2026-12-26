"""首轮探针回归，验证回放字段与脱敏摘要，无需模型或容器。"""

from __future__ import annotations

import runpy
import unittest
from pathlib import Path

SCRIPT = Path(__file__).resolve().parents[1] / "scripts" / "measure-turn1-payload.py"
measure = runpy.run_path(str(SCRIPT))


class TurnOnePayloadTests(unittest.TestCase):
    def test_replay_retains_low_stream_and_original_user_whitespace(self) -> None:
        body = {
            "model": measure["TARGET_MODEL"], "reasoning_effort": "low",
            "stream": True, "stream_options": {"include_usage": True}, "max_completion_tokens": 128,
            "messages": [
                {"role": "system", "content": "system"},
                {"role": "user", "content": "\nTask <system-reminder>example</system-reminder>\n"},
            ],
            "tools": [{"type": "function", "function": {"name": "test"}}], "tool_choice": "auto",
        }
        metadata, variants = measure["build_replay_variants"](body)
        self.assertEqual(variants["full"], dict(body, max_completion_tokens=1))
        self.assertEqual(metadata["removed_tool_fields"], ["tool_choice", "tools"])
        self.assertEqual(
            variants["no_tools"],
            {key: value for key, value in variants["full"].items() if key not in ("tools", "tool_choice")},
        )
        self.assertEqual(variants["bare_user_only"]["messages"], [{"role": "user", "content": "\nTask \n"}])
        self.assertEqual(body["max_completion_tokens"], 128)
        with self.assertRaisesRegex(ValueError, "low reasoning"):
            measure["build_replay_variants"](dict(body, reasoning_effort="none"))

    def test_tool_digest_distinguishes_same_length_schema_values(self) -> None:
        def analyze(description: str) -> dict:
            body = {
                "tools": [{"type": "function", "function": {"name": "test", "description": description}}],
                "messages": [{"role": "user", "content": "<system-reminder>private note</system-reminder>"}],
                "unrecognized_field": "private value",
            }
            return measure["analyze_body"]({"body": body, "raw_bytes": 10, "raw_chars": 10})

        first = analyze("read")
        second = analyze("copy")
        self.assertEqual(first["tools"][0]["total_bytes"], second["tools"][0]["total_bytes"])
        self.assertNotEqual(first["tools"][0]["canonical_sha256"], second["tools"][0]["canonical_sha256"])
        self.assertNotIn("private", repr(first))
