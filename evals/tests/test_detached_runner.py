"""Unit tests for the detached Harbor runner state, stop flag, and guards."""

from __future__ import annotations

import importlib.util
import json
import sys
import tempfile
import unittest
from argparse import Namespace
from pathlib import Path
from unittest.mock import patch

REPO_ROOT = Path(__file__).resolve().parents[2]
_spec = importlib.util.spec_from_file_location(
    "detached_harbor_runner",
    REPO_ROOT / "evals/scripts/detached-harbor-runner.py",
)
assert _spec and _spec.loader
runner_mod = importlib.util.module_from_spec(_spec)
sys.modules["detached_harbor_runner"] = runner_mod
_spec.loader.exec_module(runner_mod)


class DetachedRunnerTests(unittest.TestCase):
    def test_worker_honors_stop_flag_and_records_atomic_state(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            manifest = root / "plan.json"
            manifest.write_text(
                json.dumps({"batch": "b", "jobs": [{"job": "j1"}, {"job": "j2"}]}),
                encoding="utf-8",
            )
            state_dir = root / "state"
            state_dir.mkdir()
            (state_dir / "stop.flag").write_text("stop\n", encoding="utf-8")
            args = Namespace(
                manifest=manifest,
                state_dir=state_dir,
                start=0,
                end=2,
                archive_prefix="test",
                port=3426,
                no_proxy=True,
                install_only=True,
            )
            with patch.object(runner_mod, "_run_one_job") as mocked:
                rc = runner_mod.run_worker(args)
                self.assertEqual(rc, 0)
                mocked.assert_not_called()
            state = json.loads((state_dir / "state.json").read_text(encoding="utf-8"))
            self.assertEqual(state["status"], "stopped_gracefully")
            self.assertEqual(state["completed"], [])

    def test_worker_stops_immediately_on_job_failure(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            manifest = root / "plan.json"
            manifest.write_text(
                json.dumps({"batch": "b", "jobs": [{"job": "j1"}, {"job": "j2"}]}),
                encoding="utf-8",
            )
            state_dir = root / "state"
            args = Namespace(
                manifest=manifest,
                state_dir=state_dir,
                start=0,
                end=2,
                archive_prefix="test",
                port=3426,
                no_proxy=True,
                install_only=True,
            )
            with patch.object(runner_mod, "_run_one_job", side_effect=[RuntimeError("boom")]) as mocked:
                rc = runner_mod.run_worker(args)
                self.assertEqual(rc, 1)
                self.assertEqual(mocked.call_count, 1)
            state = json.loads((state_dir / "state.json").read_text(encoding="utf-8"))
            self.assertEqual(state["status"], "failed")
            self.assertIn("boom", state["error"])
            self.assertEqual(state["current_job"], "j1")

    def test_launch_refuses_overwrite_of_existing_state(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            manifest = root / "plan.json"
            manifest.write_text('{"jobs": []}', encoding="utf-8")
            state_dir = root / "state"
            state_dir.mkdir()
            (state_dir / "state.json").write_text('{"worker_pid": 99999999}', encoding="utf-8")
            args = Namespace(
                manifest=manifest,
                state_dir=state_dir,
                start=0,
                end=None,
                archive_prefix="test",
                port=3426,
                no_proxy=True,
                install_only=True,
                force_new_state=False,
            )
            with self.assertRaisesRegex(SystemExit, "Refusing to overwrite"):
                runner_mod.cmd_launch(args)


if __name__ == "__main__":
    unittest.main()
