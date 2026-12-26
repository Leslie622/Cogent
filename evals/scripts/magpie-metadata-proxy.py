"""Optional loopback metadata-only tee proxy in front of Magpie (default 127.0.0.1:3425).

Records ONLY sanitized per-request telemetry to JSONL (zero API keys, zero prompt text,
zero tool arguments, zero reasoning content, zero response body text):
- timestamp, seq, method, path, upstream HTTP status
- model, stream, reasoning_effort, has_tools, tool_count, max_tokens / max_completion_tokens
- message count, last message role, request UTF-8 byte length
- TTFT (ms to first non-empty SSE data frame or response headers), total latency (ms)
- provider-reported usage (prompt_tokens, completion_tokens, cached_tokens, reasoning_tokens)
- optional ``X-Eval-Agent`` / ``X-Eval-Trial`` correlation label derived from path prefix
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
    ptd = usage.get("prompt_tokens_details") or {}
    ctd = usage.get("completion_tokens_details") or {}
    return {
        "prompt_tokens": usage.get("prompt_tokens"),
        "completion_tokens": usage.get("completion_tokens"),
        "cached_tokens": ptd.get("cached_tokens") if isinstance(ptd, dict) else None,
        "reasoning_tokens": ctd.get("reasoning_tokens") if isinstance(ctd, dict) else None,
        "total_tokens": usage.get("total_tokens"),
    }


def sanitize_request_meta(body: dict[str, Any], raw_bytes: int, path: str, tag: str | None) -> dict[str, Any]:
    msgs = body.get("messages") or []
    last_role = str(msgs[-1].get("role")) if msgs and isinstance(msgs[-1], dict) else None
    tools = body.get("tools") or []
    return {
        "tag": tag,
        "path": path,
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


def start_proxy(
    *,
    upstream_url: str,
    log_path: Path,
    listen_host: str = "0.0.0.0",
    listen_port: int = 0,
) -> tuple[ThreadingHTTPServer, threading.Thread]:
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
            t0 = time.monotonic()
            started_iso = datetime.now(timezone.utc).isoformat()
            raw_path = self.path
            tag: str | None = None
            fwd_path = raw_path
            m = _TAG_PREFIX_RE.match(raw_path)
            if m:
                tag, fwd_path = m.group(1), m.group(2)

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
            if req_bytes:
                fwd_headers["Content-Length"] = str(len(req_bytes))

            conn_cls = http.client.HTTPSConnection if up_scheme == "https" else http.client.HTTPConnection
            conn = conn_cls(up_host, up_port, timeout=600)
            status = 502
            ttft_ms: float | None = None
            usage: dict[str, Any] | None = None
            err_kind: str | None = None
            resp_bytes = 0
            recorded = False

            def flush_record() -> None:
                nonlocal recorded
                if recorded:
                    return
                recorded = True
                total_ms = round((time.monotonic() - t0) * 1000.0, 1)
                meta = sanitize_request_meta(req_body, len(req_bytes), fwd_path, tag)
                meta.update({
                    "seq": seq,
                    "timestamp": started_iso,
                    "method": method,
                    "http_status": status,
                    "ttft_ms": ttft_ms,
                    "total_ms": total_ms,
                    "response_bytes": resp_bytes,
                    "usage": usage,
                    "error": err_kind,
                })
                write_record(meta)

            try:
                conn.request(method, fwd_path, body=req_bytes if req_bytes else None, headers=fwd_headers)
                resp = conn.getresponse()
                status = resp.status
                ttft_ms = round((time.monotonic() - t0) * 1000.0, 1) if "text/event-stream" not in (resp.getheader("Content-Type") or "").lower() else None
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
                            usage = _extract_usage_from_json(json.loads(data.decode("utf-8", errors="ignore")))
                        except Exception:
                            pass
                    flush_record()
                    self.send_header("Content-Length", str(len(data)))
                    self.send_header("Connection", "close")
                    self.end_headers()
                    self.wfile.write(data)
                    self.wfile.flush()
                else:
                    self.send_header("Transfer-Encoding", "chunked")
                    self.send_header("Connection", "close")
                    self.end_headers()
                    while True:
                        line = resp.readline()
                        if not line:
                            break
                        resp_bytes += len(line)
                        if ttft_ms is None and line.startswith(b"data:") and line.strip() != b"data: [DONE]":
                            ttft_ms = round((time.monotonic() - t0) * 1000.0, 1)
                        if line.startswith(b"data:"):
                            payload_s = line[5:].strip()
                            if payload_s and payload_s != b"[DONE]":
                                try:
                                    u = _extract_usage_from_json(json.loads(payload_s.decode("utf-8", errors="ignore")))
                                    if u is not None:
                                        usage = u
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

    server = ThreadingHTTPServer((listen_host, listen_port), ProxyHandler)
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
        srv.shutdown()
        srv.server_close()


if __name__ == "__main__":
    main()
