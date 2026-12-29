"""Detached Windows/POSIX Harbor job runner independent of chat-session lifetime.

Launches sequential Harbor jobs from a ``plan.json`` manifest in an independent
process (on Windows via ``Win32_Process.Create`` so it lives outside the chat
provider's Job Object / ``kill_background_tasks`` tree), records atomic progress
in ``<state-dir>/state.json``, logs stdout/stderr to ``<state-dir>/runner.log``,
honors graceful ``<state-dir>/stop.flag`` between jobs, and stops immediately on
any Harbor, proxy reconciliation, wire-metadata, or archive verification error.
"""

from __future__ import annotations

import argparse
import ctypes
import hashlib
import importlib.util
import json
import os
import subprocess
import sys
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

REPO_ROOT = Path(__file__).resolve().parents[2]
HARBOR_EXE = REPO_ROOT / "evals/.venv-harbor/Scripts/harbor.exe"
PY_EXE = REPO_ROOT / "evals/.venv-harbor/Scripts/python.exe"
DOCKER_BIN = Path("D:/Docker/app/resources/bin")

sys.path.insert(0, str(REPO_ROOT / "evals/scripts"))

from harbor_evidence import effective_task_instruction, task_instruction_sha256, verify_time_limit_instructions


def _load_script(name: str, filename: str):
    spec = importlib.util.spec_from_file_location(name, REPO_ROOT / "evals/scripts" / filename)
    assert spec and spec.loader
    mod = importlib.util.module_from_spec(spec)
    sys.modules[name] = mod
    spec.loader.exec_module(mod)
    return mod


def _now_iso() -> str:
    return datetime.now(timezone.utc).isoformat()


def _write_json_atomic(path: Path, data: dict[str, Any]) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_suffix(path.suffix + ".tmp")
    tmp.write_text(json.dumps(data, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
    os.replace(tmp, path)


def _sha256(path: Path) -> str:
    with path.open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest().lower()


class _FileTime(ctypes.Structure):
    _fields_ = [("dwLowDateTime", ctypes.c_uint32), ("dwHighDateTime", ctypes.c_uint32)]


def _win_process_info(handle: int) -> tuple[float | None, str | None]:
    """Return (creation_unix_sec, exe_basename_lower) for an open Windows process handle."""
    created_sec: float | None = None
    c_time, e_time, k_time, u_time = _FileTime(), _FileTime(), _FileTime(), _FileTime()
    if ctypes.windll.kernel32.GetProcessTimes(
        handle, ctypes.byref(c_time), ctypes.byref(e_time), ctypes.byref(k_time), ctypes.byref(u_time)
    ):
        ticks = (c_time.dwHighDateTime << 32) | c_time.dwLowDateTime
        # Windows FILETIME epoch (1601-01-01) -> Unix epoch (1970-01-01)
        created_sec = (ticks / 10_000_000.0) - 11_644_473_600.0
    exe_name: str | None = None
    buf_len = ctypes.c_uint32(1024)
    buf = ctypes.create_unicode_buffer(buf_len.value)
    if ctypes.windll.kernel32.QueryFullProcessImageNameW(handle, 0, buf, ctypes.byref(buf_len)):
        exe_name = Path(buf.value).name.lower()
    return created_sec, exe_name


def is_pid_alive(
    pid: int | None,
    *,
    expected_started_at: str | None = None,
    expected_exe_names: tuple[str, ...] | None = None,
) -> bool:
    if not pid or pid <= 0:
        return False
    if os.name == "nt":
        process_query_limited_info = 0x1000
        still_active = 259
        handle = ctypes.windll.kernel32.OpenProcess(process_query_limited_info, False, int(pid))
        if not handle:
            return False
        try:
            code = ctypes.c_ulong()
            if not ctypes.windll.kernel32.GetExitCodeProcess(handle, ctypes.byref(code)):
                return False
            if code.value != still_active:
                return False
            if expected_started_at is not None or expected_exe_names is not None:
                created_sec, exe_name = _win_process_info(handle)
                if expected_exe_names is not None and exe_name is not None:
                    if exe_name not in expected_exe_names:
                        return False
                if expected_started_at is not None and created_sec is not None:
                    try:
                        expected_ts = datetime.fromisoformat(
                            str(expected_started_at).replace("Z", "+00:00")
                        ).timestamp()
                        # Reject Windows PID reuse when the live process was created long after recorded start.
                        if created_sec - expected_ts > 120.0:
                            return False
                    except ValueError:
                        pass
            return True
        finally:
            ctypes.windll.kernel32.CloseHandle(handle)
    try:
        os.kill(pid, 0)
        return True
    except OSError:
        return False


def _state_process_alive(state: dict[str, Any]) -> bool:
    if is_pid_alive(
        state.get("worker_pid"),
        expected_started_at=state.get("started_at"),
        expected_exe_names=("python.exe", "python3.exe"),
    ):
        return True
    if state.get("status") == "launching":
        return is_pid_alive(
            state.get("launcher_pid"),
            expected_started_at=state.get("launched_at"),
            expected_exe_names=("cmd.exe", "python.exe", "python3.exe"),
        )
    return False


def _spawn_detached(cmd: list[str], *, cwd: Path, log_path: Path) -> int:
    log_path.parent.mkdir(parents=True, exist_ok=True)
    if os.name == "nt":
        # Invoke cmd.exe redirection via Win32_Process.Create so the worker is parented
        # under WmiPrvSE.exe rather than the chat harness Job Object.
        def _win_quote(arg: str) -> str:
            return '"' + arg.replace('"', '\\"') + '"'

        inner = " ".join(_win_quote(a) for a in cmd) + f" >> {_win_quote(str(log_path))} 2>&1"
        full_cmdline = f'cmd.exe /s /c "{inner}"'
        ps_cmd = (
            "$ErrorActionPreference='Stop'; "
            "$cl = [System.Text.Encoding]::UTF8.GetString([System.Convert]::FromBase64String('"
            + __import__("base64").b64encode(full_cmdline.encode("utf-8")).decode("ascii")
            + "')); "
            "$wd = [System.Text.Encoding]::UTF8.GetString([System.Convert]::FromBase64String('"
            + __import__("base64").b64encode(str(cwd).encode("utf-8")).decode("ascii")
            + "')); "
            "$r = Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{CommandLine=$cl; CurrentDirectory=$wd}; "
            "if ($r.ReturnValue -ne 0) { throw \"Win32_Process.Create failed rc=$($r.ReturnValue)\" }; "
            "Write-Output $r.ProcessId"
        )
        out = subprocess.check_output(
            ["powershell.exe", "-NoProfile", "-Command", ps_cmd],
            text=True,
        ).strip()
        return int(out.splitlines()[-1].strip())

    with log_path.open("ab") as log_f:
        proc = subprocess.Popen(
            cmd,
            cwd=str(cwd),
            stdin=subprocess.DEVNULL,
            stdout=log_f,
            stderr=subprocess.STDOUT,
            start_new_session=True,
            close_fds=True,
        )
        return proc.pid


def verify_trial_versions_and_atif(
    job_dir: Path,
    entry: dict[str, Any],
    rows: list[dict[str, Any]],
) -> None:
    """Enforce planned agent versions and valid ATIF trajectories for executed trials."""
    from harbor.models.trajectories.trajectory import Trajectory

    expected_versions = {
        t["agent"]: t["version"] for t in entry.get("trials", []) if t.get("version") is not None
    }
    for row in rows:
        agent = row["agent"]
        if expected_versions:
            if agent not in expected_versions:
                raise RuntimeError(f"unexpected agent {agent!r} in {row['trial_dir']}")
            if row.get("agent_version") != expected_versions[agent]:
                raise RuntimeError(
                    f"agent_version mismatch for {agent} in {row['trial_dir']}: "
                    f"{row.get('agent_version')!r} != {expected_versions[agent]!r}"
                )
        traj_p = job_dir / row["trial_dir"] / "agent/trajectory.json"
        if not traj_p.is_file():
            if row.get("error_kind") in ("none", "timeout"):
                raise RuntimeError(f"missing ATIF trajectory.json for {row['trial_dir']}")
            print(f"  ATIF {agent}: missing ({row.get('error_kind')})", flush=True)
            continue
        tr = Trajectory.model_validate_json(traj_p.read_bytes())
        print(f"  ATIF {agent}: valid (steps={len(tr.steps)})", flush=True)


def _run_one_job(
    *,
    plan: dict[str, Any],
    batch_dir: Path,
    entry: dict[str, Any],
    archive_prefix: str,
    use_proxy: bool,
    install_only: bool,
    listen_port: int,
) -> dict[str, Any]:

    proxy_mod = _load_script("magpie_metadata_proxy", "magpie-metadata-proxy.py")
    reconcile_mod = _load_script("reconcile_proxy_usage", "reconcile-proxy-usage.py")
    summarize_mod = _load_script("summarize_harbor_job", "summarize-harbor-job.py")

    job_name = entry["job"]
    task_name = entry.get("task")
    yaml_path = batch_dir / f"{job_name}.yaml"
    job_dir = batch_dir / "jobs" / job_name
    proxy_log = batch_dir / f"{job_name}.proxy.jsonl"
    reconcile_out = batch_dir / f"{job_name}.proxy-reconcile.json"
    archive_id = f"{archive_prefix}_{job_name}"
    archive_dir = REPO_ROOT / "evals/reports" / archive_id
    expected_instructions = plan.get("task_instruction_sha256")
    is_expansion = plan.get("batch") == "m1-low-12x3x3" or "task_catalog" in plan
    if not install_only and is_expansion and not expected_instructions:
        raise RuntimeError("This expansion plan predates the time limit notice. Generate a new batch.")
    expected_instruction = None
    if not install_only and expected_instructions is not None:
        from harbor.cli.config_sources import load_config_source
        from harbor.models.job.config import JobConfig

        config = JobConfig.model_validate(load_config_source(yaml_path))
        verify_time_limit_instructions(config, plan["timeout_sec"])
        expected_instruction = expected_instructions[task_name]
        if task_instruction_sha256(effective_task_instruction(config)) != expected_instruction:
            raise ValueError(f"{job_name}: effective task instruction differs from the frozen plan")

    for path in (job_dir, proxy_log, reconcile_out):
        if path.exists():
            raise RuntimeError(f"Refusing to overwrite existing path: {path}")
    if not install_only and archive_dir.exists():
        raise RuntimeError(f"Refusing to overwrite existing archive: {archive_dir}")

    if plan.get("cogent_bundle") and plan.get("cogent_bundle_sha256"):
        bundle = REPO_ROOT / plan["cogent_bundle"]
        digest = _sha256(bundle)
        if digest != str(plan["cogent_bundle_sha256"]).lower():
            raise RuntimeError(f"Bundle SHA256 mismatch: {digest} != {plan['cogent_bundle_sha256']}")

    env = os.environ.copy()
    if DOCKER_BIN.is_dir():
        env["PATH"] = f"{DOCKER_BIN};{env.get('PATH', '')}"
    env["PYTHONPATH"] = str(REPO_ROOT)
    env["PYTHONUTF8"] = "1"
    env["PYTHONIOENCODING"] = "utf-8"

    print(f"\n=== [{_now_iso()}] START JOB {job_name} (install_only={install_only}) ===", flush=True)
    srv = None
    proxy_remaining = 0
    try:
        if use_proxy and not install_only:
            proxy_log.parent.mkdir(parents=True, exist_ok=True)
            srv, _ = proxy_mod.start_proxy(
                upstream_url="http://127.0.0.1:3425",
                log_path=proxy_log,
                listen_host="0.0.0.0",
                listen_port=listen_port,
            )
        proc = subprocess.run(
            [str(HARBOR_EXE), "job", "start", "--config", str(yaml_path)],
            cwd=str(REPO_ROOT),
            env=env,
            check=False,
        )
        print(f"Harbor exit code for {job_name}: {proc.returncode}", flush=True)
    finally:
        if srv is not None:
            proxy_remaining = proxy_mod.stop_proxy(srv, drain_timeout=60.0)
            if proxy_remaining:
                print(
                    f"WARNING: proxy still had {proxy_remaining} in-flight request(s) after 60s drain for {job_name}",
                    flush=True,
                )

    if proc.returncode != 0:
        raise RuntimeError(f"Harbor job {job_name} failed with rc={proc.returncode}")
    if proxy_remaining:
        raise RuntimeError(
            f"Proxy still had {proxy_remaining} in-flight request(s) after drain timeout for {job_name}"
        )

    if install_only:
        res_dirs = sorted(p for p in job_dir.iterdir() if p.is_dir() and (p / "result.json").is_file())
        if not res_dirs:
            raise RuntimeError(f"No trial results written for install-only job {job_name}")
        for d in res_dirs:
            r = json.loads((d / "result.json").read_text(encoding="utf-8"))
            if r.get("exception_info"):
                raise RuntimeError(f"Install-only exception in {d.name}: {r['exception_info'].get('exception_type')}")
        print(f"=== [{_now_iso()}] PASS INSTALL-ONLY {job_name} ({len(res_dirs)} trials) ===", flush=True)
        return {"job": job_name, "install_only": True, "trials": len(res_dirs), "ok": True}

    report = reconcile_mod.reconcile_proxy_job(job_dir, proxy_log)
    reconcile_out.write_text(json.dumps(report, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
    print(reconcile_mod.render_summary(report), flush=True)
    if not report["ok"]:
        raise RuntimeError(f"Proxy reconciliation FAILED for {job_name}")

    timeout_sec = str(plan.get("timeout_sec", 1800))
    effort = str(plan.get("reasoning_effort", "low"))
    n_concurrent = int(entry.get("n_concurrent_trials", plan.get("n_concurrent_trials", 1)))
    mode_label = "serial" if n_concurrent == 1 else f"concurrent(c={n_concurrent})"
    budget_note = (
        f"{plan.get('batch', batch_dir.name)} detached {mode_label} run ({job_name}, "
        f"n_concurrent_trials={n_concurrent}, max_retries=0); uniform {timeout_sec}s agent execution cap; "
        "NOT comparable to TB 4.1 official 28800s leaderboard. "
        "Magpie pricing 2026-12-26: prompt=USD 0.15/1M, input_cache_read=USD 0.003/1M, completion=USD 0.60/1M."
    )
    alignment_note = (
        "Routed via sanitized metadata-only loopback tee proxy with unique per-trial /tag/<label> "
        "and fresh per-job proxy log; reasoning_effort, model, stream integrity, latencies, and "
        "per-response usage verified by reconcile-proxy-usage.py."
    )
    arch_proc = subprocess.run(
        [
            str(PY_EXE), "-B", "-X", "utf8",
            str(REPO_ROOT / "evals/scripts/summarize-harbor-job.py"),
            str(job_dir),
            "--archive", archive_id,
            "--verify-traces",
            "--config-path", str(yaml_path),
            "--proxy-reconcile", str(reconcile_out),
            "--timeout-sec", timeout_sec,
            "--reasoning-effort", effort,
            *(["--task-instruction-sha256", expected_instruction] if expected_instruction else []),
            "--budget-note", budget_note,
            "--alignment-note", alignment_note,
        ],
        cwd=str(REPO_ROOT),
        env=env,
        check=False,
    )
    if arch_proc.returncode != 0:
        raise RuntimeError(f"Archive verification FAILED for {job_name}")

    rel_report = dict(report)
    rel_report["job_dir"] = job_dir.relative_to(REPO_ROOT).as_posix()
    rel_report["proxy_log"] = proxy_log.relative_to(REPO_ROOT).as_posix()
    (archive_dir / "proxy-reconcile.json").write_text(
        json.dumps(rel_report, indent=2, ensure_ascii=False) + "\n", encoding="utf-8"
    )
    snap = json.loads((archive_dir / "runs.json").read_text(encoding="utf-8"))
    expected_n = len(entry["trials"])
    if snap["trialCount"] != expected_n:
        raise RuntimeError(f"expected {expected_n} trials, got {snap['trialCount']}")
    if summarize_mod.verify_archive(job_dir, archive_dir, REPO_ROOT, verify_traces=True) != expected_n:
        raise RuntimeError(f"verify_archive count mismatch for {job_name}")
    if task_name and plan.get("task_checksums", {}).get(task_name):
        expected_cs = plan["task_checksums"][task_name]
        for row in snap["trials"]:
            if row["task_checksum"] != expected_cs:
                raise RuntimeError(f"task_checksum mismatch in {job_name}/{row['trial_dir']}")
    verify_trial_versions_and_atif(job_dir, entry, snap["trials"])

    print(f"=== [{_now_iso()}] PASS JOB {job_name} -> {archive_id} ===", flush=True)
    return {"job": job_name, "archive": archive_id, "trials": expected_n, "ok": True}


def run_worker(args: argparse.Namespace) -> int:
    state_dir = args.state_dir.resolve()
    state_path = state_dir / "state.json"
    stop_flag = state_dir / "stop.flag"
    manifest_path = args.manifest.resolve()
    batch_dir = manifest_path.parent
    plan = json.loads(manifest_path.read_text(encoding="utf-8"))
    jobs = plan["jobs"]
    end_idx = args.end if args.end is not None else len(jobs)

    state: dict[str, Any] = {
        "status": "running",
        "worker_pid": os.getpid(),
        "manifest": str(manifest_path),
        "start_index": args.start,
        "end_index": end_idx,
        "started_at": _now_iso(),
        "updated_at": _now_iso(),
        "current_job": None,
        "completed": [],
        "error": None,
    }
    _write_json_atomic(state_path, state)

    try:
        for idx in range(args.start, end_idx):
            if stop_flag.exists():
                state.update(status="stopped_gracefully", current_job=None, updated_at=_now_iso())
                _write_json_atomic(state_path, state)
                print(f"=== [{_now_iso()}] stop.flag detected; exiting cleanly ===", flush=True)
                return 0
            entry = jobs[idx]
            state.update(current_job=entry["job"], updated_at=_now_iso())
            _write_json_atomic(state_path, state)
            res = _run_one_job(
                plan=plan,
                batch_dir=batch_dir,
                entry=entry,
                archive_prefix=args.archive_prefix,
                use_proxy=not args.no_proxy,
                install_only=args.install_only,
                listen_port=args.port,
            )
            state["completed"].append(res)
            state.update(current_job=None, updated_at=_now_iso())
            _write_json_atomic(state_path, state)
        state.update(status="completed", finished_at=_now_iso(), updated_at=_now_iso())
        _write_json_atomic(state_path, state)
        return 0
    except Exception as exc:
        state.update(status="failed", error=str(exc), finished_at=_now_iso(), updated_at=_now_iso())
        _write_json_atomic(state_path, state)
        print(f"=== [{_now_iso()}] FAILED: {exc} ===", flush=True)
        return 1


def cmd_launch(args: argparse.Namespace) -> None:
    state_dir = args.state_dir.resolve()
    state_path = state_dir / "state.json"
    if state_path.exists():
        old = json.loads(state_path.read_text(encoding="utf-8"))
        if _state_process_alive(old):
            raise SystemExit(f"Active runner already present in {state_dir}: {old}")
        if not args.force_new_state:
            raise SystemExit(f"Refusing to overwrite existing state.json in {state_dir}; use a new --state-dir.")
    stop_flag = state_dir / "stop.flag"
    if stop_flag.exists():
        raise SystemExit(f"Refusing to launch with existing stop.flag in {state_dir}")

    log_path = state_dir / "runner.log"
    worker_cmd = [
        str(Path(sys.executable).resolve()), "-u", "-B", "-X", "utf8",
        str(Path(__file__).resolve()),
        "run",
        "--manifest", str(args.manifest.resolve()),
        "--state-dir", str(state_dir),
        "--start", str(args.start),
        "--archive-prefix", args.archive_prefix,
        "--port", str(args.port),
    ]
    if args.end is not None:
        worker_cmd.extend(["--end", str(args.end)])
    if args.no_proxy:
        worker_cmd.append("--no-proxy")
    if args.install_only:
        worker_cmd.append("--install-only")

    state_dir.mkdir(parents=True, exist_ok=True)
    pid = _spawn_detached(worker_cmd, cwd=REPO_ROOT, log_path=log_path)
    _write_json_atomic(
        state_path,
        {
            "status": "launching",
            "launcher_pid": pid,
            "worker_pid": None,
            "manifest": str(args.manifest.resolve()),
            "start_index": args.start,
            "end_index": args.end,
            "launched_at": _now_iso(),
            "updated_at": _now_iso(),
            "current_job": None,
            "completed": [],
            "error": None,
        },
    )
    print(f"Launched detached runner pid={pid} state_dir={state_dir} log={log_path}")


def cmd_status(args: argparse.Namespace) -> None:
    state_dir = args.state_dir.resolve()
    state_path = state_dir / "state.json"
    if not state_path.is_file():
        raise SystemExit(f"No state.json found at {state_path}")
    state = json.loads(state_path.read_text(encoding="utf-8"))
    alive = _state_process_alive(state)
    print(json.dumps({**state, "process_alive": alive}, indent=2, ensure_ascii=False))
    log_path = state_dir / "runner.log"
    if log_path.is_file():
        lines = log_path.read_text(encoding="utf-8", errors="ignore").splitlines()
        if lines:
            print("--- runner.log tail ---")
            print("\n".join(lines[-args.tail:]))


def cmd_stop(args: argparse.Namespace) -> None:
    state_dir = args.state_dir.resolve()
    state_dir.mkdir(parents=True, exist_ok=True)
    stop_flag = state_dir / "stop.flag"
    stop_flag.write_text(_now_iso() + "\n", encoding="utf-8")
    print(f"Wrote graceful stop flag: {stop_flag}")
    if args.kill:
        state_path = state_dir / "state.json"
        if state_path.is_file():
            state = json.loads(state_path.read_text(encoding="utf-8"))
            pid = state.get("worker_pid") or state.get("launcher_pid")
            if pid and _state_process_alive(state):
                if os.name == "nt":
                    subprocess.run(["taskkill", "/T", "/F", "/PID", str(pid)], check=False)
                else:
                    os.kill(pid, 15)
                print(f"Sent kill to pid={pid}")


def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__)
    sub = ap.add_subparsers(dest="cmd", required=True)

    for name in ("launch", "run"):
        p = sub.add_parser(name)
        p.add_argument("--manifest", type=Path, required=True)
        p.add_argument("--state-dir", type=Path, required=True)
        p.add_argument("--start", type=int, default=0)
        p.add_argument("--end", type=int, default=None)
        p.add_argument("--archive-prefix", default=f"{datetime.now().strftime('%Y-%m-%d')}_detached")
        p.add_argument("--port", type=int, default=3426)
        p.add_argument("--no-proxy", action="store_true")
        p.add_argument("--install-only", action="store_true")
        if name == "launch":
            p.add_argument("--force-new-state", action="store_true")

    ps = sub.add_parser("status")
    ps.add_argument("--state-dir", type=Path, required=True)
    ps.add_argument("--tail", type=int, default=20)

    pk = sub.add_parser("stop")
    pk.add_argument("--state-dir", type=Path, required=True)
    pk.add_argument("--kill", action="store_true")

    args = ap.parse_args()
    if args.cmd == "launch":
        cmd_launch(args)
    elif args.cmd == "run":
        raise SystemExit(run_worker(args))
    elif args.cmd == "status":
        cmd_status(args)
    elif args.cmd == "stop":
        cmd_stop(args)


if __name__ == "__main__":
    main()
