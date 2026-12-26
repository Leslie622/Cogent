"""Eval wrapper around Harbor's built-in ZCode adapter.

Fixes two M1 reliability issues without mutating Harbor's installed package:
1. Adds optional ``reasoning_effort`` support via ZCode's native
   ``providerModelRules`` (``optionSpecs.reasoningLevel``) and
   ``defaultModelSelection.options.reasoningLevel`` (``off -> none``, ``low -> low``,
   ``high -> high``, ``max -> max``). Must still pass Gate A wire verification against
   the installed ZCode commit before claiming parity.
2. Fixes non-root container uploads (e.g. ``risk-scorer-replay``): chowns only the
   uploaded temp ``provider_config.json`` to the runtime task user before ``chmod 600``.
"""

from __future__ import annotations

import json
import shlex
from contextlib import suppress
from pathlib import Path
from textwrap import dedent
from typing import ClassVar, override
from uuid import uuid4

from pydantic import Field

from harbor.agents.agent_auth_resolution import ResolvedModelConnection
from harbor.agents.capabilities import AgentCapabilities
from harbor.agents.installed.base import with_prompt_template
from harbor.agents.installed.zcode import ZCode, ZCodeOptions
from harbor.agents.options import AgentOptions
from harbor.environments.base import BaseEnvironment
from harbor.models.agent.context import AgentContext

_EFFORT_WIRE_MAP = {
    "off": "none",
    "none": "none",
    "low": "low",
    "high": "high",
    "max": "max",
}


class ZCodeEvalOptions(ZCodeOptions):
    reasoning_effort: str | None = Field(
        default=None,
        description="Explicit reasoning effort forwarded via ZCode providerModelRules.",
    )


class ZCodeEvalAgent(ZCode):
    """Harbor ZCode adapter with explicit reasoning_effort config & non-root upload fix."""

    capabilities: ClassVar[AgentCapabilities] = AgentCapabilities(
        base_url=True,
        atif=True,
        native_web_tools=True,
        reasoning_effort=True,
    )
    options_model: ClassVar[type[AgentOptions] | None] = ZCodeEvalOptions

    @staticmethod
    @override
    def name() -> str:
        return "zcode"

    @classmethod
    def _provider_config_with_effort(
        cls,
        connection: ResolvedModelConnection,
        reasoning_effort: str | None,
    ) -> str:
        raw = json.loads(super()._provider_config(connection))
        if reasoning_effort is not None:
            mapped = _EFFORT_WIRE_MAP.get(reasoning_effort.strip().lower())
            if mapped is None:
                raise ValueError(f"Unsupported ZCode reasoning_effort: {reasoning_effort}")
            model_id = connection.model_id
            provider_id = "harbor-zcode"
            raw["config"]["modelConfigRules"]["providerModelRules"] = [
                {
                    "providerId": provider_id,
                    "modelId": model_id,
                    "config": {
                        "enabled": True,
                        "optionSpecs": {
                            "reasoningLevel": {
                                "values": [mapped],
                                "map": "{'reasoning_effort': reasoningLevel}",
                            }
                        },
                    },
                }
            ]
            raw["config"]["defaultModelSelection"]["options"] = {
                "reasoningLevel": mapped,
            }
        return json.dumps(raw)

    @override
    @with_prompt_template
    async def run(
        self, instruction: str, environment: BaseEnvironment, context: AgentContext
    ) -> None:
        effort = getattr(self.options, "reasoning_effort", None)
        config = self._provider_config_with_effort(self.model_connection, effort)
        runtime = f"/tmp/harbor-zcode-{uuid4().hex}"
        config_path = f"{runtime}/provider_config.json"
        output = shlex.quote(str(self.environment_logs_dir / self._EVENT_LOG))
        stderr = shlex.quote(str(self.environment_logs_dir / "zcode.stderr.log"))
        instruction_filter = dedent(f"""\
            {{
                instruction_home=${{HOME:-${{USERPROFILE:-}}}}
                if [ -z "$instruction_home" ]; then instruction_home=~; fi
                if [ -f "$instruction_home/.zcode/AGENTS.md" ]; then
                    instruction_options="--import={self._INSTRUCTION_FILTER_URL}${{NODE_OPTIONS:+ $NODE_OPTIONS}}"
                    if [ "$(HARBOR_ZCODE_CHECK_INSTRUCTION_FILTER=1 NODE_OPTIONS="$instruction_options" zcode --version)" != harbor-zcode-instruction-filter ]; then
                        echo 'zcode: cannot isolate ~/.zcode/AGENTS.md; use the Node.js launcher or a clean image' >&2
                        exit 1
                    fi
                    export NODE_OPTIONS="$instruction_options"
                fi
            }} &&
            """)
        disallowed_tools = "AskUserQuestion EnterPlanMode ExitPlanMode"
        if self.options.disable_web_search:
            disallowed_tools += " WebSearch WebFetch"
        await self.exec_as_agent(environment, f"mkdir -m 700 {runtime}")
        try:
            await self._upload_config_text(
                environment,
                content=config,
                remote_path=config_path,
                filename=Path(config_path).name,
            )
            id_res = await self.exec_as_agent(environment, command="id -u; id -g")
            parts = (id_res.stdout or "").strip().splitlines()
            uid = parts[0].strip() if len(parts) >= 1 else "0"
            gid = parts[1].strip() if len(parts) >= 2 else uid
            if uid != "0":
                p = shlex.quote(config_path)
                await environment.exec(
                    command=f"chown {shlex.quote(uid)}:{shlex.quote(gid)} {p} && chmod 600 {p}",
                    user="root",
                )
            await self.exec_as_agent(
                environment,
                (
                    f"{self._PATH}chmod 600 {config_path} && "
                    "unset ZCODE_API_KEY ZCODE_MODEL ZCODE_BASE_URL && "
                    f"{instruction_filter}"
                    f"ZCODE_DATA_BASE_DIR={runtime} "
                    f"ZCODE_STORAGE_DIR={runtime}/.zcode "
                    f"ZCODE_SESSION_DB_PATH={runtime}/.zcode/cli/db/db.sqlite "
                    f"ZCODE_LOG_DIR={runtime}/.zcode/cli/log "
                    f"ZCODE_PERSONAL_PROVIDER_CONFIG_FILE={config_path} "
                    f'zcode --prompt={shlex.quote(instruction)} --cwd "$PWD" '
                    f"--mode yolo --disallowed-tools {shlex.quote(disallowed_tools)} "
                    f"--output-format stream-json --no-color > {output} 2> {stderr}; "
                    'status=$?; if [ "$status" -ne 0 ]; then '
                    f'tail -c 8192 {stderr} >&2; fi; exit "$status"'
                ),
            )
        finally:
            with suppress(Exception):
                await self.exec_as_agent(environment, f"rm -rf {runtime}")
