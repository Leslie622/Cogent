"""Eval wrapper around Harbor's built-in Pi adapter.

Fixes three M1 reliability issues without mutating Harbor's installed package:
1. Declares ``reasoning: true``, ``thinkingLevelMap`` (``off -> none``, ``low -> low``,
   ``high -> high``, ``max -> max``), and ``compat.supportsReasoningEffort: true`` so
   explicit ``off`` and ``low`` are actually transmitted on the wire.
2. Fixes non-root container uploads (e.g. ``risk-scorer-replay``): ``docker cp`` creates
   files owned by root, causing ``exec_as_agent("chmod 600 ...")`` to fail with EPERM.
   Only the uploaded temp ``models.json`` is chowned to the runtime task user.
3. Uses a verified local ``.nvm`` cache tarball (``evals/runs/runtime-cache/pi-<ver>-nvm-linux-x64.tar.gz``
   + ``.sha256`` sidecar) on glibc ``x86_64`` containers when available, eliminating flaky
   ``raw.githubusercontent.com`` HTTP/2 drops during setup while staying 100% compatible with
   Harbor ``Pi.run()`` (``. ~/.nvm/nvm.sh``). Set ``PI_EVAL_DISABLE_CACHE=1`` to bypass.
"""

from __future__ import annotations

import hashlib
import json
import os
import shlex
from pathlib import Path
from typing import Any, override

from harbor.agents.installed.pi import _CUSTOM_PROVIDER, _MODELS_FILENAME, _REMOTE_PI_CONFIG_DIR, Pi
from harbor.environments.base import BaseEnvironment

_DEFAULT_CACHE_DIR = Path(__file__).resolve().parent.parent / "runs" / "runtime-cache"


class PiEvalAgent(Pi):
    """Harbor Pi 1.5.2 diagnostic agent with verified reasoning_effort, non-root upload, & cache fix."""

    @staticmethod
    @override
    def name() -> str:
        return "pi"

    def _cached_nvm_tarball(self) -> Path | None:
        if os.environ.get("PI_EVAL_DISABLE_CACHE") == "1":
            return None
        ver = self._version
        if not ver or ver == "latest" or self.mcp_servers or self.options.max_turns is not None:
            return None
        cache_dir = Path(os.environ.get("PI_EVAL_CACHE_DIR") or _DEFAULT_CACHE_DIR)
        tarball = cache_dir / f"pi-{ver}-nvm-linux-x64.tar.gz"
        sha_file = tarball.with_suffix(tarball.suffix + ".sha256")
        if not (tarball.is_file() and sha_file.is_file()):
            return None
        expected = sha_file.read_text(encoding="utf-8").strip().split()[0].lower()
        with tarball.open("rb") as stream:
            actual = hashlib.file_digest(stream, "sha256").hexdigest().lower()
        if actual != expected:
            raise ValueError(f"Pi cache tarball SHA256 mismatch for {tarball}: {actual} != {expected}")
        return tarball

    @override
    async def install(self, environment: BaseEnvironment) -> None:
        tarball = self._cached_nvm_tarball()
        if tarball is not None:
            probe = await self.exec_as_agent(
                environment,
                command=(
                    'echo "ARCH=$(uname -m)"; '
                    'if [ -f /etc/alpine-release ] || { command -v ldd >/dev/null 2>&1 && '
                    '{ ldd --version 2>&1 || true; } | grep -qi musl; }; then echo "LIBC=MUSL"; else echo "LIBC=GLIBC"; fi; '
                    'command -v tar >/dev/null 2>&1 && command -v gzip >/dev/null 2>&1 && echo "TAR=OK" || echo "TAR=MISS"; '
                    'echo "HOME=$HOME"; echo "UID=$(id -u)"; echo "GID=$(id -g)"'
                ),
            )
            kv = {}
            for ln in (probe.stdout or "").splitlines():
                ln = ln.strip()
                if "=" in ln:
                    k, v = ln.split("=", 1)
                    kv[k] = v.strip()
            arch = kv.get("ARCH", "")
            libc = kv.get("LIBC", "")
            tar_flag = kv.get("TAR", "")
            target_home = kv.get("HOME", "")
            uid = kv.get("UID", "0")
            gid = kv.get("GID", uid)
            if arch == "x86_64" and libc == "GLIBC" and tar_flag == "OK" and target_home:
                remote_tar = "/tmp/pi-nvm-cache.tar.gz"
                await environment.upload_file(tarball, remote_tar)
                home_q = shlex.quote(target_home)
                tar_q = shlex.quote(remote_tar)
                chown_cmd = (
                    f" && chown -R {shlex.quote(uid)}:{shlex.quote(gid)} {home_q}/.nvm"
                    if uid != "0"
                    else ""
                )
                unpack = await environment.exec(
                    command=(
                        f"set -euo pipefail; rm -rf {home_q}/.nvm && mkdir -p {home_q} && "
                        f"tar -C {home_q} -xzf {tar_q} && rm -f {tar_q}{chown_cmd}"
                    ),
                    user="root",
                )
                if unpack.return_code != 0:
                    raise RuntimeError(
                        f"Failed to unpack cached Pi nvm bundle (rc={unpack.return_code}): "
                        f"{unpack.stderr or unpack.stdout}"
                    )
                ver_res = await self.exec_as_agent(
                    environment,
                    command='set -euo pipefail; . "$HOME/.nvm/nvm.sh" && pi --version',
                )
                installed = (ver_res.stdout or "").strip().splitlines()[-1].strip() if ver_res.stdout else ""
                parsed = self.parse_version(installed) if hasattr(self, "parse_version") else installed
                if ver_res.return_code != 0 or parsed != self._version:
                    raise RuntimeError(
                        f"Cached Pi verification failed (expected {self._version}, got {installed!r}, rc={ver_res.return_code}): "
                        f"{ver_res.stderr or ver_res.stdout}"
                    )
                return
        await super().install(environment)

    @override
    def _build_custom_models_json(
        self,
        access: Any,
        model_id: str,
    ) -> dict[str, Any] | None:
        cfg = super()._build_custom_models_json(access, model_id)
        if not cfg:
            return cfg
        models = (((cfg.get("providers") or {}).get(_CUSTOM_PROVIDER)) or {}).get("models") or []
        if not models:
            return cfg
        model = models[0]
        if self.options.reasoning_effort is not None:
            model["reasoning"] = True
            model["thinkingLevelMap"] = {
                "off": "none",
                "minimal": None,
                "low": "low",
                "medium": None,
                "high": "high",
                "xhigh": None,
                "max": "max",
            }
            model["compat"] = {**(model.get("compat") or {}), "supportsReasoningEffort": True}
        return cfg

    @override
    async def _write_custom_models_json(
        self,
        environment: BaseEnvironment,
        models_json: dict[str, Any],
    ) -> None:
        await self._ensure_config_dir(environment)
        models_path = (_REMOTE_PI_CONFIG_DIR / _MODELS_FILENAME).as_posix()
        await self._upload_config_text(
            environment,
            content=json.dumps(models_json, indent=2) + "\n",
            remote_path=models_path,
            filename=_MODELS_FILENAME,
        )
        # Ensure non-root task user owns the uploaded temp config (covers both default_user
        # and Dockerfile USER like nobody in risk-scorer-replay) without altering task files.
        id_res = await self.exec_as_agent(environment, command="id -u; id -g")
        parts = (id_res.stdout or "").strip().splitlines()
        uid = parts[0].strip() if len(parts) >= 1 else "0"
        gid = parts[1].strip() if len(parts) >= 2 else uid
        p = shlex.quote(models_path)
        if uid != "0":
            await environment.exec(
                command=f"chown {shlex.quote(uid)}:{shlex.quote(gid)} {p} && chmod 600 {p}",
                user="root",
            )
        else:
            await self.exec_as_agent(environment, command=f"chmod 600 {p}")
