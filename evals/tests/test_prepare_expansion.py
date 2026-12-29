"""Regression tests for M1 12-task expansion schedule rotation."""

from __future__ import annotations

from importlib import import_module
import sys
import unittest
from pathlib import Path
from uuid import UUID

from harbor.job_plan import JobPlan
from harbor.models.job.config import JobConfig

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "scripts"))
exp_mod = import_module("prepare-harbor-expansion")


class PrepareExpansionTests(unittest.TestCase):
    def test_notice_matches_all_harbor_execution_limits(self) -> None:
        timeout = exp_mod.TIMEOUT_SEC
        config = JobConfig.model_validate({
            "tasks": [{"path": "example"}],
            "agents": [
                {"name": "cogent", "override_timeout_sec": timeout + 80, "kwargs": {"max_wall_sec": timeout}},
                {"name": "pi", "override_timeout_sec": timeout},
                {"name": "deepseek-harness", "override_timeout_sec": timeout},
            ],
            "extra_instructions": [exp_mod.time_limit_notice(timeout)],
        })
        exp_mod.verify_time_limit_instructions(config, timeout)
        trials = JobPlan.build_trial_configs(config, config.tasks, job_id=UUID(int=0))
        self.assertEqual(len(trials), 3)
        for trial in trials:
            self.assertEqual(trial.extra_instructions, config.extra_instructions)
            exp_mod.verify_time_limit_instructions(trial, timeout)
        config.agents[0].max_timeout_sec = timeout - 1
        with self.assertRaisesRegex(ValueError, "execution timeout differs"):
            exp_mod.verify_time_limit_instructions(config, timeout)
        config.extra_instructions = [exp_mod.time_limit_notice(28_800)]
        with self.assertRaisesRegex(ValueError, "expected exactly one"):
            exp_mod.verify_time_limit_instructions(config, timeout)

    def test_rotation_balances_every_task_across_three_rounds(self) -> None:
        identities = list(exp_mod.AGENTS)
        canonical_index = {spec["task"]: idx for idx, spec in enumerate(exp_mod.EXPANSION_TASKS)}
        jobs = []
        for r in range(exp_mod.ROUNDS):
            shift_task = (r * 4) % len(exp_mod.EXPANSION_TASKS)
            ordered = exp_mod.EXPANSION_TASKS[shift_task:] + exp_mod.EXPANSION_TASKS[:shift_task]
            for spec in ordered:
                task = spec["task"]
                order = exp_mod.rotated_agents(identities, canonical_index[task], r)
                jobs.append({
                    "task": task,
                    "round": r + 1,
                    "trials": [{"agent": exp_mod.AGENTS[i][0]} for i in order],
                })
        exp_mod.verify_schedule_balance(jobs, len(identities), exp_mod.ROUNDS)

        # Round 1 must match the historical executed order for serial/c=2 tasks.
        r1 = {j["task"]: [t["agent"] for t in j["trials"]] for j in jobs if j["round"] == 1}
        r2 = {j["task"]: [t["agent"] for t in j["trials"]] for j in jobs if j["round"] == 2}
        r3 = {j["task"]: [t["agent"] for t in j["trials"]] for j in jobs if j["round"] == 3}
        self.assertEqual(r1["nextjs-performance"], ["deepseek-harness", "cogent", "pi"])
        self.assertEqual(r2["nextjs-performance"], ["cogent", "pi", "deepseek-harness"])
        self.assertEqual(r3["nextjs-performance"], ["pi", "deepseek-harness", "cogent"])
        self.assertEqual(r1["telecom-entity-resolution"], ["pi", "deepseek-harness", "cogent"])
        self.assertEqual(r2["telecom-entity-resolution"], ["deepseek-harness", "cogent", "pi"])
        self.assertEqual(r1["intrastat-meldung"], ["cogent", "pi", "deepseek-harness"])
        self.assertEqual(r2["intrastat-meldung"], ["pi", "deepseek-harness", "cogent"])

        # Each round independently places every agent in each slot equally (4 times across 12 tasks).
        for r in (1, 2, 3):
            round_jobs = [j for j in jobs if j["round"] == r]
            for pos in range(3):
                counts: dict[str, int] = {}
                for j in round_jobs:
                    ag = j["trials"][pos]["agent"]
                    counts[ag] = counts.get(ag, 0) + 1
                self.assertEqual(counts, {"cogent": 4, "pi": 4, "deepseek-harness": 4})

    def test_verify_schedule_balance_rejects_cancelled_rotation(self) -> None:
        jobs = [
            {"task": "t1", "round": r, "trials": [{"agent": "cogent"}, {"agent": "pi"}, {"agent": "dsh"}]}
            for r in (1, 2, 3)
        ]
        with self.assertRaisesRegex(ValueError, "unbalanced agent order"):
            exp_mod.verify_schedule_balance(jobs, 3, 3)


if __name__ == "__main__":
    unittest.main()
