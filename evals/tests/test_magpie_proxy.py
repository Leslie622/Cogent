"""Offline tests for the sanitized metadata-only Magpie tee proxy."""

from __future__ import annotations

import json
import sys
import tempfile
import threading
import unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.request import Request, urlopen

REPO_ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(REPO_ROOT / "evals" / "scripts"))

import importlib.util

_spec = importlib.util.spec_from_file_location("magpie_metadata_proxy", REPO_ROOT / "evals" / "scripts" / "magpie-metadata-proxy.py")
assert _spec and _spec.loader
proxy_mod = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(proxy_mod)


class MagpieMetadataProxyTests(unittest.TestCase):
    def test_streams_sse_records_sanitized_metadata_only(self) -> None:
        secret_key = "CANARY_SECRET_KEY_123456"
        secret_prompt = "PRIVATE_PROMPT_SENTINEL"
        secret_reasoning = "PRIVATE_REASONING_SENTINEL"
        seen_paths: list[str] = []

        class MockUpstream(BaseHTTPRequestHandler):
            def log_message(self, format: str, *args) -> None:  # noqa: A002
                return

            def do_POST(self) -> None:  # noqa: N802
                seen_paths.append(self.path)
                n = int(self.headers.get("Content-Length", "0"))
                _ = self.rfile.read(n)
                self.send_response(200)
                self.send_header("Content-Type", "text/event-stream")
                self.end_headers()
                chunks = [
                    {"id": "1", "choices": [{"delta": {"reasoning_content": secret_reasoning}}]},
                    {
                        "id": "1",
                        "choices": [{"delta": {"content": "ok"}, "finish_reason": "stop"}],
                        "usage": {
                            "prompt_tokens": 123,
                            "completion_tokens": 9,
                            "total_tokens": 132,
                            "prompt_tokens_details": {"cached_tokens": 64},
                            "completion_tokens_details": {"reasoning_tokens": 5},
                        },
                    },
                ]
                for c in chunks:
                    self.wfile.write(f"data: {json.dumps(c)}\n\n".encode("utf-8"))
                self.wfile.write(b"data: [DONE]\n\n")
                self.wfile.flush()

        upstream = ThreadingHTTPServer(("127.0.0.1", 0), MockUpstream)
        threading.Thread(target=upstream.serve_forever, daemon=True).start()
        try:
            with tempfile.TemporaryDirectory() as td:
                log_path = Path(td) / "meta.jsonl"
                proxy, _ = proxy_mod.start_proxy(
                    upstream_url=f"http://127.0.0.1:{upstream.server_address[1]}",
                    log_path=log_path,
                    listen_host="127.0.0.1",
                    listen_port=0,
                )
                try:
                    req = Request(
                        f"http://127.0.0.1:{proxy.server_address[1]}/tag/cogent-pp/v1/chat/completions",
                        data=json.dumps({
                            "model": "workbuddy/deepseek-v4.1-flash",
                            "stream": True,
                            "reasoning_effort": "low",
                            "messages": [{"role": "user", "content": secret_prompt}],
                            "tools": [{"type": "function", "function": {"name": "bash"}}],
                        }).encode("utf-8"),
                        headers={"Content-Type": "application/json", "Authorization": f"Bearer {secret_key}"},
                        method="POST",
                    )
                    with urlopen(req, timeout=10) as resp:
                        body = resp.read().decode("utf-8")
                    self.assertIn("data: [DONE]", body)
                    self.assertEqual(seen_paths, ["/v1/chat/completions"])

                    raw_log = log_path.read_text(encoding="utf-8")
                    self.assertNotIn(secret_key, raw_log)
                    self.assertNotIn(secret_prompt, raw_log)
                    self.assertNotIn(secret_reasoning, raw_log)
                    rec = json.loads(raw_log.strip())
                    self.assertEqual(rec["tag"], "cogent-pp")
                    self.assertEqual(rec["path"], "/v1/chat/completions")
                    self.assertEqual(rec["http_status"], 200)
                    self.assertEqual(rec["reasoning_effort"], "low")
                    self.assertEqual(rec["tool_count"], 1)
                    self.assertIsNotNone(rec["ttft_ms"])
                    self.assertIsNotNone(rec["total_ms"])
                    self.assertEqual(rec["usage"]["prompt_tokens"], 123)
                    self.assertEqual(rec["usage"]["cached_tokens"], 64)
                    self.assertEqual(rec["usage"]["reasoning_tokens"], 5)
                finally:
                    proxy.shutdown()
                    proxy.server_close()
        finally:
            upstream.shutdown()
            upstream.server_close()


if __name__ == "__main__":
    unittest.main()
