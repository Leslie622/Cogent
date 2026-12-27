"""Regression tests for M1 12-task expansion schedule rotation."""

from __future__ import annotations

import importlib.util
import sys
import unittest
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parents[2]
_spec = importlib.util.spec_from_file_location(
    "prepare_harbor_expansion",
    REPO_ROOT / "evals/scripts/prepare-harbor-expansion.py",
)
assert _spec and _spec.loader
exp_mod = importlib.util.module_from_spec(_spec)
sys.modules["prepare_harbor_expansion"] = exp_mod
_spec.loader.exec_module(exp_mod)


class PrepareExpansionTests(unittest.TestCase):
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
