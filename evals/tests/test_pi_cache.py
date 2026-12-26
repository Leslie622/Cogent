"""Unit tests for PiEvalAgent offline .nvm cache verification."""

from __future__ import annotations

import hashlib
import os
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from evals.harbor.pi_agent import PiEvalAgent


class PiEvalCacheTests(unittest.TestCase):
    def _make_agent(self, version: str = "1.5.2") -> PiEvalAgent:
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
            agent = self._make_agent("1.5.2")

            with patch.dict(os.environ, {"PI_EVAL_CACHE_DIR": str(cache)}, clear=False):
                # Missing sidecar -> treated as cache miss (falls back safely).
                self.assertIsNone(agent._cached_nvm_tarball())

                # Wrong digest -> fails fast instead of unpacking corrupt/tampered archive.
                sha_file.write_text("0" * 64 + "  pi-1.5.2-nvm-linux-x64.tar.gz\n", encoding="utf-8")
                with self.assertRaisesRegex(ValueError, "SHA256 mismatch"):
                    agent._cached_nvm_tarball()

                # Matching digest -> returns tarball path.
                digest = hashlib.sha256(b"fake-tar-bytes").hexdigest()
                sha_file.write_text(f"{digest}  pi-1.5.2-nvm-linux-x64.tar.gz\n", encoding="utf-8")
                self.assertEqual(agent._cached_nvm_tarball(), tar)

                # Explicit opt-out bypasses cache even when valid.
                with patch.dict(os.environ, {"PI_EVAL_DISABLE_CACHE": "1"}, clear=False):
                    self.assertIsNone(agent._cached_nvm_tarball())

                # Unpinned "latest" never uses a version-pinned cache archive.
                latest_agent = self._make_agent("latest")
                self.assertIsNone(latest_agent._cached_nvm_tarball())


if __name__ == "__main__":
    unittest.main()
