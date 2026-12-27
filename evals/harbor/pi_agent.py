"""Eval wrapper around Harbor's built-in Pi adapter.

Fixes four M1 reliability issues without mutating Harbor's installed package:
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
4. Detects silent upstream stream/API failures (``pi --print --mode json`` exiting 0 after
   ``auto_retry_end(success=false)`` / ``stopReason="error"``) and raises Harbor's canonical
   API/network error class so Harbor marks ``reward_valid=False`` instead of counting an
   aborted run as a valid ``reward=0`` failure; also clears placeholder zero tokens when
   zero metered calls completed.
"""

from __future__ import annotations

import json
import shlex
from pathlib import Path
from typing import Any, override

from evals.harbor.offline_nvm_cache import install_cached_nvm, resolve_cached_tarball
from evals.harbor.pi_trace import (
    classify_pi_error_name,
    inspect_pi_output_lines,
    inspect_pi_terminal_error,
    pi_session_has_metered_usage,
)
from harbor.agents.installed.base import (
    AgentAuthenticationError,
    ApiConnectionClosedError,
    ApiInternalServerError,
    ApiOverloadedError,
    ApiRateLimitError,
    ApiUsageLimitError,
    ContextWindowExceededError,
    NetworkConnectionError,
    UnknownApiError,
)
from harbor.agents.installed.pi import _CUSTOM_PROVIDER, _MODELS_FILENAME, _REMOTE_PI_CONFIG_DIR, Pi
from harbor.environments.base import BaseEnvironment
from harbor.models.agent.context import AgentContext

_HARBOR_PI_EXCEPTIONS: dict[str, type[RuntimeError]] = {
    "ApiRateLimitError": ApiRateLimitError,
    "ApiUsageLimitError": ApiUsageLimitError,
    "ContextWindowExceededError": ContextWindowExceededError,
    "AgentAuthenticationError": AgentAuthenticationError,
    "ApiConnectionClosedError": ApiConnectionClosedError,
    "ApiOverloadedError": ApiOverloadedError,
    "ApiInternalServerError": ApiInternalServerError,
    "NetworkConnectionError": NetworkConnectionError,
    "UnknownApiError": UnknownApiError,
}


class PiEvalAgent(Pi):
    """Harbor Pi 1.5.2 diagnostic agent with verified reasoning_effort, non-root upload, & cache fix."""

    @staticmethod
    @override
    def name() -> str:
        return "pi"

    def _cached_nvm_tarball(self) -> Path | None:
        ver = self._version
        if not ver or ver == "latest" or self.mcp_servers or self.options.max_turns is not None:
            return None
        return resolve_cached_tarball(
            f"pi-{ver}-nvm-linux-x64.tar.gz",
            cache_dir_env="PI_EVAL_CACHE_DIR",
            disable_env="PI_EVAL_DISABLE_CACHE",
        )

    @override
    async def install(self, environment: BaseEnvironment) -> None:
        tarball = self._cached_nvm_tarball()
        if tarball is not None:
            ok = await install_cached_nvm(
                self,
                environment,
                tarball,
                remote_tmp_name="pi-nvm-cache.tar.gz",
                verify_cmd='set -euo pipefail; . "$HOME/.nvm/nvm.sh" && pi --version',
                expected_version=self._version,
            )
            if ok:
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

    @override
    async def run(
        self,
        instruction: str,
        environment: BaseEnvironment,
        context: AgentContext,
    ) -> None:
        await super().run(instruction, environment, context)
        terminal_err = inspect_pi_terminal_error(self.logs_dir)
        if terminal_err is None and not (self.logs_dir / self._OUTPUT_FILENAME).is_file():
            # Non-mounted environments only download logs after run(); inspect tail remotely.
            remote_out = shlex.quote(str(self.environment_logs_dir / self._OUTPUT_FILENAME))
            res = await self.exec_as_agent(
                environment,
                command=f"[ -f {remote_out} ] && tail -n 50 {remote_out} || true",
            )
            terminal_err = inspect_pi_output_lines((res.stdout or "").splitlines())
        if terminal_err is not None:
            exc_cls = _HARBOR_PI_EXCEPTIONS.get(classify_pi_error_name(terminal_err), UnknownApiError)
            raise exc_cls(f"Pi terminated with unrecovered upstream error: {terminal_err}")

    @override
    def populate_context_post_run(self, context: AgentContext) -> None:
        super().populate_context_post_run(context)
        if pi_session_has_metered_usage(self.logs_dir) is False:
            context.n_input_tokens = None
            context.n_cache_tokens = None
            context.n_output_tokens = None
            context.cost_usd = None
