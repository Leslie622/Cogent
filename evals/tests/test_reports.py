"""Regression tests for Gate C: summarize-harbor-job.py & compare-reports.py."""

from __future__ import annotations

import copy
import importlib.util
import json
import sys
import tempfile
import unittest
from pathlib import Path
from uuid import UUID

from harbor.job_plan import JobPlan
from harbor.models.job.config import JobConfig

SCRIPTS_DIR = Path(__file__).resolve().parent.parent / "scripts"
sys.path.insert(0, str(SCRIPTS_DIR))

from harbor_evidence import time_limit_notice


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
    def test_archive_checks_instruction_recorded_in_trajectory(self) -> None:
        with tempfile.TemporaryDirectory() as temp:
            repo = Path(temp)
            job = repo / "job"
            trial = job / "trial"
            task = repo / "task"
            (trial / "agent").mkdir(parents=True)
            task.mkdir()
            (task / "task.toml").write_text("", encoding="utf-8")
            (task / "tests").mkdir()
            (task / "tests" / "test.sh").write_text("#!/bin/sh\nexit 0\n", encoding="utf-8")
            statement = "You have 28800 seconds to complete this task."
            (task / "instruction.md").write_text(statement, encoding="utf-8")
            notice = time_limit_notice(1800)
            config = JobConfig.model_validate({
                "tasks": [{"path": str(task)}],
                "agents": [{"name": "pi", "override_timeout_sec": 1800}],
                "extra_instructions": [notice],
            })
            (job / "config.json").write_text(config.model_dump_json(), encoding="utf-8")
            planned, = JobPlan.build_trial_configs(config, config.tasks, job_id=UUID(int=0))
            (trial / "config.json").write_text(planned.model_dump_json(), encoding="utf-8")
            trajectory = trial / "agent" / "trajectory.json"
            rows = [_trial(trial_id="trial", agent="pi")]
            trajectory.write_text(json.dumps({"steps": [
                {"source": "user", "message": f"{statement}\n\n{notice}"},
            ]}), encoding="utf-8")
            digest = sum_mod.verify_instruction_evidence(job, rows, 1800)
            self.assertIsNotNone(digest)
            self.assertEqual(sum_mod.verify_instruction_evidence(job, rows, 1800, digest), digest)
            with self.assertRaisesRegex(ValueError, "differs from the frozen digest"):
                sum_mod.verify_instruction_evidence(job, rows, 1800, "wrong")
            trajectory.write_text(json.dumps({"steps": [
                {"source": "user", "message": statement},
            ]}), encoding="utf-8")
            with self.assertRaisesRegex(ValueError, "ATIF user message differs"):
                sum_mod.verify_instruction_evidence(job, rows, 1800, digest)

    def test_changed_or_missing_instruction_digest_blocks_strict_pairing(self) -> None:
        base = _snap("base", [_trial(trial_id="a")])
        curr = _snap("curr", [_trial(trial_id="b")], taskInstructionSha256="a" * 64)
        self.assertIn("Strict Pairing Blocked", cmp_mod.compare(base, curr))
        base["taskInstructionSha256"] = "b" * 64
        self.assertIn("Strict Pairing Blocked", cmp_mod.compare(base, curr))
        base["taskInstructionSha256"] = curr["taskInstructionSha256"]
        self.assertIn("Effective task instruction digests match", cmp_mod.compare(base, curr))

    def test_archive_verifies_rendered_files_and_independent_trial_evidence(self) -> None:
        with tempfile.TemporaryDirectory() as temp:
            repo = Path(temp)
            job = repo / "job"
            trial = job / "trial"
            verifier = trial / "verifier"
            verifier.mkdir(parents=True)
            reward = verifier / "reward.json"
            reward.write_text('{"reward": 1}', encoding="utf-8")
            (job / "result.json").write_text('{"n_total_trials": 1}', encoding="utf-8")
            (job / "config.json").write_text(json.dumps({
                "schema_version": 2,
                "job_name": "job",
                "jobs_dir": str(repo),
                "n_samples": 1,
                "agents": [{"name": "pi", "model_name": "openai/m", "override_timeout_sec": 60, "kwargs": {"reasoning_effort": "low"}}],
                "tasks": [{"path": str(repo / "planning")}],
            }), encoding="utf-8")
            (trial / "config.json").write_text(json.dumps({
                "schema_version": 1,
                "task": {"path": str(repo / "planning")},
                "trial_name": "trial",
                "trials_dir": str(job),
                "agent": {"name": "pi", "model_name": "openai/m", "override_timeout_sec": 60, "kwargs": {"reasoning_effort": "low"}},
                "environment": {"type": "docker"},
                "verifier": {},
            }), encoding="utf-8")
            (trial / "result.json").write_text(json.dumps({
                "id": "trial",
                "task_name": "planning",
                "task_checksum": "checksum",
                "agent_info": {"name": "pi", "model_info": {"name": "m", "provider": "openai"}},
                "agent_result": {"n_input_tokens": 15, "n_cache_tokens": 5, "n_output_tokens": 2},
                "verifier_result": {"rewards": {"reward": 1}},
                "reward_valid": True,
                "config": {"agent": {"kwargs": {"reasoning_effort": "low"}}},
            }), encoding="utf-8")
            transcript = trial / "agent" / "pi" / "sessions" / "session.jsonl"
            transcript.parent.mkdir(parents=True)
            event = {"type": "message", "message": {"role": "assistant", "usage": {
                "input": 10, "cacheRead": 5, "cacheWrite": 0, "output": 2, "reasoning": 1,
            }}}
            transcript.write_text(json.dumps(event), encoding="utf-8")
            rows, duplicates = sum_mod.load_trials(job, repo)
            archive = repo / "archive"
            archive.mkdir()
            snapshot = sum_mod.build_snapshot(
                run_id="example", job_dir=job, repo_root=repo, rows=rows,
                duplicate_count=duplicates, dataset="example", timeout_sec=60,
                reasoning_effort="low", budget_note="", alignment_note="", config_ref=None,
            )
            data = archive / "runs.json"
            data.write_text(json.dumps(snapshot), encoding="utf-8")
            (archive / "summary.md").write_text(sum_mod.render_markdown(snapshot), encoding="utf-8")
            dashboard = archive / "dashboard.html"
            html = sum_mod.render_html(snapshot)
            dashboard.write_text(html, encoding="utf-8")
            self.assertEqual(sum_mod.verify_archive(job, archive, repo, verify_traces=True), 1)

            dashboard.write_text(html + "altered", encoding="utf-8")
            with self.assertRaisesRegex(ValueError, "dashboard.html differs"):
                sum_mod.verify_archive(job, archive, repo, verify_traces=True)
            dashboard.write_text(html, encoding="utf-8")
            reward.write_text('{"reward": 0}', encoding="utf-8")
            with self.assertRaisesRegex(ValueError, "verifier/reward.json differs"):
                sum_mod.verify_archive(job, archive, repo, verify_traces=True)
            reward.write_text('{"reward": 1}', encoding="utf-8")
            event["message"]["usage"]["cacheRead"] = 4
            transcript.write_text(json.dumps(event), encoding="utf-8")
            with self.assertRaisesRegex(ValueError, "n_input_tokens"):
                sum_mod.verify_archive(job, archive, repo, verify_traces=True)
            snapshot["trials"][0]["n_output_tokens"] = 3
            data.write_text(json.dumps(snapshot), encoding="utf-8")
            with self.assertRaisesRegex(ValueError, "runs.json trial differs: n_output_tokens"):
                sum_mod.verify_archive(job, archive, repo, verify_traces=True)

    def test_strict_verification_rejects_incomplete_or_inconsistent_trial_evidence(self) -> None:
        with tempfile.TemporaryDirectory() as temp:
            job = Path(temp)
            plan = job / "result.json"
            trial_dir = job / "trial"
            trial_dir.mkdir()
            row = _trial(trial_id="trial", agent="nop", n_in=None, n_cache=None, n_out=None)
            row.update(reward=None, requested_reasoning_effort="low", task="t1", model="m")
            with self.assertRaisesRegex(ValueError, "missing or invalid Harbor job n_total_trials"):
                sum_mod.verify_evidence(job, [row], 0, "low")
            for planned in (0, 2):
                plan.write_text(json.dumps({"n_total_trials": planned}), encoding="utf-8")
                with self.assertRaises(ValueError):
                    sum_mod.verify_evidence(job, [row], 0, "low")
            plan.write_text('{"n_total_trials": 1}', encoding="utf-8")
            with self.assertRaisesRegex(ValueError, "duplicate trial IDs"):
                sum_mod.verify_evidence(job, [row], 1, "low")
            with self.assertRaisesRegex(ValueError, "missing Harbor job config.json"):
                sum_mod.verify_evidence(job, [row], 0, "low")
            (job / "config.json").write_text(json.dumps({
                "schema_version": 2,
                "job_name": "j",
                "jobs_dir": str(job.parent),
                "n_samples": 1,
                "agents": [{"name": "nop", "model_name": "openai/m", "override_timeout_sec": 1800, "kwargs": {"reasoning_effort": "low"}}],
                "tasks": [{"path": str(job.parent / "t1")}],
            }), encoding="utf-8")
            (trial_dir / "config.json").write_text(json.dumps({
                "schema_version": 1,
                "task": {"path": str(job.parent / "t1")},
                "trial_name": "trial",
                "trials_dir": str(job),
                "agent": {"name": "nop", "model_name": "openai/m", "override_timeout_sec": 1800, "kwargs": {"reasoning_effort": "low"}},
                "environment": {"type": "docker"},
                "verifier": {},
            }), encoding="utf-8")
            with self.assertRaisesRegex(ValueError, "configured reasoning effort"):
                sum_mod.verify_evidence(job, [row], 0, "off")
            with self.assertRaisesRegex(ValueError, "configured timeout 1800s differs from report timeoutSec 900s"):
                sum_mod.verify_evidence(job, [row], 0, "low", timeout_sec=900)
            with self.assertRaisesRegex(ValueError, "no verifier score"):
                sum_mod.verify_evidence(job, [row], 0, "low", timeout_sec=1800)
            row_bad_model = dict(row, model="wrong-model")
            with self.assertRaisesRegex(ValueError, "differs from config.json model"):
                sum_mod.verify_evidence(job, [row_bad_model], 0, "low", timeout_sec=1800)
            row_no_cs = dict(row, task_checksum="")
            with self.assertRaisesRegex(ValueError, "missing task_checksum"):
                sum_mod.verify_evidence(job, [row_no_cs], 0, "low", timeout_sec=1800)
            (trial_dir / "config.json").write_text(json.dumps({
                "schema_version": 1,
                "task": {"path": str(job.parent / "t1")},
                "trial_name": "trial",
                "trials_dir": str(job),
                "agent": {"name": "nop", "model_name": "openai/m", "override_timeout_sec": 1800, "kwargs": {"reasoning_effort": "off"}},
                "environment": {"type": "docker"},
                "verifier": {},
            }), encoding="utf-8")
            with self.assertRaisesRegex(ValueError, "config.json reasoning effort"):
                sum_mod.verify_evidence(job, [row], 0, "low", timeout_sec=1800)

    def test_verify_evidence_rejects_task_substitution_and_checksum_mix(self) -> None:
        with tempfile.TemporaryDirectory() as temp:
            job = Path(temp)
            (job / "result.json").write_text('{"n_total_trials": 2}', encoding="utf-8")
            (job / "config.json").write_text(json.dumps({
                "schema_version": 2,
                "job_name": "j",
                "jobs_dir": str(job.parent),
                "n_samples": 1,
                "agents": [{"name": "nop", "model_name": None, "override_timeout_sec": 1800, "kwargs": {}}],
                "tasks": [{"path": str(job.parent / "t1")}, {"path": str(job.parent / "t2")}],
            }), encoding="utf-8")
            rows = []
            for dname, task_name, cs in (("d1", "t1", "sha-1"), ("d2", "t1", "sha-1")):
                td = job / dname
                (td / "verifier").mkdir(parents=True)
                (td / "verifier" / "reward.json").write_text('{"reward": 0}', encoding="utf-8")
                (td / "config.json").write_text(json.dumps({
                    "schema_version": 1,
                    "task": {"path": str(job.parent / task_name)},
                    "trial_name": dname,
                    "trials_dir": str(job),
                    "agent": {"name": "nop", "model_name": None, "override_timeout_sec": 1800, "kwargs": {}},
                    "environment": {"type": "docker"},
                    "verifier": {},
                }), encoding="utf-8")
                r = _trial(trial_id=dname, task=task_name, agent="nop", reward=0.0, checksum=cs, n_in=None, n_cache=None, n_out=None)
                r["trial_dir"] = dname
                rows.append(r)

            with self.assertRaisesRegex(ValueError, "planned \\(agent, task\\) matrix mismatch"):
                sum_mod.verify_evidence(job, rows, 0, "n/a", timeout_sec=1800)

            # Fix task plan match, then mix checksums for same task across two agents.
            (job / "config.json").write_text(json.dumps({
                "schema_version": 2,
                "job_name": "j",
                "jobs_dir": str(job.parent),
                "n_samples": 1,
                "agents": [
                    {"name": "nop", "model_name": None, "override_timeout_sec": 1800, "kwargs": {}},
                    {"name": "oracle", "model_name": None, "override_timeout_sec": 1800, "kwargs": {}},
                ],
                "tasks": [{"path": str(job.parent / "t1")}],
            }), encoding="utf-8")
            (job / "d2" / "config.json").write_text(json.dumps({
                "schema_version": 1,
                "task": {"path": str(job.parent / "t1")},
                "trial_name": "d2",
                "trials_dir": str(job),
                "agent": {"name": "oracle", "model_name": None, "override_timeout_sec": 1800, "kwargs": {}},
                "environment": {"type": "docker"},
                "verifier": {},
            }), encoding="utf-8")
            rows[1]["agent"] = "oracle"
            rows[1]["task_checksum"] = "sha-DIFFERENT"
            with self.assertRaisesRegex(ValueError, "inconsistent task_checksum within job"):
                sum_mod.verify_evidence(job, rows, 0, "n/a", timeout_sec=1800)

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

    def test_setup_network_error_with_invalid_reward_flag_stays_setup_error(self) -> None:
        raw_setup = {
            "exception_info": {
                "exception_type": "NetworkConnectionError",
                "exception_message": "curl: (18) HTTP/2 stream 1 was not closed cleanly",
            },
            "agent_setup": {"started_at": "2026-12-26T09:47:00Z", "finished_at": "2026-12-26T09:51:54Z"},
            "agent_execution": None,
            "agent_result": None,
            "reward_valid": False,
        }
        self.assertEqual(sum_mod.classify_error_kind(raw_setup), "setup_error")

        setup_row = _trial(
            trial_id="setup-net",
            task="t1",
            agent="pi",
            reward=None,
            reward_valid=False,
            sub_passed=None,
            sub_total=None,
            error_kind="setup_error",
            exception="NetworkConnectionError",
            n_in=None,
            n_cache=None,
            n_out=None,
        )
        stats = sum_mod._agent_stats([setup_row])[0]
        self.assertEqual(stats["n_valid"], 0)
        self.assertEqual(stats["setup_err"], 1)
        self.assertEqual(stats["invalid_rew"], 0)

        md_sum = sum_mod.render_markdown(_snap("s", [setup_row]))
        self.assertIn("(ENV,", md_sum)
        self.assertNotIn("(BAD,", md_sum)

        base_row = _trial(trial_id="base-pi", task="t1", agent="pi", reward=1.0, reward_valid=True, error_kind="none")
        md_cmp = cmp_mod.compare(_snap("b", [base_row]), _snap("c", [setup_row]))
        self.assertIn("| `pi` | 0 → 0 | - → -  | - | 0→0 (+0) | 0→1 | 0→0 | 0→0 |", md_cmp)
        self.assertIn("→ ENV", md_cmp)

        # Mid-run failure with reward_valid=False still stays invalid_reward.
        raw_mid_run = {
            "exception_info": {"exception_type": "NetworkConnectionError", "exception_message": "reset"},
            "agent_execution": {"started_at": "2026-12-26T09:47:00Z"},
            "agent_result": {"n_input_tokens": 500},
            "reward_valid": False,
        }
        self.assertEqual(sum_mod.classify_error_kind(raw_mid_run), "invalid_reward")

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
            (tr / "config.json").write_text(json.dumps({
                "schema_version": 1,
                "task": {"path": str(Path(td) / "task")},
                "trial_name": "task__abc",
                "trials_dir": str(job),
                "agent": {"name": "zcode", "model_name": "openai/m", "kwargs": {"reasoning_effort": "low"}},
                "environment": {"type": "docker"},
                "verifier": {},
            }), encoding="utf-8")
            (tr / "verifier" / "reward.json").write_text(json.dumps({"reward": 1.0}), encoding="utf-8")
            (tr / "verifier" / "reward.txt").write_text("1\n", encoding="utf-8")
            (tr / "verifier" / "reward-details.json").write_text(json.dumps({"reward": {"score": 1.0}}), encoding="utf-8")
            (tr / "result.json").write_text(
                json.dumps({
                    "id": "r1",
                    "task_name": "ns/task",
                    "trial_name": "task__abc",
                    "task_id": {"path": str(Path(td) / "task")},
                    "task_checksum": "sha-1",
                    "agent_info": {"name": "zcode", "version": "0.18.4"},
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

    def test_regrade_rows_never_double_count_executions_tokens_or_cost(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            repo = Path(td)
            job = repo / "job"
            orig_dir = job / "production-planning__orig"
            reg_dir = job / "production-planning__regrade"
            orig_dir.mkdir(parents=True)
            reg_dir.mkdir(parents=True)
            (orig_dir / "result.json").write_text(json.dumps({
                "id": "fe98606e-a440-4621-99f2-1201c3336db0",
                "task_name": "terminal-bench/production-planning",
                "task_checksum": "sha-pp",
                "agent_info": {"name": "pi", "version": "1.5.2"},
                "agent_result": {"n_input_tokens": 863984, "n_cache_tokens": 802048, "n_output_tokens": 86213},
                "agent_execution": {"started_at": "2026-12-26T01:00:00Z", "finished_at": "2026-12-26T01:08:14Z"},
                "verifier_result": {"rewards": {"reward": 0.0}},
                "reward_valid": True,
                "config": {"agent": {"kwargs": {"reasoning_effort": "low"}}, "source_trial": None},
            }), encoding="utf-8")
            (reg_dir / "result.json").write_text(json.dumps({
                "id": "513cf085-1ad4-4e95-b414-53fbbf103ac2",
                "task_name": "terminal-bench/production-planning",
                "task_checksum": "sha-pp",
                "agent_info": {"name": "pi", "version": "1.5.2"},
                "agent_result": {"n_input_tokens": 863984, "n_cache_tokens": 802048, "n_output_tokens": 86213},
                "agent_execution": None,
                "verifier_result": {"rewards": {"reward": 0.0}},
                "reward_valid": True,
                "config": {
                    "agent": {"kwargs": {"reasoning_effort": "low"}},
                    "source_trial": {
                        "action": "regrade",
                        "type": "local",
                        "trial_id": "fe98606e-a440-4621-99f2-1201c3336db0",
                        "path": str(orig_dir),
                    },
                },
            }), encoding="utf-8")

            rows, dupes = sum_mod.load_trials(job, repo)
            self.assertEqual(len(rows), 2)
            self.assertEqual(dupes, 0)
            stats = sum_mod._agent_stats(rows)[0]
            self.assertEqual(stats["n_all"], 1)
            self.assertEqual(stats["n_valid"], 1)
            self.assertEqual(stats["regrade_count"], 1)
            self.assertEqual(stats["t_in"], 863984)
            self.assertEqual(stats["t_out"], 86213)
            self.assertEqual(stats["inherited_regrade_t_in"], 863984)

            snap_mixed = sum_mod.build_snapshot(
                run_id="mixed", job_dir=job, repo_root=repo, rows=rows, duplicate_count=dupes,
                dataset="d", timeout_sec=1800, reasoning_effort="low", budget_note="", alignment_note="", config_ref=None,
            )
            self.assertEqual(snap_mixed["regradeCount"], 1)
            self.assertAlmostEqual(snap_mixed["knownEstUpperUsd"], round(sum_mod._est_usd(863984, 86213), 4), places=4)

            # Standalone regrade-only must never report inherited usage as new execution spend.
            only_reg = [r for r in rows if r["is_regrade"]]
            reg_stats = sum_mod._agent_stats(only_reg)[0]
            self.assertEqual(reg_stats["n_all"], 0)
            self.assertIsNone(reg_stats["t_in"])
            self.assertEqual(reg_stats["inherited_regrade_t_in"], 863984)

            # compare-reports must exclude regrade rows from paired execution/token/cost sums.
            md = cmp_mod.compare(snap_mixed, snap_mixed)
            self.assertIn("Regrade Rows Excluded From Execution/Token/Cost Pairing", md)
            self.assertIn("| `pi` | 1 → 1 |", md)

    def test_reconcile_repairs_recovered_trial_to_valid_harbor_trial_result(self) -> None:
        from harbor.models.trial.result import TrialResult

        with tempfile.TemporaryDirectory() as td:
            job = Path(td) / "job"
            tr = job / "task__rec"
            (tr / "verifier").mkdir(parents=True)
            cfg = {
                "schema_version": 1,
                "task": {"path": str(Path(td) / "task")},
                "trial_name": "task__rec",
                "trials_dir": str(job),
                "agent": {"name": "deepseek-harness", "model_name": "openai/m", "kwargs": {"reasoning_effort": "low"}},
                "environment": {"type": "docker"},
                "verifier": {},
            }
            (tr / "config.json").write_text(json.dumps(cfg), encoding="utf-8")
            (tr / "verifier" / "reward.json").write_text('{"reward": 1.0}', encoding="utf-8")
            (tr / "verifier" / "reward.txt").write_text("1\n", encoding="utf-8")
            (tr / "verifier" / "reward-details.json").write_text('{"reward": {"score": 1.0}}', encoding="utf-8")
            (tr / "result.json").write_text(json.dumps({
                "id": "not-a-uuid-dsh",
                "task_name": "ns/task",
                "trial_name": "task__rec",
                "task_id": {"path": str(Path(td) / "task")},
                "task_checksum": "sha-1",
                "agent_info": {"name": "deepseek-harness", "version": "0.3.0-rc.4", "model_info": {"name": "m", "provider": "openai"}},
                "agent_setup": {"started_at": "2026-12-26T01:00:00Z", "finished_at": "2026-12-26T01:05:00Z"},
                "agent_execution": {"started_at": "2026-12-26T01:05:00Z", "finished_at": "2026-12-26T01:10:00Z"},
                "agent_result": {"n_input_tokens": 10, "n_cache_tokens": 0, "n_output_tokens": 2, "metadata": {"recoveredAfterHostCancel": True}},
                "verifier_result": {"rewards": {"reward": 1.0}},
                "exception_info": None,
            }), encoding="utf-8")

            rep = rec_mod.reconcile_job(job, check_docker=False, stamp_recovered=True)
            self.assertEqual(rep["onDisk"]["stamped_recovered"], ["task__rec"])
            self.assertTrue(rep["trials"][0]["harbor_schema_valid"])
            repaired = json.loads((tr / "result.json").read_text(encoding="utf-8"))
            parsed = TrialResult.model_validate(repaired)
            self.assertTrue(parsed.reward_valid)
            self.assertEqual(repaired["agent_result"]["metadata"]["legacyRecoveredTrialId"], "not-a-uuid-dsh")

    def test_pi_silent_stream_error_and_missing_reasoning_never_coerced_to_zero(self) -> None:
        with tempfile.TemporaryDirectory() as temp:
            repo = Path(temp)
            job = repo / "job"
            trial = job / "edm__pi_err"
            (trial / "verifier").mkdir(parents=True)
            (trial / "agent" / "pi" / "sessions").mkdir(parents=True)
            (trial / "verifier" / "reward.json").write_text('{"reward": 0.0}', encoding="utf-8")
            (job / "result.json").write_text('{"n_total_trials": 1}', encoding="utf-8")
            (job / "config.json").write_text(json.dumps({
                "schema_version": 2,
                "job_name": "job",
                "jobs_dir": str(repo),
                "n_samples": 1,
                "agents": [{"name": "pi", "model_name": "openai/m", "override_timeout_sec": 1800, "kwargs": {"reasoning_effort": "low"}}],
                "tasks": [{"path": str(repo / "edm")}],
            }), encoding="utf-8")
            (trial / "config.json").write_text(json.dumps({
                "schema_version": 1,
                "task": {"path": str(repo / "edm")},
                "trial_name": "edm__pi_err",
                "trials_dir": str(job),
                "agent": {"name": "pi", "model_name": "openai/m", "override_timeout_sec": 1800, "kwargs": {"reasoning_effort": "low"}},
                "environment": {"type": "docker"},
                "verifier": {},
            }), encoding="utf-8")
            # Raw Harbor result.json when pi exited 0 after upstream ECONNRESET.
            (trial / "result.json").write_text(json.dumps({
                "id": "pi-err-id",
                "task_name": "edm",
                "task_checksum": "sha-edm",
                "agent_info": {"name": "pi", "version": "1.5.2", "model_info": {"name": "m", "provider": "openai"}},
                "agent_result": {"n_input_tokens": 0, "n_cache_tokens": 0, "n_output_tokens": 0, "cost_usd": None},
                "agent_execution": {"started_at": "2026-12-26T17:36:31Z", "finished_at": "2026-12-26T17:37:26Z"},
                "verifier_result": {"rewards": {"reward": 0.0}},
                "exception_info": None,
                "reward_valid": True,
                "config": {"agent": {"kwargs": {"reasoning_effort": "low"}}},
            }), encoding="utf-8")
            # Harbor's trajectory.json coerces absent reasoning to 0.
            (trial / "agent" / "trajectory.json").write_text(json.dumps({
                "final_metrics": {"extra": {"reasoning_tokens": 0}},
            }), encoding="utf-8")
            err_msg = "WorkBuddy: ECONNRESET: The socket connection was closed unexpectedly (502: you can retry your request)"
            (trial / "agent" / "pi" / "sessions" / "s1.jsonl").write_text(
                "\n".join(json.dumps(x) for x in [
                    {"type": "message", "id": "m1", "message": {
                        "role": "assistant", "content": [], "stopReason": "error", "errorMessage": err_msg,
                        "usage": {"input": 0, "output": 0, "cacheRead": 0, "cacheWrite": 0, "totalTokens": 0},
                    }},
                    {"type": "context_edit", "id": "c1", "targetId": "m1", "replacement": None},
                    {"type": "message", "id": "m2", "message": {
                        "role": "assistant", "content": [], "stopReason": "error", "errorMessage": err_msg,
                        "usage": {"input": 0, "output": 0, "cacheRead": 0, "cacheWrite": 0, "totalTokens": 0},
                    }},
                ]) + "\n",
                encoding="utf-8",
            )
            (trial / "agent" / "pi.txt").write_text(
                "\n".join(json.dumps(x) for x in [
                    {"type": "message_end", "message": {"role": "assistant", "stopReason": "error", "errorMessage": err_msg}},
                    {"type": "auto_retry_end", "success": False, "attempt": 3, "finalError": err_msg},
                    {"type": "agent_settled", "aborted": False},
                ]) + "\n",
                encoding="utf-8",
            )

            rows, dupes = sum_mod.load_trials(job, repo)
            self.assertEqual(len(rows), 1)
            row = rows[0]
            self.assertEqual(row["error_kind"], "invalid_reward")
            self.assertFalse(row["reward_valid"])
            self.assertEqual(row["exception"], "ApiConnectionClosedError")
            self.assertEqual(row["status"], "error:ApiConnectionClosedError")
            self.assertIn("ECONNRESET", row["exception_summary"])
            self.assertIsNone(row["n_input_tokens"])
            self.assertIsNone(row["n_cache_tokens"])
            self.assertIsNone(row["n_output_tokens"])
            self.assertIsNone(row["n_reasoning_tokens"])
            self.assertIsNone(row["est_upper_usd"])
            self.assertEqual(row["pricing_status"], "unknown")

            stats = sum_mod._agent_stats(rows)[0]
            self.assertEqual(stats["n_valid"], 0)
            self.assertEqual(stats["invalid_rew"], 1)
            self.assertEqual(stats["tok_covered"], 0)

            archive = repo / "archive"
            archive.mkdir()
            snap = sum_mod.build_snapshot(
                run_id="pi-err", job_dir=job, repo_root=repo, rows=rows, duplicate_count=dupes,
                dataset="d", timeout_sec=1800, reasoning_effort="low", budget_note="", alignment_note="", config_ref=None,
            )
            self.assertEqual(snap["missingCostCount"], 1)
            (archive / "runs.json").write_text(json.dumps(snap), encoding="utf-8")
            (archive / "summary.md").write_text(sum_mod.render_markdown(snap), encoding="utf-8")
            (archive / "dashboard.html").write_text(sum_mod.render_html(snap), encoding="utf-8")
            self.assertEqual(sum_mod.verify_archive(job, archive, repo, verify_traces=True), 1)

            base_snap = _snap("base", [_trial(trial_id="base-pi", task="edm", agent="pi", checksum="sha-edm")])
            md_cmp = cmp_mod.compare(base_snap, snap)
            self.assertIn("→ BAD", md_cmp)

    def test_pi_missing_reasoning_and_recovered_retry_trace_consistency(self) -> None:
        with tempfile.TemporaryDirectory() as temp:
            repo = Path(temp)
            job = repo / "job"
            job.mkdir()
            (job / "result.json").write_text('{"n_total_trials": 2}', encoding="utf-8")
            (job / "config.json").write_text(json.dumps({
                "schema_version": 2,
                "job_name": "job",
                "jobs_dir": str(repo),
                "n_samples": 1,
                "agents": [{"name": "pi", "model_name": "openai/m", "override_timeout_sec": 60, "kwargs": {"reasoning_effort": "low"}}],
                "tasks": [{"path": str(repo / "t_no_rt")}, {"path": str(repo / "t_retry_ok")}],
            }), encoding="utf-8")

            # Trial 1: valid pi run omitting reasoning in raw session while trajectory.json reports 0.
            t1 = job / "t_no_rt__1"
            (t1 / "verifier").mkdir(parents=True)
            (t1 / "agent" / "pi" / "sessions").mkdir(parents=True)
            (t1 / "verifier" / "reward.json").write_text('{"reward": 1.0}', encoding="utf-8")
            (t1 / "config.json").write_text(json.dumps({
                "schema_version": 1, "task": {"path": str(repo / "t_no_rt")}, "trial_name": "t_no_rt__1",
                "trials_dir": str(job), "agent": {"name": "pi", "model_name": "openai/m", "override_timeout_sec": 60, "kwargs": {"reasoning_effort": "low"}},
                "environment": {"type": "docker"}, "verifier": {},
            }), encoding="utf-8")
            (t1 / "result.json").write_text(json.dumps({
                "id": "t1-id", "task_name": "t_no_rt", "task_checksum": "sha1",
                "agent_info": {"name": "pi", "version": "1.5.2", "model_info": {"name": "m", "provider": "openai"}},
                "agent_result": {"n_input_tokens": 120, "n_cache_tokens": 20, "n_output_tokens": 15},
                "verifier_result": {"rewards": {"reward": 1.0}}, "reward_valid": True,
                "config": {"agent": {"kwargs": {"reasoning_effort": "low"}}},
            }), encoding="utf-8")
            (t1 / "agent" / "trajectory.json").write_text(json.dumps({"final_metrics": {"extra": {"reasoning_tokens": 0}}}), encoding="utf-8")
            (t1 / "agent" / "pi" / "sessions" / "s1.jsonl").write_text(json.dumps({
                "type": "message", "message": {
                    "role": "assistant", "stopReason": "stop",
                    "usage": {"input": 100, "cacheRead": 20, "cacheWrite": 0, "output": 15},
                },
            }) + "\n", encoding="utf-8")

            # Trial 2: one transient error stub followed by a recovered turn with reasoning=6.
            t2 = job / "t_retry_ok__2"
            (t2 / "verifier").mkdir(parents=True)
            (t2 / "agent" / "pi" / "sessions").mkdir(parents=True)
            (t2 / "verifier" / "reward.json").write_text('{"reward": 1.0}', encoding="utf-8")
            (t2 / "config.json").write_text(json.dumps({
                "schema_version": 1, "task": {"path": str(repo / "t_retry_ok")}, "trial_name": "t_retry_ok__2",
                "trials_dir": str(job), "agent": {"name": "pi", "model_name": "openai/m", "override_timeout_sec": 60, "kwargs": {"reasoning_effort": "low"}},
                "environment": {"type": "docker"}, "verifier": {},
            }), encoding="utf-8")
            (t2 / "result.json").write_text(json.dumps({
                "id": "t2-id", "task_name": "t_retry_ok", "task_checksum": "sha2",
                "agent_info": {"name": "pi", "version": "1.5.2", "model_info": {"name": "m", "provider": "openai"}},
                "agent_result": {"n_input_tokens": 100, "n_cache_tokens": 20, "n_output_tokens": 10},
                "verifier_result": {"rewards": {"reward": 1.0}}, "reward_valid": True,
                "config": {"agent": {"kwargs": {"reasoning_effort": "low"}}},
            }), encoding="utf-8")
            (t2 / "agent" / "pi" / "sessions" / "s1.jsonl").write_text(
                "\n".join(json.dumps(x) for x in [
                    {"type": "message", "message": {
                        "role": "assistant", "stopReason": "error", "errorMessage": "transient 502",
                        "usage": {"input": 0, "cacheRead": 0, "cacheWrite": 0, "output": 0},
                    }},
                    {"type": "message", "message": {
                        "role": "assistant", "stopReason": "stop",
                        "usage": {"input": 80, "cacheRead": 20, "cacheWrite": 0, "output": 10, "reasoning": 6},
                    }},
                ]) + "\n",
                encoding="utf-8",
            )
            (t2 / "agent" / "pi.txt").write_text(
                "\n".join(json.dumps(x) for x in [
                    {"type": "message_end", "message": {"role": "assistant", "stopReason": "error", "errorMessage": "transient 502"}},
                    {"type": "auto_retry_end", "success": True, "attempt": 1},
                    {"type": "message_end", "message": {"role": "assistant", "stopReason": "stop"}},
                ]) + "\n",
                encoding="utf-8",
            )

            rows, dupes = sum_mod.load_trials(job, repo)
            by_task = {r["task"]: r for r in rows}
            self.assertIsNone(by_task["t_no_rt"]["n_reasoning_tokens"])
            self.assertEqual(by_task["t_no_rt"]["error_kind"], "none")
            self.assertEqual(by_task["t_retry_ok"]["n_reasoning_tokens"], 6)
            self.assertEqual(by_task["t_retry_ok"]["error_kind"], "none")
            self.assertTrue(by_task["t_retry_ok"]["reward_valid"])
            sum_mod.verify_evidence(job, rows, dupes, "low", timeout_sec=60)

    def test_cogent_driver_error_classified_as_runtime_error(self) -> None:
        raw = {
            "agent_execution": {"started_at": "2026-12-26T00:00:00Z"},
            "agent_result": {"metadata": {"cogentRunStatus": "driver_error"}},
            "reward_valid": True,
        }
        self.assertEqual(sum_mod.classify_error_kind(raw), "runtime_error")
        self.assertEqual(sum_mod.classify_error_kind({**raw, "reward_valid": False}), "invalid_reward")

    def test_extract_subcriteria_uses_ctrf_before_stdout_fallback(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            trial = Path(td)
            vdir = trial / "verifier"
            vdir.mkdir(parents=True)
            # Early stdout line says "3 passed", while merged CTRF has 97/97.
            (vdir / "test-stdout.txt").write_text("3 passed in 0.1s\n", encoding="utf-8")
            (vdir / "ctrf.json").write_text(json.dumps({
                "reportFormat": "CTRF",
                "results": {"summary": {"tests": 97, "passed": 95, "failed": 2}},
            }), encoding="utf-8")
            self.assertEqual(sum_mod._extract_subcriteria(trial), (95, 97))

            # reward-details.json still takes precedence over ctrf.json when present.
            (vdir / "reward-details.json").write_text(json.dumps({
                "reward": {"criteria": [{"value": 1.0}, {"value": 0.0}]},
            }), encoding="utf-8")
            self.assertEqual(sum_mod._extract_subcriteria(trial), (1, 2))

    def test_proxy_reconcile_surfaces_incomplete_timeout_usage_and_verifies_archive(self) -> None:
        with tempfile.TemporaryDirectory() as temp:
            repo = Path(temp)
            job = repo / "job"
            t_aborted = job / "t_aborted"
            t_unflushed = job / "t_unflushed"
            for td, ag, exc in ((t_aborted, "cogent", None), (t_unflushed, "pi", "AgentTimeoutError")):
                (td / "verifier").mkdir(parents=True)
                (td / "verifier" / "reward.json").write_text('{"reward": 0.0}', encoding="utf-8")
                (td / "config.json").write_text(json.dumps({
                    "schema_version": 1, "task": {"path": str(repo / "task1")}, "trial_name": td.name,
                    "trials_dir": str(job), "agent": {"name": ag, "model_name": "openai/m", "override_timeout_sec": 60, "kwargs": {"reasoning_effort": "low"}},
                    "environment": {"type": "docker"}, "verifier": {},
                }), encoding="utf-8")
                meta = {"cogentRunStatus": "timeout"} if ag == "cogent" else {}
                (td / "result.json").write_text(json.dumps({
                    "id": td.name, "task_name": "task1", "task_checksum": "sha1",
                    "agent_info": {"name": ag, "version": "v1", "model_info": {"name": "m", "provider": "openai"}},
                    "agent_result": {"n_input_tokens": 100, "n_cache_tokens": 50, "n_output_tokens": 10, "metadata": meta},
                    "verifier_result": {"rewards": {"reward": 0.0}}, "reward_valid": True,
                    "exception_info": {"exception_type": exc, "exception_message": "timed out"} if exc else None,
                    "config": {"agent": {"kwargs": {"reasoning_effort": "low"}}},
                }), encoding="utf-8")
            (job / "result.json").write_text('{"n_total_trials": 2}', encoding="utf-8")
            reconcile = {
                "ok": True,
                "trials": [
                    {
                        "trial_dir": "t_aborted", "usage_complete": False,
                        "proxy_timeout_aborted": 1, "proxy_post_timeout_unflushed": 0,
                        "proxy_failed_or_incomplete": 0, "proxy_post_timeout_usage": None,
                    },
                    {
                        "trial_dir": "t_unflushed", "usage_complete": False,
                        "proxy_timeout_aborted": 0, "proxy_post_timeout_unflushed": 2,
                        "proxy_failed_or_incomplete": 0,
                        "proxy_post_timeout_usage": {"prompt_tokens": 50, "output_tokens": 5},
                    },
                ],
            }
            rows, dupes = sum_mod.load_trials(job, repo, proxy_reconcile=reconcile)
            snap = sum_mod.build_snapshot(
                run_id="to-test", job_dir=job, repo_root=repo, rows=rows,
                duplicate_count=dupes, dataset="ds", timeout_sec=60,
                reasoning_effort="low", budget_note="b", alignment_note="a",
                config_ref=None, proxy_reconcile_ref="archive/proxy-reconcile.json",
            )
            self.assertEqual(snap["usageCompleteCount"], 0)
            self.assertEqual(snap["usageIncompleteCount"], 2)
            self.assertEqual(snap["proxyTimeoutAbortedCount"], 1)
            self.assertEqual(snap["proxyPostTimeoutUnflushedCount"], 2)

            md = sum_mod.render_markdown(snap)
            self.assertIn("**0/2** complete (**2** incomplete at timeout boundary: 1 aborted in-flight, 2 post-timeout unflushed", md)
            self.assertIn("0/1 (1 partial)", md)
            self.assertIn("TO†", md)
            html_out = sum_mod.render_html(snap)
            self.assertIn("完整用量 <strong>0/2</strong>（不完整 2）", html_out)
            self.assertIn("TO†", html_out)

            archive = repo / "archive"
            archive.mkdir()
            (archive / "runs.json").write_text(json.dumps(snap), encoding="utf-8")
            (archive / "summary.md").write_text(md, encoding="utf-8")
            (archive / "dashboard.html").write_text(html_out, encoding="utf-8")
            with self.assertRaisesRegex(ValueError, "missing proxy-reconcile.json"):
                sum_mod.verify_archive(job, archive, repo, verify_traces=False)
            (archive / "proxy-reconcile.json").write_text(json.dumps(reconcile), encoding="utf-8")
            self.assertEqual(sum_mod.verify_archive(job, archive, repo, verify_traces=False), 2)

            # Tampering proxy-reconcile.json must fail verify_archive.
            bad = copy.deepcopy(reconcile)
            bad["trials"][0]["proxy_timeout_aborted"] = 0
            bad["trials"][0]["usage_complete"] = True
            (archive / "proxy-reconcile.json").write_text(json.dumps(bad), encoding="utf-8")
            with self.assertRaisesRegex(ValueError, "usageCompleteCount|usageIncompleteCount|proxyTimeoutAbortedCount"):
                sum_mod.verify_archive(job, archive, repo, verify_traces=False)

    def test_compare_suppresses_deltas_for_incomplete_usage_flag(self) -> None:
        base_ok = _trial(trial_id="b1", task="t1", n_in=1000, n_cache=800, n_out=100, error_kind="timeout")
        base_ok["usage_complete"] = True
        curr_inc = _trial(trial_id="c1", task="t1", n_in=2000, n_cache=1600, n_out=200, error_kind="timeout")
        curr_inc["usage_complete"] = False
        curr_inc["proxy_post_timeout_unflushed"] = 1
        md = cmp_mod.compare(_snap("b", [base_ok]), _snap("c", [curr_inc]))
        self.assertIn("Incomplete Usage Disclosure", md)
        self.assertIn("n/a (incomplete)", md)
        self.assertIn("unknown (incomplete)", md)
        self.assertIn("TO†", md)
        self.assertNotIn("+100.0%", md)

        # Even if usage_complete is omitted, non-zero proxy_timeout_aborted must suppress deltas.
        curr_ab = _trial(trial_id="c2", task="t1", n_in=2000, n_cache=1600, n_out=200, error_kind="timeout")
        curr_ab["proxy_timeout_aborted"] = 1
        md_ab = cmp_mod.compare(_snap("b", [base_ok]), _snap("c", [curr_ab]))
        self.assertIn("n/a (incomplete)", md_ab)
        self.assertIn("unknown (incomplete)", md_ab)


if __name__ == "__main__":
    unittest.main()
