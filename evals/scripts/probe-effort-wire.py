"""Gate A zero-token wire-capture probe for all four Harbor agents.

Starts a local OpenAI-compatible SSE mock reachable via ``http://host.docker.internal:<port>/v1``,
runs each real agent adapter inside a container with a multi-turn tool call + one forced HTTP 500
retry on turn 1, and records ONLY sanitized request metadata (no API keys, prompt text, or
reasoning content): turn index, HTTP status, model, reasoning_effort / thinking / reasoning
fields, and whether tool schemas were attached.
"""

from __future__ import annotations

import argparse
import asyncio
import json
import sys
import tempfile
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any
from uuid import uuid4

REPO_ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(REPO_ROOT))

from harbor.agents.factory import AgentFactory
from harbor.environments.docker.docker import DockerEnvironment
from harbor.models.agent.context import AgentContext
from harbor.models.task.config import EnvironmentConfig
from harbor.models.trial.paths import TrialPaths


def _start_capture_server(records: list[dict[str, Any]], label_ref: dict[str, str]):
    state = {"seq": 0, "retried": False}
    lock = threading.Lock()

    class Handler(BaseHTTPRequestHandler):
        def log_message(self, format: str, *args: Any) -> None:  # noqa: A002
            return

        def do_POST(self) -> None:  # noqa: N802
            length = int(self.headers.get("Content-Length", "0"))
            raw = self.rfile.read(length).decode("utf-8", errors="ignore")
            try:
                body = json.loads(raw)
            except Exception:
                body = {}

            with lock:
                state["seq"] += 1
                seq = state["seq"]
                do_retry = not state["retried"]
                if do_retry:
                    state["retried"] = True
                status = 500 if do_retry else 200
                rec = {
                    "label": label_ref["label"],
                    "seq": seq,
                    "path": self.path,
                    "http_status": status,
                    "model": body.get("model"),
                    "stream": body.get("stream"),
                    "reasoning_effort": body.get("reasoning_effort"),
                    "reasoning": body.get("reasoning"),
                    "thinking": body.get("thinking"),
                    "enable_thinking": body.get("enable_thinking"),
                    "has_tools": bool(body.get("tools")),
                    "tool_count": len(body.get("tools") or []),
                }
                records.append(rec)

            if do_retry:
                err = json.dumps({"error": {"message": "probe simulated 500", "type": "server_error"}}).encode("utf-8")
                self.send_response(500)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(err)))
                self.end_headers()
                self.wfile.write(err)
                return

            has_tool_msg = any(
                isinstance(m, dict) and m.get("role") == "tool"
                for m in (body.get("messages") or [])
            )
            tools = body.get("tools") or []
            # Pick a shell/bash tool name that actually exists in the client's tool list.
            tool_names = [
                (t.get("function") or {}).get("name")
                for t in tools
                if isinstance(t, dict)
            ]
            shell_tool = next(
                (n for n in tool_names if n and n.lower() in ("bash", "shell", "exec_command", "run_shell_command", "terminal", "execute")),
                None,
            )
            is_stream = body.get("stream") is not False

            if not has_tool_msg and shell_tool:
                # Emit one tool call with minimal command arg matching schema best-effort.
                tool_schema = next(
                    ((t.get("function") or {}).get("parameters") or {} for t in tools if (t.get("function") or {}).get("name") == shell_tool),
                    {},
                )
                props = tool_schema.get("properties") or {}
                arg_key = "command" if "command" in props else (next(iter(props.keys()), "command"))
                args_json = json.dumps({arg_key: "echo PROBE_OK"})
                if not is_stream:
                    payload = {
                        "id": f"probe-{seq}",
                        "object": "chat.completion",
                        "created": int(time.time()),
                        "model": body.get("model") or "probe",
                        "choices": [{
                            "index": 0,
                            "message": {
                                "role": "assistant",
                                "content": None,
                                "tool_calls": [{
                                    "id": "call_probe_1",
                                    "type": "function",
                                    "function": {"name": shell_tool, "arguments": args_json},
                                }],
                            },
                            "finish_reason": "tool_calls",
                        }],
                        "usage": {"prompt_tokens": 20, "completion_tokens": 8, "total_tokens": 28},
                    }
                    data = json.dumps(payload).encode("utf-8")
                    self.send_response(200)
                    self.send_header("Content-Type", "application/json")
                    self.send_header("Content-Length", str(len(data)))
                    self.end_headers()
                    self.wfile.write(data)
                    return

                self.send_response(200)
                self.send_header("Content-Type", "text/event-stream; charset=utf-8")
                self.send_header("Cache-Control", "no-cache")
                self.end_headers()
                chunks = [
                    {
                        "id": f"probe-{seq}",
                        "object": "chat.completion.chunk",
                        "created": int(time.time()),
                        "model": body.get("model") or "probe",
                        "choices": [{
                            "index": 0,
                            "delta": {
                                "role": "assistant",
                                "tool_calls": [{
                                    "index": 0,
                                    "id": "call_probe_1",
                                    "type": "function",
                                    "function": {"name": shell_tool, "arguments": args_json},
                                }],
                            },
                            "finish_reason": None,
                        }],
                    },
                    {
                        "id": f"probe-{seq}",
                        "object": "chat.completion.chunk",
                        "created": int(time.time()),
                        "model": body.get("model") or "probe",
                        "choices": [{"index": 0, "delta": {}, "finish_reason": "tool_calls"}],
                        "usage": {"prompt_tokens": 20, "completion_tokens": 8, "total_tokens": 28},
                    },
                ]
                for c in chunks:
                    self.wfile.write(f"data: {json.dumps(c)}\n\n".encode("utf-8"))
                self.wfile.write(b"data: [DONE]\n\n")
                self.wfile.flush()
                return

            # Final completion
            if not is_stream:
                payload = {
                    "id": f"probe-{seq}",
                    "object": "chat.completion",
                    "created": int(time.time()),
                    "model": body.get("model") or "probe",
                    "choices": [{
                        "index": 0,
                        "message": {"role": "assistant", "content": "PROBE_DONE"},
                        "finish_reason": "stop",
                    }],
                    "usage": {"prompt_tokens": 30, "completion_tokens": 4, "total_tokens": 34},
                }
                data = json.dumps(payload).encode("utf-8")
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(data)))
                self.end_headers()
                self.wfile.write(data)
                return

            self.send_response(200)
            self.send_header("Content-Type", "text/event-stream; charset=utf-8")
            self.send_header("Cache-Control", "no-cache")
            self.end_headers()
            chunks = [
                {
                    "id": f"probe-{seq}",
                    "object": "chat.completion.chunk",
                    "created": int(time.time()),
                    "model": body.get("model") or "probe",
                    "choices": [{"index": 0, "delta": {"role": "assistant", "content": "PROBE_DONE"}, "finish_reason": None}],
                },
                {
                    "id": f"probe-{seq}",
                    "object": "chat.completion.chunk",
                    "created": int(time.time()),
                    "model": body.get("model") or "probe",
                    "choices": [{"index": 0, "delta": {}, "finish_reason": "stop"}],
                    "usage": {"prompt_tokens": 30, "completion_tokens": 4, "total_tokens": 34},
                },
            ]
            for c in chunks:
                self.wfile.write(f"data: {json.dumps(c)}\n\n".encode("utf-8"))
            self.wfile.write(b"data: [DONE]\n\n")
            self.wfile.flush()

    server = ThreadingHTTPServer(("0.0.0.0", 0), Handler)
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    return server, state


async def probe_one(agent_key: str, effort: str, base_url: str, label_ref: dict[str, str], state: dict[str, Any], image: str) -> str | None:
    label_ref["label"] = f"{agent_key}:{effort}"
    state["seq"] = 0
    state["retried"] = False

    with tempfile.TemporaryDirectory() as td:
        root = Path(td)
        env_dir = root / "env"
        env_dir.mkdir()
        (env_dir / "Dockerfile").write_text(
            f"FROM {image}\n"
            "RUN apt-get update -qq && apt-get install -y -qq --no-install-recommends curl git ca-certificates >/dev/null && rm -rf /var/lib/apt/lists/*\n"
            "WORKDIR /app\n",
            encoding="utf-8",
        )
        trial_dir = root / "trial"
        trial_paths = TrialPaths(trial_dir=trial_dir)
        trial_paths.mkdir()
        logs_dir = trial_paths.agent_dir

        kwargs: dict[str, Any]
        if agent_key == "cogent":
            agent = AgentFactory.create_agent_from_import_path(
                "evals.harbor.cogent_agent:CogentAgent",
                logs_dir=logs_dir,
                model_name="openai/workbuddy/deepseek-v4.1-flash",
                base_url=base_url,
                extra_env={"COGENT_EVAL_API_KEY": "probe-dummy-key"},
                reasoning_effort=effort,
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
                reasoning_effort=effort,
            )
        elif agent_key == "dsh":
            agent = AgentFactory.create_agent_from_name(
                "deepseek-harness",
                logs_dir=logs_dir,
                model_name="openai/workbuddy/deepseek-v4.1-flash",
                base_url=base_url,
                extra_env={"OPENAI_API_KEY": "probe-dummy-key"},
                reasoning_effort=effort,
            )
        elif agent_key == "zcode":
            agent = AgentFactory.create_agent_from_import_path(
                "evals.harbor.zcode_agent:ZCodeEvalAgent",
                logs_dir=logs_dir,
                model_name="openai/workbuddy/deepseek-v4.1-flash",
                base_url=base_url,
                extra_env={"ZCODE_API_KEY": "probe-dummy-key"},
                reasoning_effort=effort,
            )
        else:
            raise ValueError(agent_key)

        env = DockerEnvironment(
            environment_dir=env_dir,
            environment_name=f"probe-{agent_key}-{uuid4().hex[:6]}",
            session_id=f"probe-{agent_key}-{effort}",
            trial_paths=trial_paths,
            task_env_config=EnvironmentConfig(cpus=2, memory_mb=4096),
        )
        err: str | None = None
        await env.start(force_build=False)
        try:
            await agent.setup(env)
            ctx = AgentContext()
            await asyncio.wait_for(
                agent.run("Run echo PROBE_OK with your shell tool, then reply PROBE_DONE.", env, ctx),
                timeout=120,
            )
        except Exception as exc:
            err = f"{type(exc).__name__}: {str(exc)[:300]}"
        finally:
            await env.stop(delete=True)
        return err


async def main_async(agents: list[str], efforts: list[str], image: str, out_file: Path | None) -> None:
    records: list[dict[str, Any]] = []
    label_ref = {"label": "init"}
    server, state = _start_capture_server(records, label_ref)
    port = server.server_address[1]
    base_url = f"http://host.docker.internal:{port}/v1"
    print(f"Probe server listening at {base_url} (zero paid tokens)")
    results: dict[str, Any] = {"baseUrl": base_url, "errors": {}, "records": records}
    try:
        for ag in agents:
            for ef in efforts:
                print(f"--> probing {ag} effort={ef} ...")
                err = await probe_one(ag, ef, base_url, label_ref, state, image)
                if err:
                    results["errors"][f"{ag}:{ef}"] = err
                    print(f"    ERR: {err}")
                else:
                    print(f"    OK")
    finally:
        server.shutdown()
        server.server_close()

    out_path = out_file or (REPO_ROOT / "evals" / "runs" / "gate-a-wire-probe.json")
    out_path.parent.mkdir(parents=True, exist_ok=True)
    out_path.write_text(json.dumps(results, indent=2, ensure_ascii=False), encoding="utf-8")

    print("\n=== SANITIZED WIRE SUMMARY ===")
    for r in records:
        print(
            f"{r['label']:16s} | seq={r['seq']} | http={r['http_status']} | model={r['model']} "
            f"| reasoning_effort={r['reasoning_effort']} | reasoning={r['reasoning']} | thinking={r['thinking']} "
            f"| tools={r['tool_count']}"
        )
    print(f"\nSaved sanitized metadata to {out_path}")


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--agents", nargs="+", default=["cogent", "pi", "dsh", "zcode"])
    ap.add_argument("--efforts", nargs="+", default=["off", "low"])
    ap.add_argument("--image", default="node:24-slim")
    ap.add_argument("--out", type=Path, default=None)
    args = ap.parse_args()
    asyncio.run(main_async(args.agents, args.efforts, args.image, args.out))


if __name__ == "__main__":
    main()
