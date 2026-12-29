"""生成 M1 扩测 12 题 × 3 产品 × 3 轮（108 次）的冻结 Harbor 配置与清单。

只校验本地任务、Gate B 证据与运行包摘要并写出配置，不启动 Docker、代理或任何付费模型请求。
"""

from __future__ import annotations

import argparse
import asyncio
import hashlib
import json
import re
import sys
from importlib.metadata import version
from pathlib import Path
from typing import Any
from uuid import UUID

from harbor.cli.config_sources import load_config_source
from harbor.cli.config_validation import validate_job_config, validate_local_sources
from harbor.job_plan import JobPlan
from harbor.models.job.config import JobConfig, migrate_legacy_job_config
from harbor.models.task.task import Task
from yaml import safe_dump

from harbor_evidence import (
    effective_task_instruction,
    task_instruction_sha256,
    time_limit_notice,
    verify_time_limit_instructions,
)

ROOT = Path(__file__).resolve().parents[2]
EVALS = ROOT / "evals"
sys.path.insert(0, str(ROOT))

# 12 道新增题：6 大能力方向 × 每类 2 题（1 dev + 1 从未跑过的 holdout），全部零技能 / 零 MCP 依赖。
EXPANSION_TASKS: tuple[dict[str, Any], ...] = (
    {
        "task": "batched-eval-parity",
        "capability": "code_comprehension_and_debugging",
        "split": "dev",
        "concurrency": 3,
        "gate_b_archive": "2026-12-27_gate-b-oracle-nop-8newx2",
        "skills": [],
        "mcp_servers": [],
    },
    {
        "task": "mvcc-lsm-compaction",
        "capability": "code_comprehension_and_debugging",
        "split": "holdout",
        "concurrency": 3,
        "gate_b_archive": "2026-12-27_gate-b-oracle-nop-8newx2",
        "skills": [],
        "mcp_servers": [],
    },
    {
        "task": "bun-sourcemap-leak",
        "capability": "cross_file_modification_and_refactoring",
        "split": "dev",
        "concurrency": 3,
        "gate_b_archive": "2026-12-26_gate-b-oracle-nop-10x2",
        "skills": [],
        "mcp_servers": [],
    },
    {
        "task": "react-lead-form",
        "capability": "cross_file_modification_and_refactoring",
        "split": "holdout",
        "concurrency": 3,
        "gate_b_archive": "2026-12-27_gate-b-oracle-nop-8newx2",
        "skills": [],
        "mcp_servers": [],
        "allow_oracle_nonzero_exit": True,
    },
    {
        "task": "cargo-flight-dispatch",
        "capability": "long_horizon_planning_and_execution",
        "split": "dev",
        "concurrency": 3,
        "gate_b_archive": "2026-12-26_gate-b-oracle-nop-10x2",
        "skills": [],
        "mcp_servers": [],
    },
    {
        "task": "freight-dispatch-shift",
        "capability": "long_horizon_planning_and_execution",
        "split": "holdout",
        "concurrency": 3,
        "gate_b_archive": "2026-12-27_gate-b-oracle-nop-8newx2",
        "skills": [],
        "mcp_servers": [],
    },
    {
        "task": "mp-checkpoint-consolidation",
        "capability": "data_processing_and_computation",
        "split": "dev",
        "concurrency": 3,
        "gate_b_archive": "2026-12-27_gate-b-oracle-nop-8newx2",
        "skills": [],
        "mcp_servers": [],
    },
    {
        "task": "telecom-entity-resolution",
        "capability": "data_processing_and_computation",
        "split": "holdout",
        "concurrency": 2,
        "gate_b_archive": "2026-12-27_gate-b-oracle-nop-8newx2",
        "skills": [],
        "mcp_servers": [],
    },
    {
        "task": "nextjs-performance",
        "capability": "environment_ops_and_tooling",
        "split": "dev",
        "concurrency": 1,
        "gate_b_archive": "2026-12-26_gate-b-oracle-nop-10x2",
        "skills": [],
        "mcp_servers": [],
    },
    {
        "task": "intrastat-meldung",
        "capability": "environment_ops_and_tooling",
        "split": "holdout",
        "concurrency": 2,
        "gate_b_archive": "2026-12-27_gate-b-oracle-nop-8newx2",
        "skills": [],
        "mcp_servers": [],
    },
    {
        "task": "risk-scorer-replay",
        "capability": "error_recovery_and_verification",
        "split": "dev",
        "concurrency": 3,
        "gate_b_archive": "2026-12-26_gate-b-oracle-nop-10x2",
        "skills": [],
        "mcp_servers": [],
    },
    {
        "task": "wal-recovery-ordering",
        "capability": "error_recovery_and_verification",
        "split": "holdout",
        "concurrency": 3,
        "gate_b_archive": "2026-12-27_gate-b-oracle-nop-8newx2",
        "skills": [],
        "mcp_servers": [],
    },
)

AGENTS = {
    "evals.harbor.cogent_agent:CogentAgent": ("cogent", "68b99a300ccb-pi1.5.2"),
    "evals.harbor.pi_agent:PiEvalAgent": ("pi", "1.5.2"),
    "evals.harbor.dsh_agent:DeepSeekHarnessEvalAgent": ("deepseek-harness", "0.3.0-rc.4"),
}
BUNDLE = "evals/runs/runtime-cache/cogent-linux-bundle.tar.gz"
BUNDLE_SHA256 = "c3fa3095df1fcac6a7871eb5ef93d19ae97c132abc54258f522067f41000bed1"
MODEL = "openai/workbuddy/deepseek-v4.1-flash"
TIMEOUT_SEC = 1800
ROUNDS = 3


def _verify_gate_b(spec: dict[str, Any], task_path: Path) -> str:
    task = spec["task"]
    checksum = Task(task_path).checksum
    gate_path = EVALS / "reports" / spec["gate_b_archive"] / "runs.json"
    gate = json.loads(gate_path.read_bytes())
    allow_oracle_err = bool(spec.get("allow_oracle_nonzero_exit"))
    outcomes = []
    for row in gate["trials"]:
        if row["task"] != task or row["task_checksum"] != checksum:
            continue
        if row["reward_valid"] is not True:
            continue
        if row["error_kind"] == "none":
            outcomes.append((row["agent"], row["reward"]))
        elif (
            allow_oracle_err
            and row["agent"] == "oracle"
            and row["exception"] == "NonZeroAgentExitCodeError"
        ):
            outcomes.append((row["agent"], row["reward"]))
    if sorted(outcomes) != [("nop", 0), ("oracle", 1)]:
        raise ValueError(
            f"{task}: checksum or Gate B Oracle/Nop verification failed in {spec['gate_b_archive']} "
            f"(got {outcomes!r})"
        )
    return checksum


def rotated_agents(identities: list[str], base_task_index: int, round_index: int) -> list[str]:
    """Rotate agent order from canonical task index so task-shift never cancels agent-shift."""
    shift = (base_task_index + round_index) % len(identities)
    return identities[shift:] + identities[:shift]


def verify_schedule_balance(jobs: list[dict[str, Any]], identities_count: int, rounds: int) -> None:
    by_task: dict[str, list[list[str]]] = {}
    for entry in jobs:
        by_task.setdefault(entry["task"], []).append([t["agent"] for t in entry["trials"]])
    for task, orders in by_task.items():
        if len(orders) != rounds:
            raise ValueError(f"{task}: expected {rounds} rounds, got {len(orders)}")
        if rounds == identities_count:
            for pos, col in enumerate(zip(*orders, strict=True)):
                if len(set(col)) != identities_count:
                    raise ValueError(
                        f"{task}: unbalanced agent order at position {pos}: {orders}"
                    )


def _build_agent_templates() -> dict[str, Any]:
    template = JobConfig.model_validate(
        migrate_legacy_job_config(load_config_source(EVALS / "harbor/verify-1x4-low-proxy.yaml"))
    )
    by_key = {a.import_path or a.name: a for a in template.agents}
    cogent_opts = by_key["evals.harbor.cogent_agent:CogentAgent"].kwargs
    dsh_base = by_key["deepseek-harness"].model_copy(deep=True)
    dsh_base.name = None
    dsh_base.import_path = "evals.harbor.dsh_agent:DeepSeekHarnessEvalAgent"
    dsh_base.kwargs.update(
        context_window=cogent_opts["context_window"],
        max_tokens=cogent_opts["max_tokens"],
    )
    return {
        "evals.harbor.cogent_agent:CogentAgent": by_key["evals.harbor.cogent_agent:CogentAgent"],
        "evals.harbor.pi_agent:PiEvalAgent": by_key["evals.harbor.pi_agent:PiEvalAgent"],
        "evals.harbor.dsh_agent:DeepSeekHarnessEvalAgent": dsh_base,
    }


async def prepare(batch: str) -> Path:
    if not re.fullmatch(r"[a-z0-9][a-z0-9-]{0,39}", batch):
        raise ValueError("batch ID must contain 1–40 lowercase ASCII letters, digits or hyphens")
    if version("harbor") != "0.31.0":
        raise ValueError("expected Harbor 0.31.0")
    output = EVALS / "runs/harbor-retest" / batch
    if output.exists():
        raise FileExistsError(f"batch directory already exists: {output}")

    with (ROOT / BUNDLE).open("rb") as stream:
        if hashlib.file_digest(stream, "sha256").hexdigest() != BUNDLE_SHA256:
            raise ValueError("Cogent bundle differs from the frozen retest bundle")

    checksums: dict[str, str] = {}
    instruction_hashes: dict[str, str] = {}
    task_paths: dict[str, Path] = {}
    extra_instructions = [time_limit_notice(TIMEOUT_SEC)]
    for spec in EXPANSION_TASKS:
        task = spec["task"]
        path = EVALS / "datasets/terminal-bench-cpu-only" / task
        task_paths[task] = path
        checksums[task] = _verify_gate_b(spec, path)

    template = JobConfig.model_validate(
        migrate_legacy_job_config(load_config_source(EVALS / "harbor/verify-1x4-low-proxy.yaml"))
    )
    agent_templates = _build_agent_templates()
    identities = list(AGENTS)
    configs: list[tuple[str, JobConfig]] = []
    jobs: list[dict[str, Any]] = []
    tags: set[str] = set()

    canonical_index = {spec["task"]: idx for idx, spec in enumerate(EXPANSION_TASKS)}
    for round_index in range(ROUNDS):
        # 每轮轮换任务顺序，并基于题目固定索引轮换产品顺序，避免两处偏移在 mod 3 下相互抵消。
        shift_task = (round_index * 4) % len(EXPANSION_TASKS)
        ordered_specs = EXPANSION_TASKS[shift_task:] + EXPANSION_TASKS[:shift_task]
        for spec in ordered_specs:
            task = spec["task"]
            n_conc = int(spec["concurrency"])
            job = f"{task}-r{round_index + 1}"
            selected = []
            trials = []
            for identity in rotated_agents(identities, canonical_index[task], round_index):
                name, agent_version = AGENTS[identity]
                tag = f"{batch}.{job}.{name}"
                agent = agent_templates[identity].model_copy(deep=True)
                agent.model_name = MODEL
                agent.base_url = f"http://host.docker.internal:3426/tag/{tag}/v1"
                agent.kwargs["reasoning_effort"] = "low"
                if name == "cogent":
                    agent.kwargs.update(
                        bundle_path=(ROOT / BUNDLE).as_posix(),
                        max_wall_sec=TIMEOUT_SEC,
                    )
                    agent.override_timeout_sec = TIMEOUT_SEC + agent.kwargs["cleanup_sec"] + 60
                else:
                    agent.kwargs["version"] = agent_version
                    agent.override_timeout_sec = TIMEOUT_SEC
                selected.append(agent)
                trials.append({"agent": name, "version": agent_version, "proxy_tag": tag})

            config = JobConfig.model_validate({
                **template.model_dump(mode="json", exclude_unset=True),
                "job_name": job,
                "jobs_dir": (output / "jobs").as_posix(),
                "n_samples": 1,
                "n_concurrent_trials": n_conc,
                "extra_instructions": extra_instructions,
                "retry": {"max_retries": 0},
                "tasks": [{"path": task_paths[task].as_posix()}],
                "agents": [agent.model_dump(mode="json", exclude_unset=True) for agent in selected],
            })
            (await validate_job_config(config)).raise_for_errors()
            (await validate_local_sources(config)).raise_for_errors()
            planned = JobPlan.build_trial_configs(config, config.tasks, job_id=UUID(int=0))
            verify_time_limit_instructions(config, TIMEOUT_SEC)
            instruction_hash = task_instruction_sha256(effective_task_instruction(config))
            if instruction_hashes.setdefault(task, instruction_hash) != instruction_hash:
                raise ValueError(f"{task}: effective task instruction differs between rounds")
            for trial in planned:
                verify_time_limit_instructions(trial, TIMEOUT_SEC)
            planned_tags = [t.agent.base_url.split("/tag/", 1)[1].split("/", 1)[0] for t in planned]
            if planned_tags != [t["proxy_tag"] for t in trials] or tags.intersection(planned_tags):
                raise ValueError(f"{job}: unexpected or duplicate proxy tags in native Harbor trial plan")
            tags.update(planned_tags)
            configs.append((job, config))
            jobs.append({
                "job": job,
                "task": task,
                "capability": spec["capability"],
                "split": spec["split"],
                "round": round_index + 1,
                "n_concurrent_trials": n_conc,
                "trials": trials,
            })

    verify_schedule_balance(jobs, len(identities), ROUNDS)
    output.mkdir(parents=True, exist_ok=False)
    for job, config in configs:
        (output / f"{job}.yaml").write_text(
            safe_dump(config.model_dump(mode="json", exclude_unset=True), sort_keys=False),
            encoding="utf-8",
        )
    manifest = {
        "batch": batch,
        "harbor_version": version("harbor"),
        "dataset": "terminal-bench/terminal-bench-cpu-only",
        "model": MODEL,
        "reasoning_effort": "low",
        "timeout_sec": TIMEOUT_SEC,
        "rounds": ROUNDS,
        "job_count": len(jobs),
        "trial_count": len(tags),
        "default_n_concurrent_trials": 3,
        "task_catalog": [
            {
                "task": s["task"],
                "capability": s["capability"],
                "split": s["split"],
                "n_concurrent_trials": s["concurrency"],
                "gate_b_archive": s["gate_b_archive"],
                "task_checksum": checksums[s["task"]],
                "skills": s["skills"],
                "mcp_servers": s["mcp_servers"],
            }
            for s in EXPANSION_TASKS
        ],
        "task_checksums": checksums,
        "task_instruction_sha256": instruction_hashes,
        "cogent_bundle": BUNDLE,
        "cogent_bundle_sha256": BUNDLE_SHA256,
        "jobs": jobs,
    }
    (output / "plan.json").write_text(json.dumps(manifest, indent=2) + "\n", encoding="utf-8")
    print(f"Prepared {len(jobs)} Harbor job configs ({len(tags)} unique trial tags) at {output}")
    return output


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("batch", help="Unique batch ID to use for output and request tags")
    args = parser.parse_args()
    try:
        asyncio.run(prepare(args.batch))
    except (OSError, ValueError) as exc:
        parser.exit(1, f"Preparation failed: {exc}\n")


if __name__ == "__main__":
    main()
