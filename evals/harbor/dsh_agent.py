"""Eval wrapper around Harbor's built-in DeepSeek Harness adapter.

Uses a verified local ``.nvm`` cache tarball (``evals/runs/runtime-cache/dsh-<ver>-nvm-linux-x64.tar.gz``
+ ``.sha256`` sidecar) on glibc ``x86_64`` containers so every fresh trial container gets
clean Node 24 + ``@deepseek-ai/dsh@<ver>`` in seconds without repeated public downloads.
Falls back to Harbor's upstream ``install()`` when the cache is absent or disabled.
"""

from __future__ import annotations

from typing import override

from evals.harbor.offline_nvm_cache import install_cached_nvm, resolve_cached_tarball
from harbor.agents.installed.deepseek_harness import DeepSeekHarness
from harbor.environments.base import BaseEnvironment


class DeepSeekHarnessEvalAgent(DeepSeekHarness):
    """Harbor DeepSeek Harness adapter with verified offline .nvm cache support."""

    @staticmethod
    @override
    def name() -> str:
        return "deepseek-harness"

    @override
    async def install(self, environment: BaseEnvironment) -> None:
        if await self.is_requested_version_installed(environment):
            return
        ver = self._version
        if ver and ver != "latest":
            tarball = resolve_cached_tarball(
                f"dsh-{ver}-nvm-linux-x64.tar.gz",
                cache_dir_env="DSH_EVAL_CACHE_DIR",
                disable_env="DSH_EVAL_DISABLE_CACHE",
            )
            if tarball is not None:
                ok = await install_cached_nvm(
                    self,
                    environment,
                    tarball,
                    remote_tmp_name="dsh-nvm-cache.tar.gz",
                    verify_cmd='set -euo pipefail; . "$HOME/.nvm/nvm.sh" && dsh --version',
                    expected_version=ver,
                )
                if ok:
                    return
        await super().install(environment)
