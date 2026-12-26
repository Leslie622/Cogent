"""生成三组复测的 Harbor 配置和清单。只校验本地输入并写配置。"""

from __future__ import annotations

import argparse
import asyncio
import hashlib
import json
import re
import sys
from importlib.metadata import version
from pathlib import Path
from uuid import UUID

from harbor.cli.config_sources import load_config_source
from harbor.cli.config_validation import validate_job_config, validate_local_sources
from harbor.job_plan import JobPlan
from harbor.models.job.config import JobConfig, migrate_legacy_job_config
from harbor.models.task.task import Task
from yaml import safe_dump

ROOT = Path(__file__).resolve().parents[2]
EVALS = ROOT / "evals"
# 直接运行脚本时，Harbor 仍需从仓库根导入本地适配器。
sys.path.insert(0, str(ROOT))
TASKS = (
    "production-planning",
    "embedding-drift-monitor",
    "session-window-debug",
)
AGENTS = {
    "evals.harbor.cogent_agent:CogentAgent": ("cogent", "68b99a300ccb-pi1.5.2"),
    "evals.harbor.pi_agent:PiEvalAgent": ("pi", "1.5.2"),
    "deepseek-harness": ("deepseek-harness", "0.3.0-rc.4"),
}
BUNDLE = "evals/runs/runtime-cache/cogent-linux-bundle.tar.gz"
BUNDLE_SHA256 = "c3fa3095df1fcac6a7871eb5ef93d19ae97c132abc54258f522067f41000bed1"
MODEL = "openai/workbuddy/deepseek-v4.1-flash"
TIMEOUT_SEC = 1800
ROUNDS = 3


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

    gate = json.loads((EVALS / "reports/2026-12-26_gate-b-oracle-nop-10x2/runs.json").read_bytes())
    checksums = {}
    task_paths = {task: EVALS / "datasets/terminal-bench-cpu-only" / task for task in TASKS}
    for task, path in task_paths.items():
        checksum = Task(path).checksum
        outcomes = sorted(
            (row["agent"], row["reward"]) for row in gate["trials"]
            if row["task"] == task and row["task_checksum"] == checksum
            and row["reward_valid"] is True and row["error_kind"] == "none"
        )
        if outcomes != [("nop", 0), ("oracle", 1)]:
            raise ValueError(f"{task}: task checksum or Oracle/Nop results differ from Gate B")
        checksums[task] = checksum

    template = JobConfig.model_validate(migrate_legacy_job_config(
        load_config_source(EVALS / "harbor/verify-1x4-low-proxy.yaml"),
    ))
    agents = {agent.import_path or agent.name: agent for agent in template.agents}
    configs = []
    jobs = []
    tags = set()
    identities = list(AGENTS)
    cogent_options = agents[identities[0]].kwargs
    for round_index in range(ROUNDS):
        task_order = TASKS[round_index:] + TASKS[:round_index]
        for task in task_order:
            job = f"{task}-r{round_index + 1}"
            selected = []
            trials = []
            shift = (round_index + TASKS.index(task)) % len(identities)
            for identity in identities[shift:] + identities[:shift]:
                name, agent_version = AGENTS[identity]
                tag = f"{batch}.{job}.{name}"
                agent = agents[identity].model_copy(deep=True)
                agent.model_name = MODEL
                agent.base_url = f"http://host.docker.internal:3426/tag/{tag}/v1"
                agent.kwargs["reasoning_effort"] = "low"
                if name == "cogent":
                    agent.kwargs.update(bundle_path=(ROOT / BUNDLE).as_posix(), max_wall_sec=TIMEOUT_SEC)
                    agent.override_timeout_sec = TIMEOUT_SEC + agent.kwargs["cleanup_sec"] + 60
                else:
                    agent.kwargs["version"] = agent_version
                    agent.override_timeout_sec = TIMEOUT_SEC
                if name == "deepseek-harness":
                    agent.kwargs.update(
                        context_window=cogent_options["context_window"],
                        max_tokens=cogent_options["max_tokens"],
                    )
                selected.append(agent)
                trials.append({"agent": name, "version": agent_version, "proxy_tag": tag})

            config = JobConfig.model_validate({
                **template.model_dump(mode="json", exclude_unset=True),
                "job_name": job,
                "jobs_dir": (output / "jobs").as_posix(),
                "n_samples": 1,
                "n_concurrent_trials": 1,
                "retry": {"max_retries": 0},
                "tasks": [{"path": task_paths[task].as_posix()}],
                "agents": [agent.model_dump(mode="json", exclude_unset=True) for agent in selected],
            })
            (await validate_job_config(config)).raise_for_errors()
            (await validate_local_sources(config)).raise_for_errors()
            planned = JobPlan.build_trial_configs(config, config.tasks, job_id=UUID(int=0))
            planned_tags = [trial.agent.base_url.split("/tag/", 1)[1].split("/", 1)[0] for trial in planned]
            if planned_tags != [trial["proxy_tag"] for trial in trials] or tags.intersection(planned_tags):
                raise ValueError(f"{job}: unexpected or duplicate proxy tags in native Harbor trial plan")
            tags.update(planned_tags)
            configs.append((job, config))
            jobs.append({"job": job, "task": task, "round": round_index + 1, "trials": trials})

    output.mkdir(parents=True, exist_ok=False)
    for job, config in configs:
        (output / f"{job}.yaml").write_text(
            safe_dump(config.model_dump(mode="json", exclude_unset=True), sort_keys=False), encoding="utf-8",
        )
    manifest = {
        "batch": batch, "harbor_version": version("harbor"), "model": MODEL,
        "reasoning_effort": "low", "timeout_sec": TIMEOUT_SEC, "trial_count": len(tags),
        "task_checksums": checksums, "cogent_bundle": BUNDLE, "cogent_bundle_sha256": BUNDLE_SHA256,
        "jobs": jobs,
    }
    (output / "plan.json").write_text(json.dumps(manifest, indent=2) + "\n", encoding="utf-8")
    print(f"Prepared {len(jobs)} Harbor job configs with {len(tags)} unique trial tags at {output}")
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
