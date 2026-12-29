"""在临时仓库中验证评测运行包的构建输入与 Git 来源。"""

from __future__ import annotations

import json
import subprocess
import tempfile
import unittest
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parents[2]
SCRIPT_URL = (REPO_ROOT / "evals" / "scripts" / "build-cogent-linux-bundle.mjs").as_uri()


def _git(cwd: Path, *args: str) -> None:
    subprocess.check_call(["git", *args], cwd=cwd, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)


def _run_provenance(repo: Path, *, allow_dirty: bool) -> subprocess.CompletedProcess[str]:
    code = (
        f"import {{ collectBuildProvenance }} from {json.dumps(SCRIPT_URL)};"
        f"const p = collectBuildProvenance({json.dumps(str(repo))}, {{ allowDirty: {'true' if allow_dirty else 'false'} }});"
        "console.log(JSON.stringify(p));"
    )
    return subprocess.run(
        ["node", "--input-type=module", "-e", code],
        capture_output=True,
        text=True,
        encoding="utf-8",
        check=False,
    )


class BundleProvenanceTests(unittest.TestCase):
    def _init_repo(self, root: Path) -> None:
        _git(root, "init", "-b", "main")
        _git(root, "config", "user.email", "test@example.com")
        _git(root, "config", "user.name", "Tester")
        (root / "src").mkdir(parents=True)
        (root / "evals" / "src").mkdir(parents=True)
        (root / "out" / "main").mkdir(parents=True)
        (root / "evals" / "dist").mkdir(parents=True)
        (root / "docs").mkdir(parents=True)
        (root / "src" / "host.ts").write_text("export const v = 1;\n", encoding="utf-8")
        (root / "evals" / "src" / "cogent-runner.ts").write_text("export const r = 1;\n", encoding="utf-8")
        (root / "package.json").write_text('{"name":"demo","version":"0.1.0"}\n', encoding="utf-8")
        (root / "out" / "main" / "host.js").write_text("console.log('host');\n", encoding="utf-8")
        (root / "evals" / "dist" / "cogent-runner.js").write_text("console.log('runner');\n", encoding="utf-8")
        (root / "docs" / "note.md").write_text("# note\n", encoding="utf-8")
        _git(root, "add", "--", "src/host.ts", "evals/src/cogent-runner.ts", "package.json",
             "out/main/host.js", "evals/dist/cogent-runner.js", "docs/note.md")
        _git(root, "commit", "-m", "init")

    def test_clean_and_unrelated_doc_dirty_are_reproducible(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            repo = Path(td)
            self._init_repo(repo)
            clean = _run_provenance(repo, allow_dirty=False)
            self.assertEqual(clean.returncode, 0, clean.stderr)
            prov = json.loads(clean.stdout)
            self.assertFalse(prov["repoDirty"])
            self.assertFalse(prov["gitDirty"])
            self.assertTrue(prov["reproducibleFromGitSha"])
            self.assertIsNone(prov["gitDiffSha256"])
            self.assertEqual(len(prov["gitSha"]), 12)
            self.assertEqual(len(prov["gitShaFull"]), 40)
            self.assertIn("out/main/host.js", prov["artifacts"])
            self.assertIn("evals/dist/cogent-runner.js", prov["artifacts"])

            # 文档不参与打包。
            (repo / "docs" / "note.md").write_text("# changed\n", encoding="utf-8")
            doc_dirty = _run_provenance(repo, allow_dirty=False)
            self.assertEqual(doc_dirty.returncode, 0, doc_dirty.stderr)
            prov2 = json.loads(doc_dirty.stdout)
            self.assertTrue(prov2["repoDirty"])
            self.assertFalse(prov2["gitDirty"])
            self.assertTrue(prov2["reproducibleFromGitSha"])

    def test_dirty_build_input_rejected_by_default_and_hashed_with_allow_dirty(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            repo = Path(td)
            self._init_repo(repo)
            (repo / "evals" / "src" / "cogent-runner.ts").write_text("export const r = 2;\n", encoding="utf-8")

            rejected = _run_provenance(repo, allow_dirty=False)
            self.assertNotEqual(rejected.returncode, 0)
            self.assertIn("--allow-dirty", rejected.stderr)

            allowed = _run_provenance(repo, allow_dirty=True)
            self.assertEqual(allowed.returncode, 0, allowed.stderr)
            prov = json.loads(allowed.stdout)
            self.assertTrue(prov["gitDirty"])
            self.assertFalse(prov["reproducibleFromGitSha"])
            self.assertEqual(len(prov["gitDiffSha256"]), 64)
            self.assertTrue(any("cogent-runner.ts" in item for item in prov["dirtyBuildInputs"]))

            # 未跟踪的输入也参与摘要。
            (repo / "src" / "extra.ts").write_text("export const x = 3;\n", encoding="utf-8")
            allowed2 = _run_provenance(repo, allow_dirty=True)
            self.assertEqual(allowed2.returncode, 0, allowed2.stderr)
            prov2 = json.loads(allowed2.stdout)
            self.assertNotEqual(prov["gitDiffSha256"], prov2["gitDiffSha256"])
            self.assertTrue(any("src/extra.ts" in item for item in prov2["dirtyBuildInputs"]))

    def test_deleted_input_and_packaging_logic_are_tracked(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            repo = Path(td)
            self._init_repo(repo)
            (repo / "package.json").unlink()
            self.assertIn(" D package.json", _run_provenance(repo, allow_dirty=False).stderr)
            for path in ("scripts/build/plugin.ts", "evals/scripts/build-cogent-linux-bundle.mjs"):
                (repo / path).parent.mkdir(parents=True)
                (repo / path).write_text("export {}\n", encoding="utf-8")
            allowed = _run_provenance(repo, allow_dirty=True)
            self.assertEqual(allowed.returncode, 0, allowed.stderr)
            self.assertCountEqual(json.loads(allowed.stdout)["dirtyBuildInputs"], [
                " D package.json", "?? scripts/build/plugin.ts", "?? evals/scripts/build-cogent-linux-bundle.mjs",
            ])

    def test_missing_git_revision_cannot_produce_a_manifest(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            _git(Path(td), "init", "-b", "main")
            self.assertNotEqual(_run_provenance(Path(td), allow_dirty=True).returncode, 0)


if __name__ == "__main__":
    unittest.main()
