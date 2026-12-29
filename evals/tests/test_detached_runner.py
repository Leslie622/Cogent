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
    def test_stale_expansion_plan_is_rejected_before_starting_a_job(self) -> None:
        with tempfile.TemporaryDirectory() as td, patch.object(runner_mod.subprocess, "run") as run:
            with self.assertRaisesRegex(RuntimeError, "predates the time limit notice"):
                runner_mod._run_one_job(
                    plan={"batch": "m1-low-12x3x3"},
                    batch_dir=Path(td),
                    entry={"job": "nextjs-performance-r3"},
                    archive_prefix="test",
                    use_proxy=True,
                    install_only=False,
                    listen_port=3426,
                )
            run.assert_not_called()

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

    def test_verify_trial_versions_and_atif_rejects_mismatch_and_missing_trajectory(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            job_dir = Path(td)
            tdir = job_dir / "t1"
            (tdir / "agent").mkdir(parents=True)
            entry = {"trials": [{"agent": "pi", "version": "1.5.2"}]}
            row = {"trial_dir": "t1", "agent": "pi", "agent_version": "1.5.1", "error_kind": "none"}
            with self.assertRaisesRegex(RuntimeError, "agent_version mismatch"):
                runner_mod.verify_trial_versions_and_atif(job_dir, entry, [row])

            row_ok_ver = {**row, "agent_version": "1.5.2"}
            with self.assertRaisesRegex(RuntimeError, "missing ATIF trajectory.json"):
                runner_mod.verify_trial_versions_and_atif(job_dir, entry, [row_ok_ver])

            # Setup error has no execution trajectory and is allowed to lack trajectory.json.
            row_setup = {**row_ok_ver, "error_kind": "setup_error"}
            runner_mod.verify_trial_versions_and_atif(job_dir, entry, [row_setup])

    def test_windows_pid_reuse_guard_rejects_mismatched_exe_and_late_creation(self) -> None:
        import os

        if os.name != "nt":
            self.skipTest("Windows PID reuse guard test")
        pid = os.getpid()
        self.assertTrue(runner_mod.is_pid_alive(pid))
        self.assertFalse(runner_mod.is_pid_alive(pid, expected_exe_names=("msedge.exe",)))
        self.assertFalse(
            runner_mod.is_pid_alive(pid, expected_started_at="2020-01-01T00:00:00+00:00")
        )
        self.assertFalse(
            runner_mod._state_process_alive(
                {"status": "failed", "worker_pid": pid, "started_at": "2020-01-01T00:00:00+00:00"}
            )
        )


if __name__ == "__main__":
    unittest.main()
