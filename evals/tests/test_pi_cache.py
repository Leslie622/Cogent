"""Unit tests for shared offline .nvm cache verification and Pi/DSH/Cogent wrappers."""

from __future__ import annotations

import asyncio
import hashlib
import json
import os
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock, patch

from evals.harbor.cogent_agent import CogentAgent
from evals.harbor.dsh_agent import DeepSeekHarnessEvalAgent
from evals.harbor.offline_nvm_cache import install_cached_nvm, resolve_cached_tarball
from evals.harbor.pi_agent import PiEvalAgent
from harbor.agents.installed.base import ApiConnectionClosedError
from harbor.agents.installed.pi import Pi
from harbor.models.agent.context import AgentContext


class OfflineNvmCacheTests(unittest.TestCase):
    def _make_pi(self, version: str = "1.5.2") -> PiEvalAgent:
        return PiEvalAgent(
            logs_dir=Path(tempfile.gettempdir()),
            model_name="openai/workbuddy/deepseek-v4.1-flash",
            version=version,
        )

    def test_cached_tarball_requires_matching_sha256_and_honors_disable_flag(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            cache = Path(td)
            tar = cache / "pi-1.5.2-nvm-linux-x64.tar.gz"
            tar.write_bytes(b"fake-tar-bytes")
            sha_file = cache / "pi-1.5.2-nvm-linux-x64.tar.gz.sha256"
            agent = self._make_pi("1.5.2")

            with patch.dict(os.environ, {"PI_EVAL_CACHE_DIR": str(cache)}, clear=False):
                self.assertIsNone(agent._cached_nvm_tarball())

                sha_file.write_text("0" * 64 + "  pi-1.5.2-nvm-linux-x64.tar.gz\n", encoding="utf-8")
                with self.assertRaisesRegex(ValueError, "SHA256 mismatch"):
                    agent._cached_nvm_tarball()

                digest = hashlib.sha256(b"fake-tar-bytes").hexdigest()
                sha_file.write_text(f"{digest}  pi-1.5.2-nvm-linux-x64.tar.gz\n", encoding="utf-8")
                self.assertEqual(agent._cached_nvm_tarball(), tar)

                with patch.dict(os.environ, {"PI_EVAL_DISABLE_CACHE": "1"}, clear=False):
                    self.assertIsNone(agent._cached_nvm_tarball())

                with patch.dict(os.environ, {"EVAL_DISABLE_OFFLINE_CACHE": "1"}, clear=False):
                    self.assertIsNone(resolve_cached_tarball(tar.name))

                self.assertIsNone(self._make_pi("latest")._cached_nvm_tarball())

    def test_install_cached_nvm_skips_incompatible_and_handles_non_root_chown(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            tar = Path(td) / "dummy.tar.gz"
            tar.write_bytes(b"tar")

            # Incompatible musl container -> returns False cleanly without uploading.
            env_musl = SimpleNamespace(upload_file=AsyncMock(), exec=AsyncMock())
            ag_musl = SimpleNamespace(
                exec_as_agent=AsyncMock(return_value=SimpleNamespace(stdout="ARCH=x86_64\nLIBC=MUSL\nTAR=OK\nHOME=/root\nUID=0\nGID=0\n")),
            )
            self.assertFalse(asyncio.run(install_cached_nvm(ag_musl, env_musl, tar, remote_tmp_name="x.tgz")))
            env_musl.upload_file.assert_not_called()

            # Non-root glibc x86_64 container -> uploads, chowns to 65534:65534, checks exact version.
            env_ok = SimpleNamespace(
                upload_file=AsyncMock(),
                exec=AsyncMock(return_value=SimpleNamespace(return_code=0, stdout="", stderr="")),
            )
            ag_ok = SimpleNamespace(
                exec_as_agent=AsyncMock(side_effect=[
                    SimpleNamespace(stdout="ARCH=x86_64\nLIBC=GLIBC\nTAR=OK\nHOME=/tmp\nUID=65534\nGID=65534\n"),
                    SimpleNamespace(return_code=0, stdout="1.5.2\n", stderr=""),
                ]),
                parse_version=lambda s: s.strip(),
            )
            self.assertTrue(asyncio.run(install_cached_nvm(
                ag_ok, env_ok, tar, remote_tmp_name="pi.tgz", verify_cmd="pi --version", expected_version="1.5.2",
            )))
            env_ok.upload_file.assert_awaited_once()
            unpack_cmd = env_ok.exec.call_args.kwargs["command"]
            self.assertIn("chown -R 65534:65534 /tmp/.nvm", unpack_cmd)

    def test_dsh_wrapper_preserves_canonical_agent_name(self) -> None:
        self.assertEqual(DeepSeekHarnessEvalAgent.name(), "deepseek-harness")

    def test_pi_eval_agent_raises_on_silent_stream_error_and_clears_zero_tokens(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            logs_dir = Path(td)
            sdir = logs_dir / "pi" / "sessions"
            sdir.mkdir(parents=True)
            err_msg = "WorkBuddy: ECONNRESET: The socket connection was closed unexpectedly (502: you can retry)"
            (sdir / "s1.jsonl").write_text(
                "\n".join(json.dumps(x) for x in [
                    {"type": "session", "id": "sess-1", "cwd": "/app"},
                    {"type": "message", "id": "u1", "message": {"role": "user", "content": [{"type": "text", "text": "hi"}]}},
                    {"type": "message", "id": "a1", "parentId": "u1", "message": {
                        "role": "assistant", "content": [], "stopReason": "error", "errorMessage": err_msg,
                        "usage": {"input": 0, "output": 0, "cacheRead": 0, "cacheWrite": 0, "totalTokens": 0},
                    }},
                ]) + "\n",
                encoding="utf-8",
            )
            (logs_dir / "pi.txt").write_text(
                "\n".join(json.dumps(x) for x in [
                    {"type": "message_end", "message": {"role": "assistant", "stopReason": "error", "errorMessage": err_msg}},
                    {"type": "auto_retry_end", "success": False, "attempt": 3, "finalError": err_msg},
                    {"type": "agent_settled", "aborted": False},
                ]) + "\n",
                encoding="utf-8",
            )

            agent = PiEvalAgent(logs_dir=logs_dir, model_name="openai/workbuddy/deepseek-v4.1-flash", version="1.5.2")
            ctx = AgentContext()
            with patch.object(Pi, "run", new=AsyncMock(return_value=None)):
                with self.assertRaisesRegex(ApiConnectionClosedError, "ECONNRESET"):
                    asyncio.run(agent.run("hi", SimpleNamespace(), ctx))

            agent.populate_context_post_run(ctx)
            self.assertIsNone(ctx.n_input_tokens)
            self.assertIsNone(ctx.n_cache_tokens)
            self.assertIsNone(ctx.n_output_tokens)
            self.assertIsNone(ctx.cost_usd)

            # Once a later retry succeeds, run() must NOT raise and populate_context_post_run() keeps tokens.
            (sdir / "s1.jsonl").write_text(
                "\n".join(json.dumps(x) for x in [
                    {"type": "session", "id": "sess-1", "cwd": "/app"},
                    {"type": "message", "id": "u1", "message": {"role": "user", "content": [{"type": "text", "text": "hi"}]}},
                    {"type": "message", "id": "a1", "parentId": "u1", "message": {
                        "role": "assistant", "content": [], "stopReason": "error", "errorMessage": err_msg,
                        "usage": {"input": 0, "output": 0, "cacheRead": 0, "cacheWrite": 0, "totalTokens": 0},
                    }},
                    {"type": "message", "id": "a2", "parentId": "a1", "message": {
                        "role": "assistant", "content": [{"type": "text", "text": "done"}], "stopReason": "stop",
                        "usage": {"input": 40, "output": 5, "cacheRead": 10, "cacheWrite": 0, "reasoning": 3, "totalTokens": 55},
                    }},
                ]) + "\n",
                encoding="utf-8",
            )
            (logs_dir / "pi.txt").write_text(
                "\n".join(json.dumps(x) for x in [
                    {"type": "message_end", "message": {"role": "assistant", "stopReason": "error", "errorMessage": err_msg}},
                    {"type": "auto_retry_end", "success": True, "attempt": 1},
                    {"type": "message_end", "message": {"role": "assistant", "stopReason": "stop"}},
                ]) + "\n",
                encoding="utf-8",
            )
            ctx_ok = AgentContext()
            with patch.object(Pi, "run", new=AsyncMock(return_value=None)):
                asyncio.run(agent.run("hi", SimpleNamespace(), ctx_ok))
            agent.populate_context_post_run(ctx_ok)
            self.assertEqual(ctx_ok.n_input_tokens, 50)
            self.assertEqual(ctx_ok.n_cache_tokens, 10)
            self.assertEqual(ctx_ok.n_output_tokens, 5)

    def test_cogent_agent_partial_reasoning_and_empty_events_stay_none(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            logs_dir = Path(td)
            agent = CogentAgent(logs_dir=logs_dir, model_name="openai/workbuddy/deepseek-v4.1-flash")

            ev_empty = logs_dir / "empty.json"
            ev_empty.write_text(json.dumps({"runStatus": "driver_error", "billingEvents": []}), encoding="utf-8")
            ctx_empty = AgentContext()
            agent._apply_evidence_to_context(ctx_empty, ev_empty)
            self.assertIsNone(ctx_empty.n_input_tokens)
            self.assertIsNone(ctx_empty.n_cache_tokens)
            self.assertIsNone(ctx_empty.n_output_tokens)
            self.assertIsNone(ctx_empty.metadata["cogentReasoningTokens"])

            ev_partial = logs_dir / "partial.json"
            ev_partial.write_text(
                json.dumps({
                    "runStatus": "completed",
                    "billingEvents": [
                        {"inputTokens": 100, "cacheReadTokens": 0, "cacheWriteTokens": 0, "outputTokens": 10, "reasoningTokens": 4, "pricingStatus": "unknown"},
                        {"inputTokens": 50, "cacheReadTokens": 50, "cacheWriteTokens": 0, "outputTokens": 5, "pricingStatus": "unknown"},
                    ],
                }),
                encoding="utf-8",
            )
            ctx_partial = AgentContext()
            agent._apply_evidence_to_context(ctx_partial, ev_partial)
            self.assertEqual(ctx_partial.n_input_tokens, 200)
            self.assertIsNone(ctx_partial.metadata["cogentReasoningTokens"])


if __name__ == "__main__":
    unittest.main()
