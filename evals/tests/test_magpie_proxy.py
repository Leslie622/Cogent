"""Offline tests for the sanitized metadata-only Magpie tee proxy and proxy-usage reconciliation."""

from __future__ import annotations

import importlib.util
import json
import sys
import tempfile
import threading
import time
import unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.error import HTTPError
from urllib.request import Request, urlopen

REPO_ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(REPO_ROOT / "evals" / "scripts"))


def _load_script(name: str, filename: str):
    spec = importlib.util.spec_from_file_location(name, REPO_ROOT / "evals" / "scripts" / filename)
    assert spec and spec.loader
    mod = importlib.util.module_from_spec(spec)
    sys.modules[name] = mod
    spec.loader.exec_module(mod)
    return mod


proxy_mod = _load_script("magpie_metadata_proxy", "magpie-metadata-proxy.py")
reconcile_mod = _load_script("reconcile_proxy_usage", "reconcile-proxy-usage.py")


def _write_json(path: Path, data: dict) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(data, ensure_ascii=False, indent=2), encoding="utf-8")


def _write_jsonl(path: Path, rows: list[dict]) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text("\n".join(json.dumps(r, ensure_ascii=False) for r in rows) + "\n", encoding="utf-8")


def _make_trial(
    job_dir: Path,
    name: str,
    *,
    agent: str,
    tag: str,
    effort: str = "low",
    model_name: str = "openai/workbuddy/deepseek-v4.1-flash",
    n_in: int,
    n_cache: int,
    n_out: int,
    source_trial: dict | None = None,
) -> Path:
    tdir = job_dir / name
    cfg: dict = {
        "task": {"path": f"/tasks/{name}"},
        "agent": {
            "name": agent,
            "model_name": model_name,
            "base_url": f"http://host.docker.internal:3426/tag/{tag}/v1",
            "kwargs": {"reasoning_effort": effort},
        },
        "verifier": {},
        "environment": {},
    }
    if source_trial is not None:
        cfg["source_trial"] = source_trial
    _write_json(tdir / "config.json", cfg)
    _write_json(
        tdir / "result.json",
        {
            "id": name,
            "task_name": name,
            "agent_info": {"name": agent},
            "agent_result": {
                "n_input_tokens": n_in,
                "n_cache_tokens": n_cache,
                "n_output_tokens": n_out,
            },
            "config": cfg,
        },
    )
    return tdir


def _proxy_rec(
    *,
    seq: int,
    tag: str,
    prompt_tokens: int,
    completion_tokens: int,
    cached_tokens: int | None,
    reasoning_tokens: int | None,
    effort: str | None = "low",
    model: str = "workbuddy/deepseek-v4.1-flash",
    http_status: int = 200,
    stream_done: bool | None = True,
    has_error_payload: bool = False,
    error: str | None = None,
    usage_events: int = 1,
    path: str = "/v1/chat/completions",
    method: str = "POST",
    first_sse_data_ms: float | None = 15.0,
    first_token_ms: float | None = 210.0,
) -> dict:
    has_usage = http_status == 200 and error is None and not has_error_payload
    usage = (
        {
            "prompt_tokens": prompt_tokens,
            "completion_tokens": completion_tokens,
            "cached_tokens": cached_tokens,
            "cache_write_tokens": None,
            "reasoning_tokens": reasoning_tokens,
            "total_tokens": prompt_tokens + completion_tokens,
        }
        if has_usage
        else None
    )
    return {
        "seq": seq,
        "tag": tag,
        "method": method,
        "path": path,
        "model": model,
        "reasoning_effort": effort,
        "http_status": http_status,
        "first_response_ms": 10.0,
        "first_sse_data_ms": first_sse_data_ms,
        "first_reasoning_ms": first_token_ms,
        "first_content_ms": None,
        "first_tool_call_ms": None,
        "first_token_ms": first_token_ms,
        "total_ms": 300.0,
        "stream_done": stream_done,
        "usage_events": usage_events if has_usage else 0,
        "has_usage": has_usage,
        "has_error_payload": has_error_payload,
        "finish_reasons": ["stop"],
        "usage": usage,
        "error": error,
    }


class MagpieMetadataProxyTests(unittest.TestCase):
    def test_private_trial_proxy_requires_tag_and_does_not_forward_trial_key(self) -> None:
        received = []

        class Upstream(BaseHTTPRequestHandler):
            def log_message(self, format: str, *args) -> None:
                return

            def do_POST(self) -> None:
                received.append((self.path, self.headers.get("Authorization")))
                self.send_response(200)
                self.send_header("Content-Length", "2")
                self.end_headers()
                self.wfile.write(b"{}")

        with ThreadingHTTPServer(("127.0.0.1", 0), Upstream) as upstream, tempfile.TemporaryDirectory() as td:
            threading.Thread(target=upstream.serve_forever, daemon=True).start()
            log = Path(td) / "private.jsonl"
            proxy, _ = proxy_mod.start_proxy(upstream_url=f"http://127.0.0.1:{upstream.server_port}",
                                              log_path=log, listen_host="127.0.0.1", trial_bearer="test-only-key")
            try:
                base = f"http://127.0.0.1:{proxy.server_port}"
                path = "/v1/chat/completions"
                headers = {"Authorization": "Bearer test-only-key"}
                for url, auth in [(base + path, headers), (base + "/tag/t" + path, {})]:
                    with self.assertRaises(HTTPError) as err:
                        urlopen(Request(url, data=b"{}", headers=auth), timeout=3)
                    self.assertEqual(err.exception.code, 403)
                    err.exception.close()
                with urlopen(Request(base + "/tag/t" + path, data=b"{}", headers=headers), timeout=3) as response:
                    self.assertEqual(response.read(), b"{}")
                self.assertEqual(received, [(path, "Bearer magpie-local-no-auth")])
                self.assertNotIn("test-only-key", log.read_text(encoding="utf-8"))
            finally:
                proxy_mod.stop_proxy(proxy)
                upstream.shutdown()

    def test_existing_log_is_preserved_when_proxy_refuses_to_start(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            log_path = Path(td) / "meta.jsonl"
            log_path.write_bytes(b"previous records\n")
            with self.assertRaises(FileExistsError):
                proxy_mod.start_proxy(
                    upstream_url="http://127.0.0.1:1", log_path=log_path, listen_host="127.0.0.1",
                )
            self.assertEqual(log_path.read_bytes(), b"previous records\n")

    def test_streams_sse_records_sanitized_metadata_and_distinguishes_preamble_from_tokens(self) -> None:
        secret_key = "CANARY_SECRET_KEY_123456"
        secret_prompt = "PRIVATE_PROMPT_SENTINEL"
        secret_reasoning = "PRIVATE_REASONING_SENTINEL"
        secret_tool_arg = "PRIVATE_TOOL_ARG_SENTINEL"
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

                def send(obj: dict) -> None:
                    self.wfile.write(f"data: {json.dumps(obj)}\n\n".encode("utf-8"))
                    self.wfile.flush()

                # Role-only, empty content, and skeleton tool_calls must NOT trigger first_token_ms.
                send({"id": "resp_1", "choices": [{"delta": {"role": "assistant"}}]})
                send({"id": "resp_1", "choices": [{"delta": {"content": ""}}]})
                send({"id": "resp_1", "choices": [{"delta": {"tool_calls": [{"index": 0}]}}]})
                time.sleep(0.18)
                send({"id": "resp_1", "choices": [{"delta": {"reasoning_content": secret_reasoning}}]})
                time.sleep(0.10)
                send({"id": "resp_1", "choices": [{"delta": {"content": "ok"}}]})
                time.sleep(0.08)
                send({
                    "id": "resp_1",
                    "choices": [{
                        "delta": {"tool_calls": [{"index": 0, "id": "call_1", "function": {"name": "bash", "arguments": secret_tool_arg}}]},
                        "finish_reason": "tool_calls",
                    }],
                })
                send({
                    "id": "resp_1",
                    "choices": [],
                    "usage": {
                        "prompt_tokens": 123,
                        "completion_tokens": 9,
                        "total_tokens": 132,
                        "prompt_tokens_details": {"cached_tokens": 64},
                        "completion_tokens_details": {"reasoning_tokens": 5},
                    },
                })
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
                self.assertTrue(proxy.daemon_threads)
                try:
                    req = Request(
                        f"http://127.0.0.1:{proxy.server_address[1]}/tag/cogent-pp/v1/chat/completions?trace=PRIVATE_QUERY",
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
                    self.assertEqual(seen_paths, ["/v1/chat/completions?trace=PRIVATE_QUERY"])

                    raw_log = log_path.read_text(encoding="utf-8")
                    self.assertNotIn("PRIVATE_QUERY", raw_log)
                    self.assertNotIn(secret_key, raw_log)
                    self.assertNotIn(secret_prompt, raw_log)
                    self.assertNotIn(secret_reasoning, raw_log)
                    self.assertNotIn(secret_tool_arg, raw_log)
                    self.assertNotIn("ttft_ms", raw_log)

                    rec = json.loads(raw_log.strip())
                    self.assertEqual(rec["tag"], "cogent-pp")
                    self.assertEqual(rec["path"], "/v1/chat/completions")
                    self.assertEqual(rec["response_id"], "resp_1")
                    self.assertEqual(rec["http_status"], 200)
                    self.assertEqual(rec["reasoning_effort"], "low")
                    self.assertEqual(rec["tool_count"], 1)
                    self.assertTrue(rec["stream_done"])
                    self.assertTrue(rec["has_usage"])
                    self.assertFalse(rec["has_error_payload"])
                    self.assertEqual(rec["usage_events"], 1)
                    self.assertEqual(rec["sse_data_events"], 7)
                    self.assertEqual(rec["finish_reasons"], ["tool_calls"])
                    self.assertLessEqual(rec["first_response_ms"], rec["first_sse_data_ms"])
                    self.assertGreaterEqual(rec["first_reasoning_ms"] - rec["first_sse_data_ms"], 150.0)
                    self.assertEqual(rec["first_token_ms"], rec["first_reasoning_ms"])
                    self.assertGreaterEqual(rec["first_content_ms"] - rec["first_reasoning_ms"], 70.0)
                    self.assertGreaterEqual(rec["first_tool_call_ms"] - rec["first_content_ms"], 50.0)
                    self.assertGreaterEqual(rec["total_ms"], rec["first_tool_call_ms"])
                    self.assertEqual(rec["usage"]["prompt_tokens"], 123)
                    self.assertEqual(rec["usage"]["cached_tokens"], 64)
                    self.assertEqual(rec["usage"]["reasoning_tokens"], 5)
                finally:
                    proxy.shutdown()
                    proxy.server_close()
        finally:
            upstream.shutdown()
            upstream.server_close()

    def test_non_sse_records_header_and_total_without_fake_token_latency(self) -> None:
        class MockUpstream(BaseHTTPRequestHandler):
            def log_message(self, format: str, *args) -> None:  # noqa: A002
                return

            def do_POST(self) -> None:  # noqa: N802
                _ = self.rfile.read(int(self.headers.get("Content-Length", "0")))
                payload = json.dumps({
                    "id": "sync_1",
                    "choices": [{"message": {"role": "assistant", "content": "hi"}, "finish_reason": "stop"}],
                    "usage": {
                        "prompt_tokens": 20,
                        "completion_tokens": 2,
                        "total_tokens": 22,
                        "prompt_cache_hit_tokens": 12,
                    },
                }).encode("utf-8")
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(payload)))
                self.end_headers()
                self.wfile.write(payload)

        upstream = ThreadingHTTPServer(("127.0.0.1", 0), MockUpstream)
        threading.Thread(target=upstream.serve_forever, daemon=True).start()
        try:
            with tempfile.TemporaryDirectory() as td:
                log_path = Path(td) / "sync.jsonl"
                proxy, _ = proxy_mod.start_proxy(
                    upstream_url=f"http://127.0.0.1:{upstream.server_address[1]}",
                    log_path=log_path,
                    listen_host="127.0.0.1",
                    listen_port=0,
                )
                self.assertTrue(proxy.daemon_threads)
                try:
                    req = Request(
                        f"http://127.0.0.1:{proxy.server_address[1]}/tag/pi-pp/v1/chat/completions",
                        data=json.dumps({"model": "workbuddy/deepseek-v4.1-flash", "stream": False, "messages": []}).encode("utf-8"),
                        headers={"Content-Type": "application/json"},
                        method="POST",
                    )
                    with urlopen(req, timeout=10) as resp:
                        self.assertEqual(resp.status, 200)
                        _ = resp.read()
                    rec = json.loads(log_path.read_text(encoding="utf-8").strip())
                    self.assertIsNotNone(rec["first_response_ms"])
                    self.assertIsNotNone(rec["total_ms"])
                    self.assertIsNone(rec["first_sse_data_ms"])
                    self.assertIsNone(rec["first_token_ms"])
                    self.assertIsNone(rec["stream_done"])
                    self.assertEqual(rec["usage"]["cached_tokens"], 12)
                    self.assertEqual(rec["finish_reasons"], ["stop"])
                finally:
                    proxy.shutdown()
                    proxy.server_close()
        finally:
            upstream.shutdown()
            upstream.server_close()

    def test_reconcile_proxy_job_matches_all_four_clients_and_skips_regrade(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            job = root / "job"
            _write_json(job / "result.json", {"n_total_trials": 4})
            pi = _make_trial(job, "t-pi", agent="pi", tag="pi-pp", n_in=35, n_cache=5, n_out=7)
            _write_jsonl(pi / "agent/pi/sessions/s1.jsonl", [
                {"type": "message", "message": {"role": "assistant", "responseId": "pi1", "usage": {
                    "input": 30, "cacheRead": 5, "cacheWrite": 0, "output": 7, "reasoning": 2,
                }}},
            ])
            # Cogent (2 requests)
            t_cogent = _make_trial(job, "t-cogent", agent="cogent", tag="cogent-pp", n_in=300, n_cache=150, n_out=40)
            _write_jsonl(t_cogent / "agent/cogent-evidence/transcripts/s1.jsonl", [
                {"type": "message", "message": {"role": "assistant", "usage": {"input": 100, "cacheRead": 0, "cacheWrite": 0, "output": 15, "reasoning": 10}}},
                {"type": "message", "message": {"role": "assistant", "usage": {"input": 50, "cacheRead": 150, "cacheWrite": 0, "output": 25, "reasoning": 12}}},
            ])
            # DSH (Turn 1 omits cacheReadTokens, no reasoningTokens at all)
            t_dsh = _make_trial(job, "t-dsh", agent="deepseek-harness", tag="dsh-pp", n_in=220, n_cache=100, n_out=30)
            _write_jsonl(t_dsh / "agent/dsh-events.jsonl", [
                {"type": "status", "usage": {"inputTokens": 80, "outputTokens": 10}},
                {"type": "status", "usage": {"inputTokens": 40, "cacheReadTokens": 100, "outputTokens": 20}},
            ])
            # ZCode (reports modelRequestCount=2)
            t_zcode = _make_trial(job, "t-zcode", agent="zcode", tag="zcode-pp", n_in=500, n_cache=300, n_out=50)
            _write_jsonl(t_zcode / "agent/zcode.jsonl", [
                {"type": "session.updated", "payload": {"type": "model_request_completed", "usage": {
                    "inputTokens": 200, "cacheReadTokens": 100, "outputTokens": 20, "reasoningTokens": 8,
                }}},
                {"type": "session.updated", "payload": {"usage": {"inputTokens": 200, "outputTokens": 20}}},
                {"type": "session.updated", "payload": {"type": "model_request_completed", "usage": {
                    "inputTokens": 300, "cacheReadTokens": 200, "outputTokens": 30, "reasoningTokens": 12,
                }}},
                {"type": "result", "usage": {"modelRequestCount": 2, "inputTokens": 500, "cacheReadTokens": 300, "cacheWriteTokens": 0, "outputTokens": 50, "reasoningTokens": 20}},
            ])
            # Regrade row must be skipped
            _make_trial(
                job,
                "t-cogent-regrade",
                agent="cogent",
                tag="cogent-pp",
                n_in=300,
                n_cache=150,
                n_out=40,
                source_trial={
                    "type": "local",
                    "action": "regrade",
                    "trial_id": "fe98606e-a440-4621-99f2-1201c3336db0",
                    "path": str(t_cogent),
                },
            )

            log_path = root / "proxy-meta.jsonl"
            _write_jsonl(log_path, [
                _proxy_rec(seq=1, tag="cogent-pp", prompt_tokens=100, completion_tokens=15, cached_tokens=0, reasoning_tokens=10),
                _proxy_rec(seq=2, tag="cogent-pp", prompt_tokens=200, completion_tokens=25, cached_tokens=150, reasoning_tokens=12),
                _proxy_rec(seq=3, tag="cogent-pp", prompt_tokens=0, completion_tokens=0, cached_tokens=0, reasoning_tokens=0, path="/v1/models", method="GET"),
                _proxy_rec(seq=4, tag="dsh-pp", prompt_tokens=80, completion_tokens=10, cached_tokens=None, reasoning_tokens=5),
                _proxy_rec(seq=5, tag="dsh-pp", prompt_tokens=140, completion_tokens=20, cached_tokens=100, reasoning_tokens=9),
                _proxy_rec(seq=6, tag="zcode-pp", prompt_tokens=200, completion_tokens=20, cached_tokens=100, reasoning_tokens=8),
                _proxy_rec(seq=7, tag="zcode-pp", prompt_tokens=300, completion_tokens=30, cached_tokens=200, reasoning_tokens=12),
                dict(_proxy_rec(seq=8, tag="pi-pp", prompt_tokens=35, completion_tokens=7, cached_tokens=5,
                                reasoning_tokens=2), response_id="pi1"),
            ])

            report = reconcile_mod.reconcile_proxy_job(job, log_path)
            self.assertTrue(report["ok"], report)
            by_agent = {t["agent"]: t for t in report["trials"]}
            self.assertEqual(len(report["trials"]), 4)
            self.assertEqual(by_agent["pi"]["response_check"], "response_id")
            self.assertEqual(by_agent["zcode"]["response_check"], "usage_multiset")
            self.assertEqual(by_agent["cogent"]["reasoning_status"], "matched")
            self.assertEqual(by_agent["cogent"]["proxy_other_requests"], 1)
            self.assertEqual(by_agent["cogent"]["timings"]["preamble_gap_ge_50ms_count"], 2)
            self.assertEqual(by_agent["deepseek-harness"]["reasoning_status"], "proxy_only_client_omitted")
            self.assertEqual(by_agent["deepseek-harness"]["proxy_usage"]["cache_missing"], 1)
            self.assertEqual(by_agent["zcode"]["reasoning_status"], "matched")

    def test_per_response_reconciliation_and_trial_coverage(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            job = Path(td) / "job"
            log = Path(td) / "proxy.jsonl"
            _write_json(job / "result.json", {"n_total_trials": 1})
            trial = _make_trial(job, "pi", agent="pi", tag="pi", n_in=200, n_cache=0, n_out=20)
            _write_jsonl(trial / "agent/pi/sessions/s1.jsonl", [
                {"type": "message", "message": {"role": "assistant", "responseId": rid, "usage": {
                    "input": prompt, "cacheRead": 0, "cacheWrite": 0, "output": 10, "reasoning": 4,
                }}} for rid, prompt in (("a", 90), ("b", 110))
            ])

            def request(seq: int, rid: str, prompt: int) -> dict:
                rec = _proxy_rec(seq=seq, tag="pi", prompt_tokens=prompt, completion_tokens=10,
                                 cached_tokens=0, reasoning_tokens=4)
                return dict(rec, stream=True, response_id=rid)

            first, second = request(1, "a", 90), request(2, "b", 110)
            _write_jsonl(log, [second, first])
            self.assertTrue(reconcile_mod.reconcile_proxy_job(job, log)["ok"])
            cases = [
                ([request(1, "a", 91), request(2, "b", 109)], "response usage mismatch"),
                ([request(1, "b", 90), request(2, "a", 110)], "response usage mismatch"),
                ([first, dict(second, response_id="a")], "duplicate proxy response ID"),
                ([first, dict(second, seq=1)], "duplicate proxy sequence"),
                ([first, dict(second, stream_done=None)], "failed/incomplete"),
                ([first, dict(second, usage_events=2)], "multiple usage payloads"),
                ([first, dict(second, usage=dict(second["usage"], cached_tokens="0"))], "failed/incomplete"),
                ([first], "metered request count"),
            ]
            for records, expected in cases:
                with self.subTest(expected=expected):
                    _write_jsonl(log, records)
                    report = reconcile_mod.reconcile_proxy_job(job, log)
                    self.assertFalse(report["ok"])
                    self.assertIn(expected, reconcile_mod.render_summary(report))

            _write_jsonl(log, [first, second])
            _write_json(job / "result.json", {"n_total_trials": 2})
            report = reconcile_mod.reconcile_proxy_job(job, log)
            self.assertFalse(report["ok"])
            self.assertIn("batch count differs", reconcile_mod.render_summary(report))

    def test_reconcile_proxy_job_rejects_drift_errors_incomplete_streams_and_orphans(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            job = root / "job"
            _write_json(job / "result.json", {"n_total_trials": 1})
            t_pi = _make_trial(job, "t-pi", agent="pi", tag="pi-pp", n_in=100, n_cache=0, n_out=10)
            _write_jsonl(t_pi / "agent/pi/sessions/s1.jsonl", [
                {"type": "message", "message": {"role": "assistant", "usage": {"input": 100, "cacheRead": 0, "cacheWrite": 0, "output": 10, "reasoning": 4}}},
            ])
            log_path = root / "proxy-meta.jsonl"
            _write_jsonl(log_path, [
                _proxy_rec(seq=1, tag="pi-pp", prompt_tokens=99, completion_tokens=10, cached_tokens=0, reasoning_tokens=4, effort=None, stream_done=False),
                _proxy_rec(seq=2, tag="stale-tag", prompt_tokens=1, completion_tokens=1, cached_tokens=0, reasoning_tokens=0),
            ])
            report = reconcile_mod.reconcile_proxy_job(job, log_path)
            self.assertFalse(report["ok"])
            joined = "\n".join(report["job_mismatches"] + report["trials"][0]["mismatches"])
            self.assertIn("failed/incomplete/no-usage", joined)
            self.assertIn("reasoning_effort mismatch", joined)
            self.assertIn("n_input_tokens: proxy=None vs client=100", joined)
            self.assertIn("orphan proxy tag", joined)

            # Complete SSE stream with 1-token drift and model mismatch must also fail.
            _write_json(job / "result.json", {"n_total_trials": 2})
            t_drift = _make_trial(job, "t-drift", agent="pi", tag="drift-pp", n_in=100, n_cache=0, n_out=10)
            _write_jsonl(t_drift / "agent/pi/sessions/s1.jsonl", [
                {"type": "message", "message": {"role": "assistant", "usage": {"input": 100, "cacheRead": 0, "cacheWrite": 0, "output": 10, "reasoning": 4}}},
            ])
            _write_jsonl(log_path, [
                _proxy_rec(seq=1, tag="pi-pp", prompt_tokens=100, completion_tokens=10, cached_tokens=0, reasoning_tokens=4),
                _proxy_rec(seq=2, tag="drift-pp", prompt_tokens=99, completion_tokens=10, cached_tokens=0, reasoning_tokens=4, model="other/model"),
            ])
            drift_report = reconcile_mod.reconcile_proxy_job(job, log_path)
            self.assertFalse(drift_report["ok"])
            drift_msgs = "\n".join(next(t for t in drift_report["trials"] if t["tag"] == "drift-pp")["mismatches"])
            self.assertIn("model mismatch", drift_msgs)
            self.assertIn("n_input_tokens: proxy=99 vs client=100", drift_msgs)

    def test_reconcile_ignores_unmetered_pi_error_stubs_on_failed_trial(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            job = root / "job"
            _write_json(job / "result.json", {"n_total_trials": 1})
            t_pi = _make_trial(job, "t-pi-err", agent="pi", tag="pi-err", n_in=0, n_cache=0, n_out=0)
            _write_jsonl(t_pi / "agent/pi/sessions/s1.jsonl", [
                {"type": "message", "message": {
                    "role": "assistant", "stopReason": "error", "errorMessage": "WorkBuddy: ECONNRESET (502)",
                    "usage": {"input": 0, "cacheRead": 0, "cacheWrite": 0, "output": 0, "totalTokens": 0},
                }},
                {"type": "message", "message": {
                    "role": "assistant", "stopReason": "error", "errorMessage": "WorkBuddy: ECONNRESET (502)",
                    "usage": {"input": 0, "cacheRead": 0, "cacheWrite": 0, "output": 0, "totalTokens": 0},
                }},
            ])
            log_path = root / "proxy.jsonl"
            _write_jsonl(log_path, [
                _proxy_rec(seq=1, tag="pi-err", prompt_tokens=0, completion_tokens=0, cached_tokens=None, reasoning_tokens=None, stream_done=False, has_error_payload=True),
                _proxy_rec(seq=2, tag="pi-err", prompt_tokens=0, completion_tokens=0, cached_tokens=None, reasoning_tokens=None, stream_done=False, has_error_payload=True),
            ])
            report = reconcile_mod.reconcile_proxy_job(job, log_path)
            self.assertFalse(report["ok"])
            tr = report["trials"][0]
            self.assertIsNone(tr["client_usage"])
            joined = "\n".join(tr["mismatches"])
            self.assertIn("2 failed/incomplete/no-usage proxy inference request(s)", joined)
            self.assertIn("no metered responses in client trace", joined)

    def test_reconcile_allows_clean_terminal_timeout_abort_and_post_timeout_unflushed(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            job = root / "job"
            _write_json(job / "result.json", {"n_total_trials": 2})

            # Trial 1: Cogent valid timeout with terminal in-flight ConnectionAbortedError.
            t_cog = _make_trial(job, "t-cog-to", agent="cogent", tag="cog-to", n_in=100, n_cache=50, n_out=10)
            res_cog = json.loads((t_cog / "result.json").read_text(encoding="utf-8"))
            res_cog["reward_valid"] = True
            res_cog["agent_result"]["metadata"] = {"cogentRunStatus": "timeout"}
            res_cog["agent_execution"] = {"started_at": "2026-12-27T10:00:00Z", "finished_at": "2026-12-27T10:30:00Z"}
            _write_json(t_cog / "result.json", res_cog)
            _write_jsonl(t_cog / "agent/cogent-evidence/transcripts/s1.jsonl", [
                {"type": "message", "message": {"role": "assistant", "responseId": "c1", "usage": {
                    "input": 50, "cacheRead": 50, "cacheWrite": 0, "output": 10, "reasoning": 4,
                }}},
            ])

            # Trial 2: Pi valid AgentTimeoutError where final proxy response finished 3s after kill.
            t_pi = _make_trial(job, "t-pi-to", agent="pi", tag="pi-to", n_in=200, n_cache=100, n_out=20)
            res_pi = json.loads((t_pi / "result.json").read_text(encoding="utf-8"))
            res_pi["reward_valid"] = True
            res_pi["exception_info"] = {"exception_type": "AgentTimeoutError"}
            res_pi["agent_execution"] = {"started_at": "2026-12-27T10:00:00Z", "finished_at": "2026-12-27T10:30:00Z"}
            _write_json(t_pi / "result.json", res_pi)
            _write_jsonl(t_pi / "agent/pi/sessions/s1.jsonl", [
                {"type": "message", "message": {"role": "assistant", "responseId": "p1", "usage": {
                    "input": 100, "cacheRead": 100, "cacheWrite": 0, "output": 20, "reasoning": 8,
                }}},
            ])

            log_path = root / "proxy.jsonl"
            _write_jsonl(log_path, [
                dict(_proxy_rec(seq=1, tag="cog-to", prompt_tokens=100, completion_tokens=10, cached_tokens=50, reasoning_tokens=4),
                     response_id="c1", timestamp="2026-12-27T10:28:00+00:00", total_ms=5000.0),
                dict(_proxy_rec(seq=2, tag="cog-to", prompt_tokens=0, completion_tokens=0, cached_tokens=None, reasoning_tokens=None,
                                stream_done=False, error="ConnectionAbortedError"),
                     timestamp="2026-12-27T10:29:00+00:00", total_ms=59000.0),
                dict(_proxy_rec(seq=3, tag="pi-to", prompt_tokens=200, completion_tokens=20, cached_tokens=100, reasoning_tokens=8),
                     response_id="p1", timestamp="2026-12-27T10:28:00+00:00", total_ms=5000.0),
                dict(_proxy_rec(seq=4, tag="pi-to", prompt_tokens=300, completion_tokens=30, cached_tokens=200, reasoning_tokens=12),
                     response_id="p2", timestamp="2026-12-27T10:29:10+00:00", total_ms=53000.0),
                dict(_proxy_rec(seq=5, tag="pi-to", prompt_tokens=310, completion_tokens=15, cached_tokens=200, reasoning_tokens=5),
                     response_id="p3", timestamp="2026-12-27T10:30:01+00:00", total_ms=4000.0),
            ])
            report = reconcile_mod.reconcile_proxy_job(job, log_path)
            self.assertTrue(report["ok"], report)
            by_ag = {t["agent"]: t for t in report["trials"]}
            self.assertEqual(by_ag["cogent"]["proxy_timeout_aborted"], 1)
            self.assertFalse(by_ag["cogent"]["usage_complete"])
            self.assertEqual(by_ag["pi"]["proxy_post_timeout_unflushed"], 2)
            self.assertEqual(by_ag["pi"]["proxy_post_timeout_usage"]["prompt_tokens"], 610)
            self.assertFalse(by_ag["pi"]["usage_complete"])

            # Upstream error payload even at timeout must still FAIL.
            _write_jsonl(log_path, [
                dict(_proxy_rec(seq=1, tag="cog-to", prompt_tokens=100, completion_tokens=10, cached_tokens=50, reasoning_tokens=4),
                     response_id="c1", timestamp="2026-12-27T10:28:00+00:00", total_ms=5000.0),
                dict(_proxy_rec(seq=2, tag="cog-to", prompt_tokens=0, completion_tokens=0, cached_tokens=None, reasoning_tokens=None,
                                stream_done=False, has_error_payload=True),
                     timestamp="2026-12-27T10:29:00+00:00", total_ms=59000.0),
                dict(_proxy_rec(seq=3, tag="pi-to", prompt_tokens=200, completion_tokens=20, cached_tokens=100, reasoning_tokens=8),
                     response_id="p1", timestamp="2026-12-27T10:28:00+00:00", total_ms=5000.0),
                dict(_proxy_rec(seq=4, tag="pi-to", prompt_tokens=300, completion_tokens=30, cached_tokens=200, reasoning_tokens=12),
                     response_id="p2", timestamp="2026-12-27T10:29:10+00:00", total_ms=53000.0),
            ])
            bad_report = reconcile_mod.reconcile_proxy_job(job, log_path)
            self.assertFalse(bad_report["ok"])

    def test_stop_proxy_drains_inflight_sse_and_reports_drain_timeout(self) -> None:
        started = threading.Event()
        release = threading.Event()

        class SlowUpstream(BaseHTTPRequestHandler):
            def log_message(self, format: str, *args) -> None:  # noqa: A002
                return

            def do_POST(self) -> None:  # noqa: N802
                _ = self.rfile.read(int(self.headers.get("Content-Length", "0")))
                self.send_response(200)
                self.send_header("Content-Type", "text/event-stream")
                self.end_headers()
                self.wfile.write(b'data: {"id":"slow_1","choices":[]}\n\n')
                self.wfile.flush()
                started.set()
                release.wait(timeout=5.0)
                try:
                    self.wfile.write(
                        b'data: {"id":"slow_1","choices":[],"usage":{"prompt_tokens":12,"completion_tokens":3,"total_tokens":15}}\n\n'
                        b"data: [DONE]\n\n"
                    )
                    self.wfile.flush()
                except OSError:
                    pass

        upstream = ThreadingHTTPServer(("127.0.0.1", 0), SlowUpstream)
        threading.Thread(target=upstream.serve_forever, daemon=True).start()
        try:
            with tempfile.TemporaryDirectory() as td:
                log_path = Path(td) / "drain.jsonl"
                proxy, _ = proxy_mod.start_proxy(
                    upstream_url=f"http://127.0.0.1:{upstream.server_address[1]}",
                    log_path=log_path,
                    listen_host="127.0.0.1",
                    listen_port=0,
                )
                resp_box: dict[str, bytes | Exception] = {}

                def do_req() -> None:
                    req = Request(
                        f"http://127.0.0.1:{proxy.server_address[1]}/tag/slow/v1/chat/completions",
                        data=json.dumps({"model": "workbuddy/deepseek-v4.1-flash", "stream": True, "messages": []}).encode("utf-8"),
                        headers={"Content-Type": "application/json"},
                        method="POST",
                    )
                    try:
                        with urlopen(req, timeout=10) as resp:
                            resp_box["body"] = resp.read()
                    except Exception as exc:
                        resp_box["err"] = exc

                req_thread = threading.Thread(target=do_req, daemon=True)
                req_thread.start()
                self.assertTrue(started.wait(timeout=5.0))

                # Short drain timeout must report the active in-flight request rather than claiming clean flush.
                remaining_early = proxy_mod.stop_proxy(proxy, drain_timeout=0.05)
                self.assertEqual(remaining_early, 1)
                self.assertEqual(log_path.read_text(encoding="utf-8"), "")

                # Releasing upstream allows the lingering request to finish and flush cleanly.
                release.set()
                self.assertEqual(proxy.wait_for_drain(timeout=5.0), 0)
                req_thread.join(timeout=5.0)
                self.assertNotIn("err", resp_box)
                rows = [json.loads(line) for line in log_path.read_text(encoding="utf-8").splitlines() if line.strip()]
                self.assertEqual(len(rows), 1)
                self.assertTrue(rows[0]["stream_done"])
                self.assertTrue(rows[0]["has_usage"])
                self.assertEqual(rows[0]["usage"]["prompt_tokens"], 12)
        finally:
            release.set()
            upstream.shutdown()
            upstream.server_close()

    def test_stop_proxy_waits_for_late_completion_automatically(self) -> None:
        started = threading.Event()
        release = threading.Event()

        class DelayedUpstream(BaseHTTPRequestHandler):
            def log_message(self, format: str, *args) -> None:  # noqa: A002
                return

            def do_POST(self) -> None:  # noqa: N802
                _ = self.rfile.read(int(self.headers.get("Content-Length", "0")))
                self.send_response(200)
                self.send_header("Content-Type", "text/event-stream")
                self.end_headers()
                self.wfile.write(b'data: {"id":"late_1","choices":[]}\n\n')
                self.wfile.flush()
                started.set()
                release.wait(timeout=5.0)
                self.wfile.write(
                    b'data: {"id":"late_1","choices":[],"usage":{"prompt_tokens":7,"completion_tokens":2,"total_tokens":9}}\n\n'
                    b"data: [DONE]\n\n"
                )
                self.wfile.flush()

        upstream = ThreadingHTTPServer(("127.0.0.1", 0), DelayedUpstream)
        threading.Thread(target=upstream.serve_forever, daemon=True).start()
        try:
            with tempfile.TemporaryDirectory() as td:
                log_path = Path(td) / "late.jsonl"
                proxy, _ = proxy_mod.start_proxy(
                    upstream_url=f"http://127.0.0.1:{upstream.server_address[1]}",
                    log_path=log_path,
                    listen_host="127.0.0.1",
                    listen_port=0,
                )
                req_thread = threading.Thread(
                    target=lambda: urlopen(
                        Request(
                            f"http://127.0.0.1:{proxy.server_address[1]}/tag/late/v1/chat/completions",
                            data=json.dumps({"model": "workbuddy/deepseek-v4.1-flash", "stream": True, "messages": []}).encode("utf-8"),
                            headers={"Content-Type": "application/json"},
                            method="POST",
                        ),
                        timeout=10,
                    ).read(),
                    daemon=True,
                )
                req_thread.start()
                self.assertTrue(started.wait(timeout=5.0))
                timer = threading.Timer(0.25, release.set)
                timer.start()
                try:
                    remaining = proxy_mod.stop_proxy(proxy, drain_timeout=5.0)
                finally:
                    timer.cancel()
                self.assertEqual(remaining, 0)
                req_thread.join(timeout=5.0)
                rows = [json.loads(line) for line in log_path.read_text(encoding="utf-8").splitlines() if line.strip()]
                self.assertEqual(len(rows), 1)
                self.assertTrue(rows[0]["stream_done"])
                self.assertEqual(rows[0]["usage"]["completion_tokens"], 2)
        finally:
            release.set()
            upstream.shutdown()
            upstream.server_close()


if __name__ == "__main__":
    unittest.main()
