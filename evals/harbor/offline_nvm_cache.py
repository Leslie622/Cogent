"""Shared offline .nvm tarball cache helper for Harbor x86_64 glibc containers.

Keeps every trial container clean (no shared writable volumes) while eliminating
repeated public downloads of nvm, Node, pi, and DeepSeek Harness.
Each tarball requires a sidecar ``<filename>.sha256`` digest file; corrupt or
tampered archives fail fast with ``ValueError`` instead of unpacking silently.
"""

from __future__ import annotations

import hashlib
import os
import shlex
from pathlib import Path
from typing import Any

from harbor.environments.base import BaseEnvironment

DEFAULT_CACHE_DIR = Path(__file__).resolve().parent.parent / "runs" / "runtime-cache"


def resolve_cached_tarball(
    filename: str,
    *,
    cache_dir_env: str | None = None,
    disable_env: str | None = None,
) -> Path | None:
    if os.environ.get("EVAL_DISABLE_OFFLINE_CACHE") == "1":
        return None
    if disable_env and os.environ.get(disable_env) == "1":
        return None
    raw_dir = (
        (os.environ.get(cache_dir_env) if cache_dir_env else None)
        or os.environ.get("EVAL_RUNTIME_CACHE_DIR")
        or str(DEFAULT_CACHE_DIR)
    )
    tarball = Path(raw_dir) / filename
    sha_file = tarball.with_suffix(tarball.suffix + ".sha256")
    if not (tarball.is_file() and sha_file.is_file()):
        return None
    expected = sha_file.read_text(encoding="utf-8").strip().split()[0].lower()
    with tarball.open("rb") as stream:
        actual = hashlib.file_digest(stream, "sha256").hexdigest().lower()
    if actual != expected:
        raise ValueError(f"Offline cache SHA256 mismatch for {tarball}: {actual} != {expected}")
    return tarball


def _parse_kv_output(stdout: str | None) -> dict[str, str]:
    kv: dict[str, str] = {}
    for ln in (stdout or "").splitlines():
        ln = ln.strip()
        if "=" in ln:
            k, v = ln.split("=", 1)
            kv[k] = v.strip()
    return kv


async def install_cached_nvm(
    agent: Any,
    environment: BaseEnvironment,
    tarball: Path,
    *,
    remote_tmp_name: str,
    verify_cmd: str | None = None,
    expected_version: str | None = None,
    as_root: bool = False,
    world_readable: bool = False,
) -> bool:
    """Install a cached ``.nvm`` archive into the target container user's HOME.

    Returns ``True`` when unpacked and verified, or ``False`` when the container
    is incompatible (non-x86_64, musl, or missing ``tar``/``gzip``) so the caller
    can fall back to online installation.
    """
    probe_cmd = (
        'echo "ARCH=$(uname -m)"; '
        'if [ -f /etc/alpine-release ] || { command -v ldd >/dev/null 2>&1 && '
        '{ ldd --version 2>&1 || true; } | grep -qi musl; }; then echo "LIBC=MUSL"; else echo "LIBC=GLIBC"; fi; '
        'command -v tar >/dev/null 2>&1 && command -v gzip >/dev/null 2>&1 && echo "TAR=OK" || echo "TAR=MISS"; '
        'echo "HOME=$HOME"; echo "UID=$(id -u)"; echo "GID=$(id -g)"'
    )
    probe = (
        await environment.exec(command=probe_cmd, user="root")
        if as_root
        else await agent.exec_as_agent(environment, command=probe_cmd)
    )
    kv = _parse_kv_output(probe.stdout)
    target_home = kv.get("HOME", "")
    if (
        kv.get("ARCH") != "x86_64"
        or kv.get("LIBC") != "GLIBC"
        or kv.get("TAR") != "OK"
        or not target_home
    ):
        return False

    uid = kv.get("UID", "0")
    gid = kv.get("GID", uid)
    remote_tar = f"/tmp/{remote_tmp_name}"
    await environment.upload_file(tarball, remote_tar)

    home_q = shlex.quote(target_home)
    tar_q = shlex.quote(remote_tar)
    perm_tail = ""
    if world_readable:
        perm_tail += f" && chmod -R a+rX {home_q}/.nvm"
    elif uid != "0":
        perm_tail += f" && chown -R {shlex.quote(uid)}:{shlex.quote(gid)} {home_q}/.nvm"

    unpack = await environment.exec(
        command=(
            f"set -euo pipefail; rm -rf {home_q}/.nvm && mkdir -p {home_q} && "
            f"tar -C {home_q} -xzf {tar_q} && rm -f {tar_q}{perm_tail}"
        ),
        user="root",
    )
    if unpack.return_code != 0:
        raise RuntimeError(
            f"Failed to unpack cached nvm bundle {tarball.name} "
            f"(rc={unpack.return_code}): {unpack.stderr or unpack.stdout}"
        )

    if verify_cmd:
        ver_res = (
            await environment.exec(command=verify_cmd, user="root")
            if as_root
            else await agent.exec_as_agent(environment, command=verify_cmd)
        )
        installed = (
            ver_res.stdout.strip().splitlines()[-1].strip()
            if (ver_res.stdout or "").strip()
            else ""
        )
        if ver_res.return_code != 0:
            raise RuntimeError(
                f"Cached bundle verification failed for {tarball.name} "
                f"(rc={ver_res.return_code}): {ver_res.stderr or ver_res.stdout}"
            )
        if expected_version is not None:
            parsed = agent.parse_version(installed) if hasattr(agent, "parse_version") else installed
            if parsed != expected_version:
                raise RuntimeError(
                    f"Cached bundle version mismatch for {tarball.name}: "
                    f"expected {expected_version!r}, got {installed!r}"
                )
    return True
