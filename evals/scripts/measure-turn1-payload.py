"""Exact Turn-1 wire-payload capture & structural breakdown (zero paid tokens by default).

Captures the exact raw JSON body sent to ``POST /v1/chat/completions`` by each real
Harbor agent adapter inside a container using the exact task image and instruction text
(strips API keys from headers; never writes credentials to disk).

Measures exact UTF-8 bytes, character counts, message-role breakdown, separated
``<system-reminder>`` blocks, per-tool JSON schema sizes, and (optionally, with
``--provider-ablate``) exact provider ``prompt_tokens`` deltas using ``max_tokens=1``
ablations against the locked Magpie model endpoint.
"""

from __future__ import annotations

import argparse
import asyncio
import hashlib
import json
import re
import sys
import tempfile
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any
from urllib.parse import urlsplit
from urllib.request import HTTPRedirectHandler, ProxyHandler, Request, build_opener
from uuid import uuid4

REPO_ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(REPO_ROOT))

from harbor.agents.factory import AgentFactory
from harbor.environments.docker.docker import DockerEnvironment
from harbor.models.agent.context import AgentContext
from harbor.models.task.config import EnvironmentConfig
from harbor.models.task.task import Task
from harbor.models.trial.paths import TrialPaths

_REMINDER_RE = re.compile(r"<system-reminder>[\s\S]*?</system-reminder>", re.IGNORECASE)
TARGET_MODEL = "workbuddy/deepseek-v4.1-flash"


def _start_body_capture_server(captured: dict[str, dict[str, Any]], label_ref: dict[str, str]):
    capture_path = f"/{uuid4().hex}/v1"

    class Handler(BaseHTTPRequestHandler):
        def log_message(self, format: str, *args: Any) -> None:  # noqa: A002
            return

        def do_POST(self) -> None:  # noqa: N802
            if self.path != f"{capture_path}/chat/completions":
                self.send_error(404)
                return
            length = int(self.headers.get("Content-Length", "0"))
            if not 0 < length <= 4 * 1024**2:
                self.send_error(413)
                return
            raw = self.rfile.read(length)
            try:
                body = json.loads(raw.decode("utf-8"))
            except ValueError:
                self.send_error(400)
                return
            if not isinstance(body, dict) or body.get("model") != TARGET_MODEL:
                self.send_error(400, "Unexpected model")
                return
            label = label_ref["label"]
            captured.setdefault(label, {
                "raw_bytes": len(raw),
                "raw_chars": len(raw.decode("utf-8")),
                "body": body,
            })
            # Immediately end with a minimal stop completion so agent executes 1 request only.
            model = body.get("model") if isinstance(body, dict) else "probe"
            is_stream = isinstance(body, dict) and body.get("stream") is not False
            if is_stream:
                self.send_response(200)
                self.send_header("Content-Type", "text/event-stream; charset=utf-8")
                self.send_header("Cache-Control", "no-cache")
                self.end_headers()
                chunks = [
                    {
                        "id": "cap-1",
                        "object": "chat.completion.chunk",
                        "created": int(time.time()),
                        "model": model,
                        "choices": [{"index": 0, "delta": {"role": "assistant", "content": "CAPTURE_DONE"}, "finish_reason": None}],
                    },
                    {
                        "id": "cap-1",
                        "object": "chat.completion.chunk",
                        "created": int(time.time()),
                        "model": model,
                        "choices": [{"index": 0, "delta": {}, "finish_reason": "stop"}],
                        "usage": {"prompt_tokens": 10, "completion_tokens": 2, "total_tokens": 12},
                    },
                ]
                for c in chunks:
                    self.wfile.write(f"data: {json.dumps(c)}\n\n".encode("utf-8"))
                self.wfile.write(b"data: [DONE]\n\n")
                self.wfile.flush()
            else:
                data = json.dumps({
                    "id": "cap-1",
                    "object": "chat.completion",
                    "created": int(time.time()),
                    "model": model,
                    "choices": [{"index": 0, "message": {"role": "assistant", "content": "CAPTURE_DONE"}, "finish_reason": "stop"}],
                    "usage": {"prompt_tokens": 10, "completion_tokens": 2, "total_tokens": 12},
                }).encode("utf-8")
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(data)))
                self.end_headers()
                self.wfile.write(data)

    server = ThreadingHTTPServer(("0.0.0.0", 0), Handler)
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    return server, capture_path


def _msg_text(msg: dict[str, Any]) -> str:
    content = msg.get("content")
    if isinstance(content, str):
        return content
    if isinstance(content, list):
        parts = []
        for blk in content:
            if isinstance(blk, dict) and blk.get("type") == "text":
                parts.append(str(blk.get("text") or ""))
            else:
                parts.append(json.dumps(blk, ensure_ascii=False))
        return "\n".join(parts)
    return "" if content is None else json.dumps(content, ensure_ascii=False)


def analyze_body(entry: dict[str, Any]) -> dict[str, Any]:
    body = entry["body"]
    messages = body.get("messages") or []
    tools = body.get("tools") or []

    msg_breakdown = []
    system_total_chars = system_total_bytes = 0
    reminder_total_chars = reminder_total_bytes = 0
    reminder_blocks: list[dict[str, Any]] = []
    user_clean_chars = user_clean_bytes = 0

    for idx, m in enumerate(messages):
        role = str(m.get("role") or "?")
        txt = _msg_text(m)
        chars = len(txt)
        nbytes = len(txt.encode("utf-8"))
        item: dict[str, Any] = {"index": idx, "role": role, "chars": chars, "bytes": nbytes}
        if role in ("system", "developer"):
            system_total_chars += chars
            system_total_bytes += nbytes
        elif role == "user":
            rems = _REMINDER_RE.findall(txt)
            if rems:
                r_chars = sum(len(r) for r in rems)
                r_bytes = sum(len(r.encode("utf-8")) for r in rems)
                reminder_total_chars += r_chars
                reminder_total_bytes += r_bytes
                for r in rems:
                    reminder_blocks.append({"chars": len(r), "bytes": len(r.encode("utf-8"))})
                clean = _REMINDER_RE.sub("", txt).strip()
                user_clean_chars += len(clean)
                user_clean_bytes += len(clean.encode("utf-8"))
                item["reminder_chars"] = r_chars
                item["clean_chars"] = len(clean)
            else:
                user_clean_chars += chars
                user_clean_bytes += nbytes
        msg_breakdown.append(item)

    tool_items = []
    tools_json_str = json.dumps(tools, ensure_ascii=False)
    for t in tools:
        fn = t.get("function") or {}
        name = str(fn.get("name") or t.get("name") or "?")
        desc = str(fn.get("description") or t.get("description") or "")
        params = fn.get("parameters") or t.get("parameters") or {}
        full_s = json.dumps(t, ensure_ascii=False)
        params_s = json.dumps(params, ensure_ascii=False)
        tool_items.append({
            "name": name,
            "canonical_sha256": hashlib.sha256(
                json.dumps(t, sort_keys=True, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
            ).hexdigest(),
            "total_chars": len(full_s),
            "total_bytes": len(full_s.encode("utf-8")),
            "desc_chars": len(desc),
            "params_chars": len(params_s),
        })
    tool_items.sort(key=lambda x: -x["total_chars"])

    return {
        "raw_bytes": entry["raw_bytes"],
        "raw_chars": entry["raw_chars"],
        "model": body.get("model"),
        "request_fields": sorted(body.keys()),
        "reasoning_effort": body.get("reasoning_effort"),
        "message_count": len(messages),
        "messages": msg_breakdown,
        "system_chars": system_total_chars,
        "system_bytes": system_total_bytes,
        "reminder_count": len(reminder_blocks),
        "reminder_chars": reminder_total_chars,
        "reminder_bytes": reminder_total_bytes,
        "reminder_blocks": reminder_blocks,
        "user_clean_chars": user_clean_chars,
        "user_clean_bytes": user_clean_bytes,
        "tool_count": len(tools),
        "tools_json_chars": len(tools_json_str),
        "tools_json_bytes": len(tools_json_str.encode("utf-8")),
        "tools": tool_items,
    }


def _extract_task_image(task_dir: Path) -> str:
    toml = (task_dir / "task.toml").read_text(encoding="utf-8")
    m = re.search(r'\[environment\][\s\S]*?docker_image\s*=\s*"([^"]+)"', toml)
    if not m:
        raise ValueError(f"Cannot find environment docker_image in {task_dir / 'task.toml'}")
    return m.group(1)


async def capture_agent(agent_key: str, task_dir: Path, image: str, base_url: str, label_ref: dict[str, str]) -> str | None:
    label_ref["label"] = agent_key
    # 使用 Harbor 单步试验实际读取的题面，包括 canary 处理和原有空白。
    task = Task(task_dir)
    if task.has_steps:
        raise ValueError("expected a single-step Harbor task")
    instruction = task.instruction
    env_dir = task_dir / "environment"
    with tempfile.TemporaryDirectory() as td:
        trial_paths = TrialPaths(trial_dir=Path(td) / "trial")
        trial_paths.mkdir()
        logs_dir = trial_paths.agent_dir

        if agent_key == "cogent":
            agent = AgentFactory.create_agent_from_import_path(
                "evals.harbor.cogent_agent:CogentAgent",
                logs_dir=logs_dir,
                model_name="openai/workbuddy/deepseek-v4.1-flash",
                base_url=base_url,
                extra_env={"COGENT_EVAL_API_KEY": "probe-dummy-key"},
                reasoning_effort="low",
                max_wall_sec=60,
                cleanup_sec=5,
                auto_title=False,
            )
        elif agent_key == "pi":
            agent = AgentFactory.create_agent_from_import_path(
                "evals.harbor.pi_agent:PiEvalAgent",
                logs_dir=logs_dir,
                model_name="openai/workbuddy/deepseek-v4.1-flash",
                base_url=base_url,
                extra_env={"OPENAI_API_KEY": "probe-dummy-key"},
                version="1.5.2",
                model_api="openai-completions",
                context_window=1000000,
                max_output_tokens=128000,
                reasoning_effort="low",
            )
        elif agent_key == "dsh":
            agent = AgentFactory.create_agent_from_name(
                "deepseek-harness",
                logs_dir=logs_dir,
                model_name="openai/workbuddy/deepseek-v4.1-flash",
                base_url=base_url,
                extra_env={"OPENAI_API_KEY": "probe-dummy-key"},
                reasoning_effort="low",
            )
        elif agent_key == "zcode":
            agent = AgentFactory.create_agent_from_import_path(
                "evals.harbor.zcode_agent:ZCodeEvalAgent",
                logs_dir=logs_dir,
                model_name="openai/workbuddy/deepseek-v4.1-flash",
                base_url=base_url,
                extra_env={"ZCODE_API_KEY": "probe-dummy-key"},
                reasoning_effort="low",
            )
        else:
            raise ValueError(agent_key)

        env = DockerEnvironment(
            environment_dir=env_dir,
            environment_name=f"cap-{agent_key}-{uuid4().hex[:6]}",
            session_id=f"cap-{agent_key}",
            trial_paths=trial_paths,
            task_env_config=EnvironmentConfig(cpus=2, memory_mb=4096, docker_image=image),
        )
        err: str | None = None
        await env.start(force_build=False)
        try:
            await agent.setup(env)
            ctx = AgentContext()
            await asyncio.wait_for(agent.run(instruction, env, ctx), timeout=120)
        except Exception as exc:
            err = type(exc).__name__
        finally:
            await env.stop(delete=True)
        return err


class _NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, *args: Any, **kwargs: Any) -> None:
        return None


def _call_provider_prompt_tokens(magpie_url: str, payload: dict[str, Any]) -> dict[str, Any]:
    data = json.dumps(payload).encode("utf-8")
    req = Request(
        f"{magpie_url.rstrip('/')}/chat/completions",
        data=data,
        headers={
            "Content-Type": "application/json",
            "Authorization": "Bearer magpie-local-no-auth",
        },
        method="POST",
    )
    opener = build_opener(ProxyHandler({}), _NoRedirect())
    with opener.open(req, timeout=60) as resp:
        if payload.get("stream"):
            chunks = []
            for line in resp:
                if line.strip() == b"data: [DONE]":
                    break
                if line.startswith(b"data:"):
                    chunks.append(json.loads(line[5:]))
        else:
            chunks = [json.load(resp)]
    model_ids = {response["model"] for response in chunks if response.get("model")}
    if model_ids != {payload["model"]}:
        raise ValueError("response model differs from the captured request")
    usage = next((r["usage"] for r in reversed(chunks) if r.get("usage")), {})
    prompt, completion = usage.get("prompt_tokens"), usage.get("completion_tokens")
    if type(prompt) is not int or prompt < 1 or type(completion) is not int or not 0 <= completion <= 1:
        raise ValueError("missing provider token counts or one-token output cap not honored")
    return {
        "prompt_tokens": prompt,
        "completion_tokens": completion,
        "cached_tokens": (usage.get("prompt_tokens_details") or {}).get("cached_tokens"),
    }


def build_replay_variants(body: dict[str, Any]) -> tuple[dict[str, Any], dict[str, dict[str, Any]]]:
    """以抓到的请求为基准，只调整生成上限及各变体要移除的字段。"""
    if body.get("model") != TARGET_MODEL or body.get("reasoning_effort") != "low":
        raise ValueError("captured request must use the fixed model and low reasoning effort")
    limits = {"max_tokens", "max_completion_tokens"} & body.keys()
    if len(limits) != 1:
        raise ValueError("expected exactly one output limit field in captured request")
    limit_field = next(iter(limits))
    full = {**body, limit_field: 1}
    messages = body.get("messages") or []

    def strip_reminders(msgs: list[dict[str, Any]]) -> list[dict[str, Any]]:
        out = []
        for m in msgs:
            mc = dict(m)
            if mc.get("role") == "user":
                if isinstance(mc.get("content"), str):
                    mc["content"] = _REMINDER_RE.sub("", mc["content"])
                elif isinstance(mc.get("content"), list):
                    mc["content"] = [
                        {**b, "text": _REMINDER_RE.sub("", b.get("text", ""))} if isinstance(b, dict) and b.get("type") == "text" else b
                        for b in mc["content"]
                    ]
            out.append(mc)
        return out

    no_sys_msgs = [m for m in messages if m.get("role") not in ("system", "developer")]
    tool_fields = {"tools", "tool_choice", "parallel_tool_calls"}
    no_tools = {key: value for key, value in full.items() if key not in tool_fields}
    variants = {
        "full": full,
        "no_tools": no_tools,
        "no_system_no_tools": {**no_tools, "messages": no_sys_msgs},
        "bare_user_only": {**no_tools, "messages": strip_reminders(no_sys_msgs)},
        "no_reminder_with_sys_tools": {**full, "messages": strip_reminders(messages)},
    }
    metadata = {"output_limit_field": limit_field, "output_limit": 1, "reasoning_effort": full["reasoning_effort"],
                "stream": full.get("stream", False), "removed_tool_fields": sorted(tool_fields & full.keys())}
    return metadata, variants


def run_provider_ablation(magpie_url: str, body: dict[str, Any]) -> tuple[dict[str, Any], dict[str, Any]]:
    if urlsplit(magpie_url).hostname not in ("127.0.0.1", "localhost", "::1"):
        raise ValueError("provider replay requires a loopback Magpie URL")
    metadata, variants = build_replay_variants(body)
    return metadata, {name: _call_provider_prompt_tokens(magpie_url, payload) for name, payload in variants.items()}


async def main_async(args: argparse.Namespace) -> None:
    task_dir = args.task_dir.resolve()
    image = args.image or _extract_task_image(task_dir)
    captured: dict[str, dict[str, Any]] = {}
    label_ref = {"label": "init"}
    server, capture_path = _start_body_capture_server(captured, label_ref)
    port = server.server_address[1]
    base_url = f"http://host.docker.internal:{port}{capture_path}"
    errors: dict[str, str] = {}
    try:
        for ag in args.agents:
            print(f"--> capturing {ag} on {task_dir.name} ...")
            err = await capture_agent(ag, task_dir, image, base_url, label_ref)
            if err:
                errors[ag] = err
                print(f"    NOTE/ERR: {err}")
            print(f"    captured={ag in captured}")
    finally:
        server.shutdown()
        server.server_close()

    report: dict[str, Any] = {
        "schemaVersion": 2,
        "task": task_dir.name,
        "image": image,
        "errors": errors,
        "agents": {},
    }
    for ag, entry in captured.items():
        anatomy = analyze_body(entry)
        if args.provider_ablate:
            print(f"--> measuring provider prompt_tokens for {ag} with a one-token output cap ...")
            anatomy["provider_replay"], anatomy["provider_ablation"] = run_provider_ablation(args.magpie_url, entry["body"])
        report["agents"][ag] = anatomy

    args.out.parent.mkdir(parents=True, exist_ok=True)
    if errors or set(captured) != set(args.agents):
        raise SystemExit("capture incomplete; no measurement report written")
    with args.out.open("x", encoding="utf-8") as stream:
        json.dump(report, stream, indent=2, ensure_ascii=False)
    print(f"Saved capture metadata to {args.out}")


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--task-dir", type=Path, required=True)
    ap.add_argument("--agents", nargs="+", choices=["cogent", "pi", "dsh", "zcode"], default=["cogent", "pi"])
    ap.add_argument("--image", default=None)
    ap.add_argument("--provider-ablate", action="store_true")
    ap.add_argument("--magpie-url", default="http://127.0.0.1:3425/v1")
    ap.add_argument("--out", type=Path, required=True)
    args = ap.parse_args()
    if args.out.exists():
        ap.error("--out already exists")
    if len(set(args.agents)) != len(args.agents):
        ap.error("--agents must be distinct")
    asyncio.run(main_async(args))


if __name__ == "__main__":
    main()
