"""Harbor 0.31.0 BaseAgent adapter that drives Cogent's single headless runner.

Reuses ``evals/dist/cogent-runner.js`` inside the task container with the
prebuilt ``cogent-linux-bundle.tar.gz`` (no Harbor built-in ``pi`` adapter,
because Harbor pins pi MCP incompatible with Cogent's locked pi 1.5.2).
"""

from __future__ import annotations

import base64
import json
import shlex
from pathlib import Path
from typing import Any, ClassVar, override
from urllib.parse import urlsplit

from pydantic import Field

from evals.harbor.offline_nvm_cache import install_cached_nvm, resolve_cached_tarball
from harbor.agents.agent_auth_resolution import (
    ModelConnectionSpec,
    ProviderAccess,
)
from harbor.agents.base import BaseAgent
from harbor.agents.capabilities import AgentCapabilities
from harbor.agents.installed.node_install import nvm_node_install_snippet
from harbor.agents.options import AgentOptions
from harbor.environments.base import BaseEnvironment
from harbor.models.agent.context import AgentContext
from harbor.models.model_api_format import ModelApiFormat

_DEFAULT_BUNDLE_PATH = (
    Path(__file__).resolve().parent.parent / "runs" / "runtime-cache" / "cogent-linux-bundle.tar.gz"
)
_CONTAINER_COGENT_DIR = "/opt/cogent"
_CONTAINER_NODE_MIN_MAJOR = 24
_CONTAINER_NODE_PREFIX = (
    'export NVM_DIR="$HOME/.nvm"; '
    '[ -s "$NVM_DIR/nvm.sh" ] && . "$NVM_DIR/nvm.sh" >/dev/null 2>&1 || true; '
)
_LOOPBACK_HOSTS = frozenset({"127.0.0.1", "localhost", "::1", "host.docker.internal"})


class CogentAgentOptions(AgentOptions):
    """User-facing kwargs accepted via Harbor ``--ak`` / YAML ``kwargs``."""

    bundle_path: str | None = Field(
        default=None,
        description="Path to cogent-linux-bundle.tar.gz built by build-cogent-linux-bundle.mjs.",
    )
    context_window: int = Field(default=1_000_000)
    max_tokens: int = Field(default=128_000)
    max_wall_sec: float = Field(default=600.0)
    cleanup_sec: float = Field(default=15.0)
    auto_title: bool = Field(default=False)
    offline: bool = Field(default=True)
    permission_mode: str = Field(default="autonomous")
    allow_write: bool = Field(default=True)
    api_format: str = Field(default="openai-completions")
    price_input_per_m: float | None = Field(default=None)
    price_cache_read_per_m: float | None = Field(default=None)
    price_cache_write_per_m: float | None = Field(default=None)
    price_output_per_m: float | None = Field(default=None)
    price_currency: str = Field(default="USD")
    price_version: str = Field(default="unspecified")


def _is_local_base_url(url: str | None) -> bool:
    if not url:
        return False
    host = (urlsplit(url).hostname or "").lower()
    return host in _LOOPBACK_HOSTS


def _read_bundle_manifest_version(bundle_path: Path) -> str:
    import tarfile

    try:
        with tarfile.open(bundle_path, "r:gz") as tf:
            for name in ("./manifest.json", "manifest.json"):
                try:
                    member = tf.getmember(name)
                except KeyError:
                    continue
                f = tf.extractfile(member)
                if f is None:
                    continue
                data = json.loads(f.read().decode("utf-8"))
                git_sha = str(data.get("gitSha", "unknown"))
                pi_ver = str(data.get("piVersion", "unknown"))
                return f"{git_sha}-pi{pi_ver}"
    except Exception:
        pass
    return "dev"


class CogentAgent(BaseAgent):
    """Run real Cogent Host (`out/main/host.js`) inside a Harbor Linux container."""

    capabilities: ClassVar[AgentCapabilities] = AgentCapabilities(
        base_url=True,
        atif=True,
        reasoning_effort=True,
    )
    options_model: ClassVar[type[AgentOptions] | None] = CogentAgentOptions
    MODEL_CONNECTION: ClassVar[ModelConnectionSpec | None] = ModelConnectionSpec(
        default_provider="openai",
        agent_provider_access=ProviderAccess(
            api_key_candidate_names=["COGENT_EVAL_API_KEY", "OPENAI_API_KEY"],
            base_url_candidate_names=["COGENT_EVAL_BASE_URL", "OPENAI_BASE_URL"],
        ),
        supported_api_formats=[
            ModelApiFormat.OPENAI_CHAT_COMPLETIONS,
            ModelApiFormat.OPENAI_RESPONSES,
        ],
        api_key_destination_names={"default": "COGENT_EVAL_API_KEY"},
        base_url_destination_names={"default": None},
        inject_default_base_url=False,
    )

    @staticmethod
    @override
    def name() -> str:
        return "cogent"

    def _bundle_path(self) -> Path:
        opts = self.options
        assert isinstance(opts, CogentAgentOptions)
        return Path(opts.bundle_path) if opts.bundle_path else _DEFAULT_BUNDLE_PATH

    @override
    def version(self) -> str | None:
        bp = self._bundle_path()
        if bp.is_file():
            return _read_bundle_manifest_version(bp)
        return "dev"

    @override
    async def setup(self, environment: BaseEnvironment) -> None:
        bp = self._bundle_path()
        if not bp.is_file():
            raise FileNotFoundError(
                f"Cogent Linux bundle missing: {bp}. "
                "Run `node evals/scripts/build-cogent-linux-bundle.mjs` first."
            )

        # 1. Ensure Node.js >= 24 is available (run as root so non-root task images
        #    can install system curl/node without altering the task's runtime user).
        check_cmd = (
            f"{_CONTAINER_NODE_PREFIX}"
            "if command -v node >/dev/null 2>&1; then "
            f'maj=$(node -p "process.versions.node.split(\'.\')[0]" 2>/dev/null || echo 0); '
            f'if [ "$maj" -ge {_CONTAINER_NODE_MIN_MAJOR} ]; then echo "NODE_OK:$(node -v)"; exit 0; fi; '
            "fi; echo NODE_MISSING"
        )
        res = await environment.exec(command=check_cmd, user="root")
        if "NODE_OK:" not in (res.stdout or ""):
            installed_from_cache = False
            node_tarball = resolve_cached_tarball(
                f"node-{_CONTAINER_NODE_MIN_MAJOR}-nvm-linux-x64.tar.gz",
                disable_env="COGENT_EVAL_DISABLE_NODE_CACHE",
            )
            if node_tarball is not None:
                installed_from_cache = await install_cached_nvm(
                    self,
                    environment,
                    node_tarball,
                    remote_tmp_name=f"node-{_CONTAINER_NODE_MIN_MAJOR}-nvm-cache.tar.gz",
                    verify_cmd=(
                        'set -euo pipefail; . "$HOME/.nvm/nvm.sh" >/dev/null 2>&1; '
                        f'maj=$(node -p "process.versions.node.split(\'.\')[0]"); '
                        f'test "$maj" -ge {_CONTAINER_NODE_MIN_MAJOR} && node -v'
                    ),
                    as_root=True,
                    world_readable=True,
                )
            if not installed_from_cache:
                install_node_cmd = (
                    "set -e; "
                    "if ! command -v curl >/dev/null 2>&1; then "
                    "  if command -v apt-get >/dev/null 2>&1; then "
                    "    apt-get update -qq && apt-get install -y -qq --no-install-recommends curl ca-certificates >/dev/null; "
                    "  elif command -v apk >/dev/null 2>&1; then "
                    "    apk add --no-cache curl ca-certificates nodejs npm; "
                    "  fi; "
                    "fi; "
                    "if command -v node >/dev/null 2>&1; then "
                    f'  maj=$(node -p "process.versions.node.split(\'.\')[0]" 2>/dev/null || echo 0); '
                    f'  [ "$maj" -ge {_CONTAINER_NODE_MIN_MAJOR} ] && exit 0; '
                    "fi; "
                    f"{nvm_node_install_snippet(_CONTAINER_NODE_MIN_MAJOR)}"
                )
                install_res = await environment.exec(command=install_node_cmd, user="root")
                if install_res.return_code != 0:
                    raise RuntimeError(
                        f"Failed to install Node {_CONTAINER_NODE_MIN_MAJOR} in container "
                        f"(rc={install_res.return_code}): {install_res.stderr or install_res.stdout}"
                    )
            # Make nvm-installed node executable by non-root task users regardless of HOME (/root or /tmp).
            await environment.exec(
                command=(
                    'for d in /root/.nvm /tmp/.nvm "$HOME/.nvm"; do '
                    '  if [ -d "$d" ]; then '
                    '    chmod -R a+rX "$d" 2>/dev/null || true; '
                    '    node_bin=$(bash -lc "NVM_DIR=$d; . $d/nvm.sh >/dev/null 2>&1 && command -v node" 2>/dev/null || true); '
                    '    if [ -n "$node_bin" ] && [ -x "$node_bin" ]; then '
                    '      ln -sf "$node_bin" /usr/local/bin/node; '
                    '      chmod a+rx "$(dirname "$node_bin")/.." 2>/dev/null || true; '
                    '      break; '
                    '    fi; '
                    '  fi; '
                    'done'
                ),
                user="root",
            )

        # 2. Upload and unpack Cogent Linux runtime bundle into /opt/cogent (world-readable
        #    so non-root task users run cogent-runner without changing container user).
        remote_tar = "/tmp/cogent-linux-bundle.tar.gz"
        await environment.upload_file(bp, remote_tar)
        unpack_cmd = (
            f"set -e; rm -rf {shlex.quote(_CONTAINER_COGENT_DIR)} && "
            f"mkdir -p {shlex.quote(_CONTAINER_COGENT_DIR)} && "
            f"tar -xzf {shlex.quote(remote_tar)} -C {shlex.quote(_CONTAINER_COGENT_DIR)} && "
            f"rm -f {shlex.quote(remote_tar)} && "
            f"chmod -R a+rX {shlex.quote(_CONTAINER_COGENT_DIR)} && "
            f"test -f {shlex.quote(_CONTAINER_COGENT_DIR + '/out/main/host.js')} && "
            f"test -f {shlex.quote(_CONTAINER_COGENT_DIR + '/evals/dist/cogent-runner.js')}"
        )
        unpack_res = await environment.exec(command=unpack_cmd, user="root")
        if unpack_res.return_code != 0:
            raise RuntimeError(
                f"Failed to unpack Cogent runtime bundle "
                f"(rc={unpack_res.return_code}): {unpack_res.stderr or unpack_res.stdout}"
            )

    @override
    async def run(
        self,
        instruction: str,
        environment: BaseEnvironment,
        context: AgentContext,
    ) -> None:
        opts = self.options
        assert isinstance(opts, CogentAgentOptions)

        connection = self.model_connection
        base_url = (
            connection.execution_base_url
            or connection.inference_base_url
            or opts.base_url
        )
        if not base_url:
            raise ValueError("CogentAgent requires base_url (e.g. --ak base_url=http://host.docker.internal:3425/v1)")

        api_key = connection.api_key
        if not api_key:
            if _is_local_base_url(base_url):
                api_key = "magpie-local-no-auth"
            else:
                raise ValueError(
                    "CogentAgent requires COGENT_EVAL_API_KEY or OPENAI_API_KEY for non-local base_url"
                )

        model_id = self._parsed_model_name or self.model_name
        if not model_id:
            raise ValueError("CogentAgent requires a model name (e.g. openai/workbuddy/deepseek-v4.1-flash)")

        pwd_res = await environment.exec(command="pwd")
        workspace_dir = (pwd_res.stdout or "/app").strip().splitlines()[-1] if pwd_res.stdout else "/app"

        price_table: dict[str, Any] | None = None
        if opts.price_input_per_m is not None and opts.price_output_per_m is not None:
            price_table = {
                "version": opts.price_version,
                "currency": opts.price_currency,
                "inputPerMillion": opts.price_input_per_m,
                "cacheReadPerMillion": (
                    opts.price_cache_read_per_m
                    if opts.price_cache_read_per_m is not None
                    else opts.price_input_per_m
                ),
                "cacheWritePerMillion": (
                    opts.price_cache_write_per_m
                    if opts.price_cache_write_per_m is not None
                    else opts.price_input_per_m
                ),
                "outputPerMillion": opts.price_output_per_m,
            }

        thinking = opts.reasoning_effort or "off"
        if thinking == "none":
            thinking = "off"

        evidence_dir = str(self.environment_logs_dir / "cogent-evidence")
        trial_id = self.session_id or "harbor-trial"
        model_spec: dict[str, Any] = {
            "providerId": "custom/cogent-eval",
            "modelId": model_id,
            "baseUrl": base_url,
            "api": opts.api_format,
            "thinkingLevel": thinking,
            "contextWindow": opts.context_window,
            "maxTokens": opts.max_tokens,
        }
        if price_table is not None:
            model_spec["priceTable"] = price_table

        trial_spec: dict[str, Any] = {
            "schemaVersion": 1,
            "batchId": str(self.context_id or "harbor"),
            "trialId": trial_id,
            "taskId": trial_id,
            "familyId": trial_id,
            "source": "public",
            "purpose": "capability",
            "visibility": "dev",
            "attemptIndex": 0,
            "workspaceDir": workspace_dir,
            "prompt": instruction,
            "model": model_spec,
            "policy": {
                "permissionMode": opts.permission_mode,
                "allowWrite": opts.allow_write,
                "askSkipLimit": 3,
                "autoTitle": opts.auto_title,
                "maxWallMs": int(opts.max_wall_sec * 1000),
                "cleanupMs": int(opts.cleanup_sec * 1000),
                "offline": opts.offline,
            },
            "hostEntryPath": f"{_CONTAINER_COGENT_DIR}/out/main/host.js",
            "artifactDir": evidence_dir,
        }

        spec_b64 = base64.b64encode(json.dumps(trial_spec).encode("utf-8")).decode("ascii")
        runner_js = f"{_CONTAINER_COGENT_DIR}/evals/dist/cogent-runner.js"
        evidence_dir_q = shlex.quote(evidence_dir)

        # Feed TrialSpec + in-memory apiKey via stdin only; never write apiKey to disk or argv.
        bootstrap_js = (
            "const { spawn } = require('node:child_process');"
            "const spec = JSON.parse(Buffer.from(process.env.COGENT_EVAL_SPEC_B64, 'base64').toString('utf8'));"
            "spec.model.apiKey = process.env.COGENT_EVAL_API_KEY;"
            "const cleanEnv = {};"
            "for (const k of ['PATH','HOME','LANG','LC_ALL','TERM','SHELL','TMPDIR']) {"
            "  if (process.env[k]) cleanEnv[k] = process.env[k];"
            "}"
            f"const p = spawn(process.execPath, [{json.dumps(runner_js)}], {{ env: cleanEnv, stdio: ['pipe','inherit','inherit'] }});"
            "p.stdin.end(JSON.stringify(spec));"
            "p.on('exit', (code, sig) => process.exit(code ?? (sig ? 1 : 0)));"
        )
        cmd = (
            f"{_CONTAINER_NODE_PREFIX}"
            f"mkdir -p {evidence_dir_q} && "
            f"NODE_BIN=$(command -v node) && "
            f"\"$NODE_BIN\" -e {shlex.quote(bootstrap_js)} "
            f"> {evidence_dir_q}/runner-summary.json "
            f"2> {evidence_dir_q}/runner-stderr.log; "
            "rc=$?; "
            f"if [ -f {evidence_dir_q}/runner-summary.json ]; then cat {evidence_dir_q}/runner-summary.json; fi; "
            "exit $rc"
        )
        res = await environment.exec(
            command=cmd,
            env={
                "COGENT_EVAL_API_KEY": api_key,
                "COGENT_EVAL_SPEC_B64": spec_b64,
            },
            timeout_sec=int(opts.max_wall_sec + opts.cleanup_sec + 60),
        )
        if res.return_code != 0:
            self.logger.warning(
                "cogent-runner exited non-zero (rc=%s): %s",
                res.return_code,
                (res.stderr or res.stdout or "")[-500:],
            )

        # Download evidence immediately so AgentContext is populated even if caller skips post-run hook.
        local_ev_dir = self.logs_dir / "cogent-evidence"
        local_ev_dir.mkdir(parents=True, exist_ok=True)
        try:
            await environment.download_dir(evidence_dir, local_ev_dir)
        except Exception as exc:
            self.logger.warning("Failed to download cogent-evidence: %s", exc)
        self._apply_evidence_to_context(context, local_ev_dir / "evidence.json")
        self._write_atif_trajectory()

    @override
    def populate_context_post_run(self, context: AgentContext) -> None:
        self._apply_evidence_to_context(
            context, self.logs_dir / "cogent-evidence" / "evidence.json"
        )
        self._write_atif_trajectory()

    def _write_atif_trajectory(self) -> None:
        try:
            from evals.harbor.cogent_atif import write_cogent_trajectory

            write_cogent_trajectory(
                self.logs_dir,
                agent_version=self.version() or "dev",
                model_name=self._parsed_model_name or self.model_name,
            )
        except Exception as exc:
            self.logger.warning("Failed to convert Cogent transcripts to ATIF: %s", exc)

    def _apply_evidence_to_context(self, context: AgentContext, ev_path: Path) -> None:
        if not ev_path.is_file():
            return
        try:
            ev = json.loads(ev_path.read_text(encoding="utf-8"))
        except Exception as exc:
            self.logger.warning("Failed to parse %s: %s", ev_path, exc)
            return

        events = ev.get("billingEvents") or []
        raw_input = sum(int(e.get("inputTokens", 0)) for e in events)
        cache_read = sum(int(e.get("cacheReadTokens", 0)) for e in events)
        cache_write = sum(int(e.get("cacheWriteTokens", 0)) for e in events)
        output_tokens = sum(int(e.get("outputTokens", 0)) for e in events)
        reasoning_vals = [int(e["reasoningTokens"]) for e in events if e.get("reasoningTokens") is not None]
        reasoning_tokens = sum(reasoning_vals) if (events and len(reasoning_vals) == len(events)) else None

        # Harbor AgentContext.n_input_tokens INCLUDES cache tokens; keep None when zero metered events ran.
        if events:
            context.n_input_tokens = raw_input + cache_read + cache_write
            context.n_cache_tokens = cache_read + cache_write
            context.n_output_tokens = output_tokens
        else:
            context.n_input_tokens = None
            context.n_cache_tokens = None
            context.n_output_tokens = None

        has_unknown = any(e.get("pricingStatus") == "unknown" for e in events)
        known_cost = 0.0
        for e in events:
            if e.get("pricingStatus") == "reported" and e.get("providerReportedCost") is not None:
                known_cost += float(e["providerReportedCost"])
            elif e.get("pricingStatus") == "estimated" and e.get("estimatedCost") is not None:
                known_cost += float(e["estimatedCost"])

        # Never treat unpriced placeholder 0 as free total cost.
        if not events or has_unknown:
            context.cost_usd = None
        else:
            context.cost_usd = known_cost

        context.metadata = {
            **(context.metadata or {}),
            "cogentRunStatus": ev.get("runStatus"),
            "cogentStopReason": ev.get("stopReason"),
            "cogentElapsedMs": ev.get("elapsedMs"),
            "cogentElapsedIsLowerBound": ev.get("elapsedIsLowerBound"),
            "cogentPrepareMs": ev.get("prepareMs"),
            "cogentCleanupMs": ev.get("cleanupMs"),
            "cogentAutoContinueCount": ev.get("autoContinueCount"),
            "cogentMissingReasons": ev.get("missingReasons", []),
            "cogentLeakedMarkers": ev.get("leakedMarkers", []),
            "cogentBillingEventCount": len(events),
            "cogentReasoningTokens": reasoning_tokens,
            "cogentHasUnknownCost": has_unknown,
            "cogentKnownPartialCostUsd": known_cost if events else None,
        }
