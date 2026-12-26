"""Reconcile a Harbor job directory after interruption, cancel, or restart.

Does NOT mutate Harbor's native ``<job_dir>/result.json``. Instead, inspects:
- Job-level ``result.json`` vs actual on-disk trial directories and ``result.json`` files.
- Verifier output consistency (``reward.json``, ``reward.txt``, ``reward-details.json``).
- Recovered trial provenance (``recoveredAfterHostCancel``), ``task_checksum``,
  ``reward_valid``, ``verifier_environment_mode``, and ``requested_reasoning_effort``.
- Optional live Docker containers matching trial names (read-only; pass ``--no-docker`` in tests).

With ``--stamp-recovered``, updates ONLY recovered trials' ``result.json`` to record
``reward_valid`` and ``verifier_environment_mode`` (e.g. ``separate``) after verifying
that ``verifier/reward.json``, ``reward.txt``, and ``reward-details.json`` agree.
Writes ``<job_dir>/reconciliation.json``.
"""

from __future__ import annotations

import argparse
import json
import subprocess
from datetime import datetime, timezone
from pathlib import Path
from typing import Any
from uuid import NAMESPACE_URL, UUID, uuid5


def _read_json(path: Path) -> dict[str, Any] | None:
    if not path.is_file():
        return None
    try:
        return json.loads(path.read_text(encoding="utf-8"))
    except Exception:
        return None


def _check_verifier_consistency(trial_dir: Path, res: dict[str, Any] | None) -> tuple[bool, list[str]]:
    issues: list[str] = []
    vdir = trial_dir / "verifier"
    rj = _read_json(vdir / "reward.json")
    rd = _read_json(vdir / "reward-details.json")
    rt_path = vdir / "reward.txt"
    rt_val: float | None = None
    if rt_path.is_file():
        raw = rt_path.read_text(encoding="utf-8", errors="ignore").strip()
        try:
            rt_val = float(raw)
        except ValueError:
            issues.append(f"invalid reward.txt: {raw!r}")

    rj_val = rj.get("reward") if isinstance(rj, dict) else None
    rd_val: float | None = None
    if isinstance(rd, dict):
        rew_obj = rd.get("reward")
        if isinstance(rew_obj, dict) and rew_obj.get("score") is not None:
            rd_val = float(rew_obj["score"])
        elif isinstance(rew_obj, (int, float)):
            rd_val = float(rew_obj)

    res_val = None
    if isinstance(res, dict):
        rv = ((res.get("verifier_result") or {}).get("rewards") or {}).get("reward")
        if rv is not None:
            res_val = float(rv)

    vals = [float(v) for v in (rj_val, rt_val, rd_val, res_val) if v is not None]
    if not vals:
        issues.append("no verifier reward found")
        return False, issues
    if len({round(v, 6) for v in vals}) > 1:
        issues.append(
            f"reward mismatch: reward.json={rj_val}, reward.txt={rt_val}, "
            f"reward-details.json={rd_val}, result.json={res_val}"
        )
    if rj is None:
        issues.append("missing verifier/reward.json")
    if rd is None:
        issues.append("missing verifier/reward-details.json")
    return len(issues) == 0, issues


def _list_docker_containers(prefixes: list[str]) -> list[str]:
    if not prefixes:
        return []
    try:
        out = subprocess.check_output(
            ["docker", "ps", "-a", "--format", "{{.Names}} | {{.Status}}"],
            text=True,
            stderr=subprocess.DEVNULL,
            timeout=10,
        )
    except Exception:
        return []
    hits: list[str] = []
    lower_prefixes = [p.lower() for p in prefixes]
    for line in out.splitlines():
        name_part = line.split("|", 1)[0].strip().lower()
        if any(name_part.startswith(lp) for lp in lower_prefixes):
            hits.append(line.strip())
    return hits


def _is_valid_uuid(value: Any) -> bool:
    if not isinstance(value, str):
        return False
    try:
        UUID(value)
        return True
    except ValueError:
        return False


def repair_recovered_trial_result(
    trial_dir: Path,
    res: dict[str, Any],
    cfg: dict[str, Any],
    *,
    verifier_mode: str = "separate",
) -> tuple[dict[str, Any], bool]:
    """Normalize a recovered trial result to satisfy Harbor's TrialResult schema.

    Preserves any prior non-UUID id in ``agent_result.metadata.legacyRecoveredTrialId``
    and validates the result through ``harbor.models.trial.result.TrialResult``.
    """
    from harbor.models.trial.result import TrialResult

    changed = False
    ar = res.setdefault("agent_result", {})
    meta = ar.setdefault("metadata", {})

    if not _is_valid_uuid(res.get("id")):
        old_id = res.get("id")
        if old_id is not None and "legacyRecoveredTrialId" not in meta:
            meta["legacyRecoveredTrialId"] = str(old_id)
        res["id"] = str(uuid5(NAMESPACE_URL, f"cogent-eval-recovered:{trial_dir.name}"))
        changed = True
    if res.get("schema_version") != 1:
        res["schema_version"] = 1
        changed = True
    uri = trial_dir.resolve().as_uri()
    if res.get("trial_uri") != uri:
        res["trial_uri"] = uri
        changed = True
    if "source" not in res:
        res["source"] = None
        changed = True
    if not res.get("config") and cfg:
        res["config"] = cfg
        changed = True
    if not res.get("started_at"):
        setup_start = (res.get("agent_setup") or {}).get("started_at")
        if setup_start:
            res["started_at"] = setup_start
            changed = True
    if not res.get("finished_at"):
        exec_end = (res.get("agent_execution") or {}).get("finished_at")
        if exec_end:
            res["finished_at"] = exec_end
            changed = True
    if res.get("reward_valid") is None:
        res["reward_valid"] = True
        changed = True
    if not res.get("verifier_environment_mode"):
        res["verifier_environment_mode"] = verifier_mode
        changed = True

    # Validate strictly against Harbor's native TrialResult schema (raises if incompatible).
    TrialResult.model_validate(res)
    return res, changed


def reconcile_job(
    job_dir: Path,
    *,
    check_docker: bool = True,
    stamp_recovered: bool = False,
    verifier_mode: str = "separate",
) -> dict[str, Any]:
    job_res = _read_json(job_dir / "result.json") or {}
    job_stats = job_res.get("stats") or {}

    trial_dirs = sorted(p for p in job_dir.iterdir() if p.is_dir())
    records: list[dict[str, Any]] = []
    stamped: list[str] = []
    incomplete: list[str] = []
    mismatched: list[str] = []

    for td in trial_dirs:
        res_path = td / "result.json"
        res = _read_json(res_path)
        cfg = _read_json(td / "config.json") or {}
        if res is None:
            incomplete.append(td.name)
            records.append(
                {
                    "trial_dir": td.name,
                    "state": "missing_result_json",
                    "has_agent_dir": (td / "agent").is_dir(),
                    "has_verifier_dir": (td / "verifier").is_dir(),
                }
            )
            continue

        meta = ((res.get("agent_result") or {}).get("metadata")) or {}
        recovered = bool(meta.get("recoveredAfterHostCancel"))
        v_ok, v_issues = _check_verifier_consistency(td, res)
        if not v_ok:
            mismatched.append(td.name)

        schema_valid: bool | None = None
        if stamp_recovered and recovered and v_ok:
            res, changed = repair_recovered_trial_result(
                td, res, cfg, verifier_mode=verifier_mode
            )
            schema_valid = True
            if changed:
                res_path.write_text(json.dumps(res, indent=2, ensure_ascii=False), encoding="utf-8")
                stamped.append(td.name)
        else:
            try:
                from harbor.models.trial.result import TrialResult

                TrialResult.model_validate(res)
                schema_valid = True
            except Exception:
                schema_valid = False

        req_effort = (((res.get("config") or {}).get("agent") or {}).get("kwargs") or {}).get("reasoning_effort")
        if req_effort is None:
            req_effort = ((cfg.get("agent") or {}).get("kwargs") or {}).get("reasoning_effort")

        records.append(
            {
                "trial_dir": td.name,
                "trial_id": res.get("id"),
                "agent": (res.get("agent_info") or {}).get("name"),
                "task": str(res.get("task_name") or "").split("/")[-1],
                "task_checksum_present": bool(str(res.get("task_checksum") or "").strip()),
                "requested_reasoning_effort": req_effort,
                "recovered_after_host_cancel": recovered,
                "reward_valid": res.get("reward_valid"),
                "verifier_environment_mode": res.get("verifier_environment_mode"),
                "harbor_schema_valid": schema_valid,
                "verifier_consistent": v_ok,
                "verifier_issues": v_issues,
            }
        )

    completed_count = len(trial_dirs) - len(incomplete)
    stale_job_result = bool(
        job_res
        and (
            job_stats.get("n_completed_trials") != completed_count
            or job_stats.get("n_running_trials") not in (None, 0)
            or (job_res.get("finished_at") is None and completed_count == len(trial_dirs))
        )
    )
    active_containers = _list_docker_containers([p.name for p in trial_dirs]) if check_docker else []

    report = {
        "schemaVersion": 1,
        "reconciledAt": datetime.now(timezone.utc).isoformat(),
        "jobDir": str(job_dir),
        "nativeJobResult": {
            "n_total_trials": job_res.get("n_total_trials"),
            "n_completed_trials": job_stats.get("n_completed_trials"),
            "n_running_trials": job_stats.get("n_running_trials"),
            "finished_at": job_res.get("finished_at"),
            "stale": stale_job_result,
        },
        "onDisk": {
            "trial_dirs": len(trial_dirs),
            "with_result_json": completed_count,
            "incomplete": incomplete,
            "recovered": [r["trial_dir"] for r in records if r.get("recovered_after_host_cancel")],
            "verifier_issues": mismatched,
            "stamped_recovered": stamped,
        },
        "matchingDockerContainers": active_containers,
        "trials": records,
    }
    (job_dir / "reconciliation.json").write_text(
        json.dumps(report, indent=2, ensure_ascii=False),
        encoding="utf-8",
    )
    return report


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("job_dir", type=Path)
    ap.add_argument("--no-docker", action="store_true")
    ap.add_argument(
        "--stamp-recovered",
        action="store_true",
        help="Stamp reward_valid=true and verifier_environment_mode on recovered trials whose verifier files agree.",
    )
    ap.add_argument("--verifier-mode", default="separate")
    args = ap.parse_args()
    rep = reconcile_job(
        args.job_dir.resolve(),
        check_docker=not args.no_docker,
        stamp_recovered=args.stamp_recovered,
        verifier_mode=args.verifier_mode,
    )
    print(json.dumps(rep, indent=2, ensure_ascii=False))


if __name__ == "__main__":
    main()
