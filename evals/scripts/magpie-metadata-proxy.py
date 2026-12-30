"""Optional loopback metadata-only tee proxy in front of Magpie (default 127.0.0.1:3425).

Records ONLY sanitized per-request telemetry to JSONL (zero API keys, zero prompt text,
zero tool arguments, zero reasoning content, zero response body text):
- timestamp, seq, method, path, upstream HTTP status
- model, stream, reasoning_effort, has_tools, tool_count, max_tokens / max_completion_tokens
- message count, last message role, request UTF-8 byte length
- Latency milestones (ms from request dispatch, monotonic clock):
  - ``first_response_ms``: HTTP response headers received from upstream
  - ``first_sse_data_ms``: SSE only — first non-``[DONE]`` ``data:`` event (incl. role-only/empty preambles)
  - ``first_reasoning_ms``: SSE only — first non-empty ``delta.reasoning_content`` or ``delta.reasoning``
  - ``first_content_ms``: SSE only — first non-empty ``delta.content``
  - ``first_tool_call_ms``: SSE only — first non-empty ``delta.tool_calls`` or ``delta.function_call`` payload
  - ``first_token_ms``: SSE only — earliest of reasoning/content/tool_call (never role-only/empty/usage frames)
  - ``total_ms``: full response body or SSE stream received from upstream
- Stream integrity flags: ``sse_data_events``, ``stream_done``, ``usage_events``, ``has_usage``,
  ``has_error_payload``, ``finish_reasons``, ``response_id``
- provider-reported usage (prompt_tokens, completion_tokens, cached_tokens, cache_write_tokens, reasoning_tokens)
- optional trial label derived from path prefix
  ``/tag/<label>/v1/...`` (strips ``/tag/<label>`` before forwarding to Magpie).
"""

from __future__ import annotations

import argparse
import http.client
import json
import re
import threading
import time
from datetime import datetime, timezone
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any
from urllib.parse import urlsplit

_TAG_PREFIX_RE = re.compile(r"^/tag/([A-Za-z0-9_.-]+)(/.*)$")
_HOP_BY_HOP = frozenset({
    "connection", "keep-alive", "proxy-authenticate", "proxy-authorization",
    "te", "trailers", "transfer-encoding", "upgrade", "host", "content-length",
})


def _extract_usage_from_json(payload: Any) -> dict[str, Any] | None:
    if not isinstance(payload, dict):
        return None
    usage = payload.get("usage")
    if not isinstance(usage, dict):
        return None
    ptd = usage.get("prompt_tokens_details")
    ctd = usage.get("completion_tokens_details")
    cached = ptd.get("cached_tokens") if isinstance(ptd, dict) and ptd.get("cached_tokens") is not None else usage.get("prompt_cache_hit_tokens")
    cache_write = (
        ptd.get("cache_write_tokens")
        if isinstance(ptd, dict) and ptd.get("cache_write_tokens") is not None
        else usage.get("prompt_cache_creation_tokens")
    )
    return {
        "prompt_tokens": usage.get("prompt_tokens"),
        "completion_tokens": usage.get("completion_tokens"),
        "cached_tokens": cached,
        "cache_write_tokens": cache_write,
        "reasoning_tokens": ctd.get("reasoning_tokens") if isinstance(ctd, dict) else None,
        "total_tokens": usage.get("total_tokens"),
    }


def _classify_sse_delta(payload: dict[str, Any]) -> tuple[bool, bool, bool]:
    """Return (has_reasoning, has_content, has_tool_call) for an SSE chunk without storing any text."""
    has_reasoning = False
    has_content = False
    has_tool_call = False
    choices = payload.get("choices")
    if not isinstance(choices, list):
        return (False, False, False)
    for choice in choices:
        if not isinstance(choice, dict):
            continue
        delta = choice.get("delta")
        if not isinstance(delta, dict):
            continue
        r_text = delta.get("reasoning_content")
        if not (isinstance(r_text, str) and r_text != ""):
            r_text = delta.get("reasoning")
        if isinstance(r_text, str) and r_text != "":
            has_reasoning = True
        c_text = delta.get("content")
        if isinstance(c_text, str) and c_text != "":
            has_content = True
        tool_calls = delta.get("tool_calls")
        if isinstance(tool_calls, list):
            for tc in tool_calls:
                if not isinstance(tc, dict):
                    continue
                fn = tc.get("function")
                if (
                    (isinstance(tc.get("id"), str) and tc["id"] != "")
                    or (isinstance(fn, dict) and isinstance(fn.get("name"), str) and fn["name"] != "")
                    or (isinstance(fn, dict) and isinstance(fn.get("arguments"), str) and fn["arguments"] != "")
                ):
                    has_tool_call = True
        fn_call = delta.get("function_call")
        if isinstance(fn_call, dict) and (
            (isinstance(fn_call.get("name"), str) and fn_call["name"] != "")
            or (isinstance(fn_call.get("arguments"), str) and fn_call["arguments"] != "")
        ):
            has_tool_call = True
    return (has_reasoning, has_content, has_tool_call)


def _extract_finish_reasons(payload: dict[str, Any]) -> list[str]:
    choices = payload.get("choices")
    if not isinstance(choices, list):
        return []
    out: list[str] = []
    for choice in choices:
        if isinstance(choice, dict):
            fr = choice.get("finish_reason")
            if isinstance(fr, str) and fr != "":
                out.append(fr)
    return out


def sanitize_request_meta(body: dict[str, Any], raw_bytes: int, path: str, tag: str | None) -> dict[str, Any]:
    msgs = body.get("messages") or []
    last_role = str(msgs[-1].get("role")) if msgs and isinstance(msgs[-1], dict) else None
    tools = body.get("tools") or []
    return {
        "tag": tag,
        "path": urlsplit(path).path,
        "request_bytes": raw_bytes,
        "model": body.get("model"),
        "stream": body.get("stream"),
        "reasoning_effort": body.get("reasoning_effort"),
        "has_thinking_field": body.get("thinking") is not None,
        "has_reasoning_field": body.get("reasoning") is not None,
        "has_enable_thinking_field": body.get("enable_thinking") is not None,
        "max_tokens": body.get("max_tokens"),
        "max_completion_tokens": body.get("max_completion_tokens"),
        "message_count": len(msgs) if isinstance(msgs, list) else 0,
        "last_message_role": last_role,
        "tool_count": len(tools) if isinstance(tools, list) else 0,
    }


class _DrainingThreadingHTTPServer(ThreadingHTTPServer):
    """ThreadingHTTPServer that tracks accepted requests so shutdown can drain log flushes."""

    daemon_threads = True

    def __init__(self, server_address: Any, RequestHandlerClass: Any) -> None:
        self._drain_cond = threading.Condition()
        self._active_requests = 0
        super().__init__(server_address, RequestHandlerClass)

    @property
    def active_requests(self) -> int:
        with self._drain_cond:
            return self._active_requests

    def process_request(self, request: Any, client_address: Any) -> None:
        # Increment on the serve_forever thread before spawning the worker so
        # shutdown() cannot return between accept() and counter increment.
        with self._drain_cond:
            self._active_requests += 1
        try:
            super().process_request(request, client_address)
        except Exception:
            with self._drain_cond:
                self._active_requests -= 1
                if self._active_requests == 0:
                    self._drain_cond.notify_all()
            raise

    def process_request_thread(self, request: Any, client_address: Any) -> None:
        try:
            super().process_request_thread(request, client_address)
        finally:
            with self._drain_cond:
                self._active_requests -= 1
                if self._active_requests == 0:
                    self._drain_cond.notify_all()

    def wait_for_drain(self, timeout: float = 60.0) -> int:
        deadline = time.monotonic() + max(0.0, timeout)
        with self._drain_cond:
            while self._active_requests > 0:
                remaining = deadline - time.monotonic()
                if remaining <= 0:
                    return self._active_requests
                self._drain_cond.wait(timeout=remaining)
            return 0


def stop_proxy(server: ThreadingHTTPServer, *, drain_timeout: float = 60.0) -> int:
    """Stop accepting connections, close the listener, and wait for in-flight requests to flush logs."""
    server.shutdown()
    server.server_close()
    wait_fn = getattr(server, "wait_for_drain", None)
    if callable(wait_fn):
        return int(wait_fn(timeout=drain_timeout))
    return 0


def start_proxy(
    *,
    upstream_url: str,
    log_path: Path,
    listen_host: str = "0.0.0.0",
    listen_port: int = 0,
    trial_bearer: str | None = None,
) -> tuple[_DrainingThreadingHTTPServer, threading.Thread]:
    parsed_up = urlsplit(upstream_url)
    up_scheme = parsed_up.scheme or "http"
    up_host = parsed_up.hostname or "127.0.0.1"
    up_port = parsed_up.port or (443 if up_scheme == "https" else 80)

    log_path.parent.mkdir(parents=True, exist_ok=True)
    lock = threading.Lock()
    state = {"seq": 0}

    def write_record(rec: dict[str, Any]) -> None:
        with lock:
            with log_path.open("a", encoding="utf-8") as f:
                f.write(json.dumps(rec, ensure_ascii=False) + "\n")

    class ProxyHandler(BaseHTTPRequestHandler):
        protocol_version = "HTTP/1.1"

        def log_message(self, format: str, *args: Any) -> None:  # noqa: A002
            return

        def _forward(self, method: str) -> None:
            raw_path = self.path
            tag: str | None = None
            fwd_path = raw_path
            m = _TAG_PREFIX_RE.match(raw_path)
            if m:
                tag, fwd_path = m.group(1), m.group(2)

            # 后台 Shell 容器需要跨宿主网络访问。仅接收本批临时凭据和带试验标签的模型请求。
            if trial_bearer is not None and (
                not tag or method != "POST" or fwd_path != "/v1/chat/completions"
                or self.headers.get("Authorization") != "Bearer " + trial_bearer
            ):
                self.send_error(403)
                return

            content_len = int(self.headers.get("Content-Length", "0") or 0)
            req_bytes = self.rfile.read(content_len) if content_len > 0 else b""
            req_body: dict[str, Any] = {}
            if req_bytes:
                try:
                    loaded = json.loads(req_bytes.decode("utf-8", errors="ignore"))
                    if isinstance(loaded, dict):
                        req_body = loaded
                except Exception:
                    req_body = {}

            with lock:
                state["seq"] += 1
                seq = state["seq"]

            fwd_headers = {
                k: v for k, v in self.headers.items() if k.lower() not in _HOP_BY_HOP
            }
            if trial_bearer is not None:
                fwd_headers = {k: v for k, v in fwd_headers.items() if k.lower() != "authorization"}
                fwd_headers["Authorization"] = "Bearer magpie-local-no-auth"
            if req_bytes:
                fwd_headers["Content-Length"] = str(len(req_bytes))

            conn_cls = http.client.HTTPSConnection if up_scheme == "https" else http.client.HTTPConnection
            conn = conn_cls(up_host, up_port, timeout=600)
            status = 502
            first_response_ms: float | None = None
            first_sse_data_ms: float | None = None
            first_reasoning_ms: float | None = None
            first_content_ms: float | None = None
            first_tool_call_ms: float | None = None
            sse_data_events: int | None = None
            stream_done: bool | None = None
            usage_events = 0
            has_error_payload = False
            finish_reasons: set[str] = set()
            response_id: str | None = None
            usage: dict[str, Any] | None = None
            err_kind: str | None = None
            resp_bytes = 0
            recorded = False

            def elapsed_ms() -> float:
                return round((time.monotonic() - t0) * 1000.0, 1)

            def flush_record() -> None:
                nonlocal recorded
                if recorded:
                    return
                recorded = True
                token_times = [t for t in (first_reasoning_ms, first_content_ms, first_tool_call_ms) if t is not None]
                first_token_ms = min(token_times) if token_times else None
                total_ms = elapsed_ms()
                meta = sanitize_request_meta(req_body, len(req_bytes), fwd_path, tag)
                meta.update({
                    "seq": seq,
                    "timestamp": started_iso,
                    "method": method,
                    "http_status": status,
                    "response_id": response_id,
                    "first_response_ms": first_response_ms,
                    "first_sse_data_ms": first_sse_data_ms,
                    "first_reasoning_ms": first_reasoning_ms,
                    "first_content_ms": first_content_ms,
                    "first_tool_call_ms": first_tool_call_ms,
                    "first_token_ms": first_token_ms,
                    "total_ms": total_ms,
                    "sse_data_events": sse_data_events,
                    "stream_done": stream_done,
                    "usage_events": usage_events,
                    "has_usage": usage is not None,
                    "has_error_payload": has_error_payload,
                    "finish_reasons": sorted(finish_reasons),
                    "response_bytes": resp_bytes,
                    "usage": usage,
                    "error": err_kind,
                })
                write_record(meta)

            # 上游计时排除代理接收、解析请求体的开销。
            started_iso = datetime.now(timezone.utc).isoformat()
            t0 = time.monotonic()
            try:
                conn.request(method, fwd_path, body=req_bytes if req_bytes else None, headers=fwd_headers)
                resp = conn.getresponse()
                first_response_ms = elapsed_ms()
                status = resp.status
                ctype = resp.getheader("Content-Type") or ""
                is_sse = "text/event-stream" in ctype.lower()

                self.send_response(status, resp.reason)
                for hk, hv in resp.getheaders():
                    if hk.lower() not in _HOP_BY_HOP and hk.lower() != "content-length":
                        self.send_header(hk, hv)
                if not is_sse:
                    data = resp.read()
                    resp_bytes = len(data)
                    if data:
                        try:
                            payload = json.loads(data.decode("utf-8", errors="ignore"))
                            if isinstance(payload, dict):
                                if isinstance(payload.get("id"), str) and payload["id"]:
                                    response_id = payload["id"]
                                if payload.get("error") is not None:
                                    has_error_payload = True
                                finish_reasons.update(_extract_finish_reasons(payload))
                                u = _extract_usage_from_json(payload)
                                if u is not None:
                                    usage = u
                                    usage_events = 1
                        except Exception:
                            pass
                    flush_record()
                    self.send_header("Content-Length", str(len(data)))
                    self.send_header("Connection", "close")
                    self.end_headers()
                    self.wfile.write(data)
                    self.wfile.flush()
                else:
                    sse_data_events = 0
                    stream_done = False
                    self.send_header("Transfer-Encoding", "chunked")
                    self.send_header("Connection", "close")
                    self.end_headers()
                    while True:
                        line = resp.readline()
                        if not line:
                            break
                        resp_bytes += len(line)
                        if line.startswith(b"data:"):
                            payload_s = line[5:].strip()
                            if payload_s == b"[DONE]":
                                stream_done = True
                            elif payload_s:
                                now_ms = elapsed_ms()
                                sse_data_events += 1
                                if first_sse_data_ms is None:
                                    first_sse_data_ms = now_ms
                                try:
                                    payload = json.loads(payload_s.decode("utf-8", errors="ignore"))
                                    if isinstance(payload, dict):
                                        if response_id is None and isinstance(payload.get("id"), str) and payload["id"]:
                                            response_id = payload["id"]
                                        if payload.get("error") is not None:
                                            has_error_payload = True
                                        finish_reasons.update(_extract_finish_reasons(payload))
                                        has_r, has_c, has_tc = _classify_sse_delta(payload)
                                        if has_r and first_reasoning_ms is None:
                                            first_reasoning_ms = now_ms
                                        if has_c and first_content_ms is None:
                                            first_content_ms = now_ms
                                        if has_tc and first_tool_call_ms is None:
                                            first_tool_call_ms = now_ms
                                        u = _extract_usage_from_json(payload)
                                        if u is not None:
                                            usage = u
                                            usage_events += 1
                                except Exception:
                                    pass
                        self.wfile.write(f"{len(line):x}\r\n".encode("ascii") + line + b"\r\n")
                        self.wfile.flush()
                    flush_record()
                    self.wfile.write(b"0\r\n\r\n")
                    self.wfile.flush()
            except Exception as exc:
                err_kind = type(exc).__name__
                flush_record()
                err_body = json.dumps({"error": {"message": f"proxy error: {err_kind}"}}).encode("utf-8")
                try:
                    self.send_response(502)
                    self.send_header("Content-Type", "application/json")
                    self.send_header("Content-Length", str(len(err_body)))
                    self.send_header("Connection", "close")
                    self.end_headers()
                    self.wfile.write(err_body)
                    self.wfile.flush()
                except Exception:
                    pass
            finally:
                conn.close()
                flush_record()

        def do_GET(self) -> None:  # noqa: N802
            self._forward("GET")

        def do_POST(self) -> None:  # noqa: N802
            self._forward("POST")

    server = _DrainingThreadingHTTPServer((listen_host, listen_port), ProxyHandler)
    try:
        # 每个代理实例的序号从 1 开始，复用日志会混入旧试验。
        log_path.touch(exist_ok=False)
    except OSError:
        server.server_close()
        raise
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    return server, thread


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--upstream", default="http://127.0.0.1:3425")
    ap.add_argument("--listen-host", default="0.0.0.0")
    ap.add_argument("--port", type=int, default=3426)
    ap.add_argument("--log", type=Path, required=True)
    args = ap.parse_args()
    srv, _ = start_proxy(
        upstream_url=args.upstream,
        log_path=args.log.resolve(),
        listen_host=args.listen_host,
        listen_port=args.port,
    )
    print(f"Metadata-only tee proxy listening on http://{args.listen_host}:{srv.server_address[1]} -> {args.upstream}")
    print(f"Logging sanitized metadata to {args.log.resolve()}")
    try:
        while True:
            time.sleep(3600)
    except KeyboardInterrupt:
        stop_proxy(srv, drain_timeout=10.0)


if __name__ == "__main__":
    main()
