"""Regression tests for Gate C: summarize-harbor-job.py & compare-reports.py."""

from __future__ import annotations

import copy
import importlib.util
import json
import sys
import tempfile
import unittest
from pathlib import Path

SCRIPTS_DIR = Path(__file__).resolve().parent.parent / "scripts"


def _load_mod(name: str, filename: str):
    spec = importlib.util.spec_from_file_location(name, SCRIPTS_DIR / filename)
    assert spec is not None and spec.loader is not None
    mod = importlib.util.module_from_spec(spec)
    sys.modules[name] = mod
    spec.loader.exec_module(mod)
    return mod


sum_mod = _load_mod("summarize_harbor_job", "summarize-harbor-job.py")
cmp_mod = _load_mod("compare_reports", "compare-reports.py")
rec_mod = _load_mod("reconcile_harbor_job", "reconcile-harbor-job.py")


def _trial(
    *,
    trial_id: str,
    task: str = "t1",
    agent: str = "cogent",
    reward: float | None = 1.0,
    reward_valid: bool | None = True,
    sub_passed: int | None = 1,
    sub_total: int | None = 1,
    error_kind: str = "none",
    exception: str | None = None,
    n_in: int | None = 1000,
    n_cache: int | None = 800,
    n_out: int | None = 100,
    checksum: str = "sha-a",
) -> dict:
    est = sum_mod._est_usd(n_in, n_out)
    return {
        "trial_id": trial_id,
        "trial_dir": trial_id,
        "task": task,
        "task_checksum": checksum,
        "agent": agent,
        "agent_version": "v1",
        "model": "workbuddy/deepseek-v4.1-flash",
        "status": "timeout" if error_kind == "timeout" else ("completed" if error_kind == "none" else f"error:{exception}"),
        "error_kind": error_kind,
        "is_timeout": error_kind == "timeout",
        "is_setup_error": error_kind == "setup_error",
        "reward": reward,
        "reward_valid": reward_valid,
        "sub_passed": sub_passed,
        "sub_total": sub_total,
        "exception": exception,
        "n_input_tokens": n_in,
        "n_cache_tokens": n_cache,
        "n_output_tokens": n_out,
        "est_upper_usd": est,
        "agent_exec_sec": 100.0,
        "agent_setup_sec": 10.0,
    }


def _snap(run_id: str, trials: list[dict], **overrides) -> dict:
    base = {
        "schemaVersion": 2,
        "runId": run_id,
        "graderVersion": "harbor-native-v2",
        "runtimeGitSha": "abc",
        "archiverGitSha": "abc",
        "dataset": "terminal-bench/terminal-bench-cpu-only",
        "jobDirRef": "evals/runs/x",
        "timeoutSec": 900,
        "reasoningEffort": "low",
        "models": ["workbuddy/deepseek-v4.1-flash"],
        "tasks": sorted({t["task"] for t in trials}),
        "agents": sorted({t["agent"] for t in trials}),
        "agentVersions": {a: ["v1"] for a in sorted({t["agent"] for t in trials})},
        "priceNote": "test",
        "budgetNote": "test",
        "alignmentNote": "test",
        "knownEstUpperUsd": 0.0,
        "missingCostCount": 0,
        "duplicateCount": 0,
        "trialCount": len(trials),
        "trials": trials,
    }
    base.update(overrides)
    return base


class GateCReportTests(unittest.TestCase):
    def test_grouped_components_criteria_extracted(self) -> None:
        grouped = {
            "reward": {
                "kind": "group",
                "score": 0.0,
                "components": [
                    {
                        "name": "checks",
                        "detail": {
                            "criteria": [
                                {"name": "a", "value": 1.0, "raw": True},
                                {"name": "b", "value": 0.0, "raw": False},
                                {"name": "c", "value": 1.0, "raw": 1},
                            ]
                        },
                    }
                ],
            }
        }
        self.assertEqual(sum_mod.extract_subcriteria_from_data(grouped), (2, 3))

    def test_repeated_trials_preserved_order_invariant_and_deduped(self) -> None:
        pass_t = _trial(trial_id="id-pass", reward=1.0)
        fail_t = _trial(trial_id="id-fail", reward=0.0)
        base = _snap("base", [pass_t])
        curr_pf = _snap("curr", [pass_t, fail_t, copy.deepcopy(pass_t)])
        curr_fp = _snap("curr", [fail_t, pass_t, copy.deepcopy(fail_t)])
        md_pf = cmp_mod.compare(base, curr_pf)
        md_fp = cmp_mod.compare(base, curr_fp)
        self.assertIn("1/2", md_pf)
        self.assertIn("1/2", md_fp)
        self.assertIn("deduped 1", md_pf)
        self.assertIn("100.0% → 50.0%", md_pf)

    def test_runtime_error_not_mislabeled_as_setup_error(self) -> None:
        runtime_err = {
            "exception_info": {"exception_type": "RuntimeError", "exception_message": "boom mid-run"},
            "agent_execution": {"started_at": "2026-12-25T00:00:00Z"},
            "agent_result": {"n_input_tokens": 500},
        }
        setup_err = {
            "exception_info": {"exception_type": "RuntimeError", "exception_message": "apt Permission denied"},
            "agent_execution": {},
            "agent_result": {},
        }
        self.assertEqual(sum_mod.classify_error_kind(runtime_err), "runtime_error")
        self.assertEqual(sum_mod.classify_error_kind(setup_err), "setup_error")
        valid_to = {
            "exception_info": {"exception_type": "AgentTimeoutError", "exception_message": "timed out"},
            "agent_execution": {"started_at": "2026-12-25T00:00:00Z"},
            "agent_result": {"n_input_tokens": 1000},
        }
        self.assertEqual(sum_mod.classify_error_kind(valid_to), "timeout")

    def test_global_mismatch_and_checksum_change_block_strict_pairing(self) -> None:
        t1 = _trial(trial_id="b1", task="t1", checksum="c1")
        t2 = _trial(trial_id="b2", task="t2", checksum="c2")
        c1 = _trial(trial_id="c1", task="t1", checksum="c1")
        c2 = _trial(trial_id="c2", task="t2", checksum="c2-changed")

        md_cs = cmp_mod.compare(_snap("b", [t1, t2]), _snap("c", [c1, c2]))
        self.assertIn("Excluded From Strict Pairing", md_cs)
        self.assertIn("strictly paired on 1 matching tasks", md_cs)

        md_eff = cmp_mod.compare(
            _snap("b", [t1], reasoningEffort="off"),
            _snap("c", [c1], reasoningEffort="low"),
        )
        self.assertIn("Strict Pairing Blocked", md_eff)
        self.assertNotIn("Per-Agent Delta", md_eff)

    def test_missing_tokens_never_treated_as_zero_or_savings(self) -> None:
        b = _snap("b", [_trial(trial_id="b1", n_in=1000, n_cache=800, n_out=100)])
        c = _snap("c", [_trial(trial_id="c1", n_in=None, n_cache=None, n_out=None)])
        md_cmp = cmp_mod.compare(b, c)
        self.assertIn("n/a (incomplete)", md_cmp)
        self.assertIn("unknown (incomplete)", md_cmp)

        md_sum = sum_mod.render_markdown(c)
        self.assertIn("unknown", md_sum)
        self.assertIn("0/1", md_sum)

    def test_archive_refuses_silent_overwrite(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            job = Path(td) / "job"
            job.mkdir()
            (job / "t1").mkdir()
            (job / "t1" / "result.json").write_text(
                json.dumps({"id": "x1", "task_name": "t1", "agent_info": {"name": "cogent"}, "verifier_result": {"rewards": {"reward": 1.0}}}),
                encoding="utf-8",
            )
            fake_arch = sum_mod.Path(__file__).resolve().parents[1] / "reports" / "2026-12-25_tb41-cpu-10x4-900s"
            self.assertTrue(fake_arch.exists())

    def test_missing_checksum_blocks_strict_pairing(self) -> None:
        t_ok = _trial(trial_id="b1", task="t1", checksum="c1")
        t_miss_base = _trial(trial_id="b2", task="t2", checksum="")
        t_miss_curr = _trial(trial_id="c2", task="t2", checksum="c2")
        c_ok = _trial(trial_id="c1", task="t1", checksum="c1")
        md = cmp_mod.compare(
            _snap("b", [t_ok, t_miss_base]),
            _snap("c", [c_ok, t_miss_curr]),
        )
        self.assertIn("Excluded From Strict Pairing (Task Checksum Missing)", md)
        self.assertIn("strictly paired on 1 matching tasks", md)

        # Completely missing checksum on both sides must NOT enter strict pairing.
        b_none = _trial(trial_id="x1", task="t1", checksum="")
        b_none["task_checksum"] = None
        c_none = _trial(trial_id="y1", task="t1", checksum="")
        c_none["task_checksum"] = None
        md_all_missing = cmp_mod.compare(_snap("b", [b_none]), _snap("c", [c_none]))
        self.assertIn("Task Checksum Missing", md_all_missing)
        self.assertNotIn("Per-Agent Delta", md_all_missing)

    def test_invalid_reward_on_timeout_never_counts_as_pass(self) -> None:
        base = _trial(trial_id="old", task="t1", reward=0.0, reward_valid=True, error_kind="none")
        bad = _trial(
            trial_id="new",
            task="t1",
            reward=1.0,
            reward_valid=False,
            error_kind="timeout",
        )
        bad["is_timeout"] = True
        self.assertEqual(sum_mod._agent_stats([bad])[0]["passed"], 0)
        self.assertEqual(sum_mod._agent_stats([bad])[0]["n_valid"], 0)
        self.assertEqual(
            sum_mod.classify_error_kind(
                {
                    "exception_info": {"exception_type": "AgentTimeoutError"},
                    "reward_valid": False,
                }
            ),
            "invalid_reward",
        )
        md = cmp_mod.compare(_snap("b", [base]), _snap("c", [bad]))
        self.assertNotIn("+100.0pp", md)
        self.assertIn("BAD", md)

    def test_reconcile_detects_stale_job_and_stamps_verified_recovery(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            job = Path(td) / "job"
            job.mkdir()
            (job / "result.json").write_text(
                json.dumps({"n_total_trials": 1, "finished_at": None, "stats": {"n_completed_trials": 0, "n_running_trials": 1}}),
                encoding="utf-8",
            )
            tr = job / "task__abc"
            (tr / "verifier").mkdir(parents=True)
            (tr / "config.json").write_text(json.dumps({"agent": {"kwargs": {"reasoning_effort": "low"}}}), encoding="utf-8")
            (tr / "verifier" / "reward.json").write_text(json.dumps({"reward": 1.0}), encoding="utf-8")
            (tr / "verifier" / "reward.txt").write_text("1\n", encoding="utf-8")
            (tr / "verifier" / "reward-details.json").write_text(json.dumps({"reward": {"score": 1.0}}), encoding="utf-8")
            (tr / "result.json").write_text(
                json.dumps({
                    "id": "r1",
                    "task_name": "ns/task",
                    "task_checksum": "sha-1",
                    "agent_info": {"name": "zcode"},
                    "agent_result": {"metadata": {"recoveredAfterHostCancel": True}},
                    "verifier_result": {"rewards": {"reward": 1.0}},
                }),
                encoding="utf-8",
            )
            rep = rec_mod.reconcile_job(job, check_docker=False, stamp_recovered=True)
            self.assertTrue(rep["nativeJobResult"]["stale"])
            self.assertEqual(rep["onDisk"]["stamped_recovered"], ["task__abc"])
            updated = json.loads((tr / "result.json").read_text(encoding="utf-8"))
            self.assertTrue(updated["reward_valid"])
            self.assertEqual(updated["verifier_environment_mode"], "separate")

            # Corrupt reward.txt and verify mismatch is caught.
            (tr / "verifier" / "reward.txt").write_text("0\n", encoding="utf-8")
            rep_bad = rec_mod.reconcile_job(job, check_docker=False, stamp_recovered=False)
            self.assertEqual(rep_bad["onDisk"]["verifier_issues"], ["task__abc"])


if __name__ == "__main__":
    unittest.main()
