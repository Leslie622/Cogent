"""Unit tests for shared offline .nvm cache verification and Pi/DSH/Cogent wrappers."""

from __future__ import annotations

import asyncio
import hashlib
import os
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock, patch

from evals.harbor.dsh_agent import DeepSeekHarnessEvalAgent
from evals.harbor.offline_nvm_cache import install_cached_nvm, resolve_cached_tarball
from evals.harbor.pi_agent import PiEvalAgent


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


if __name__ == "__main__":
    unittest.main()
