"""Build pinned offline .nvm cache tarballs (+ .sha256 sidecars) for Harbor trials.

Builds inside a Debian 12 (GLIBC 2.36, x86_64) container so artifacts run cleanly on
Debian 12, Ubuntu 24.04, and Debian 13 task images without repeated public downloads.
"""

from __future__ import annotations

import argparse
import hashlib
import subprocess
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
CACHE_DIR = ROOT / "evals/runs/runtime-cache"
BASE_IMAGE = "harborframework/terminal-bench:production-planning-environment-c5889431f3076fed"
NVM_VERSION = "v0.40.2"

TARGETS = {
    "node24": {
        "filename": "node-24-nvm-linux-x64.tar.gz",
        "node_major": 24,
        "npm_spec": "",
        "verify": 'echo "NODE=$(node -v)"',
    },
    "pi-1.5.2": {
        "filename": "pi-1.5.2-nvm-linux-x64.tar.gz",
        "node_major": 22,
        "npm_spec": "--ignore-scripts --no-audit --no-fund @earendil-works/pi-coding-agent@1.5.2",
        "verify": 'echo "NODE=$(node -v) PI=$(pi --version)"',
    },
    "dsh-0.3.0-rc.4": {
        "filename": "dsh-0.3.0-rc.4-nvm-linux-x64.tar.gz",
        "node_major": 24,
        "npm_spec": "--no-audit --no-fund @deepseek-ai/dsh@0.3.0-rc.4",
        "verify": 'echo "NODE=$(node -v) DSH=$(dsh --version)"',
    },
}


def build_target(name: str, *, force: bool = False) -> Path:
    spec = TARGETS[name]
    CACHE_DIR.mkdir(parents=True, exist_ok=True)
    out_file = CACHE_DIR / spec["filename"]
    sha_file = out_file.with_suffix(out_file.suffix + ".sha256")
    if out_file.exists() and sha_file.exists() and not force:
        print(f"Skipping {name}: already exists at {out_file}")
        return out_file

    npm_line = f"npm install -g {spec['npm_spec']}\n" if spec["npm_spec"] else ""
    script = (
        "set -euo pipefail\n"
        "apt-get update -qq && apt-get install -y -qq --no-install-recommends curl ca-certificates tar gzip xz-utils >/dev/null\n"
        f"curl --http1.1 --retry 5 --retry-delay 2 --retry-all-errors -fsSL https://raw.githubusercontent.com/nvm-sh/nvm/{NVM_VERSION}/install.sh | env -u NODE_VERSION bash\n"
        'export NVM_DIR="$HOME/.nvm"\n'
        '. "$NVM_DIR/nvm.sh"\n'
        f"nvm install {spec['node_major']}\n"
        f"nvm alias default {spec['node_major']}\n"
        f"{npm_line}"
        f"{spec['verify']}\n"
        "nvm cache clear || true\n"
        "npm cache clean --force || true\n"
        'rm -rf "$NVM_DIR/.cache"\n'
        f'tar -C "$HOME" -czf "/out/{spec["filename"]}.tmp" .nvm\n'
        f'mv "/out/{spec["filename"]}.tmp" "/out/{spec["filename"]}"\n'
        f'chmod 644 "/out/{spec["filename"]}"\n'
    )
    print(f"=== Building {name} -> {out_file.name} ===", flush=True)
    proc = subprocess.run(
        ["docker", "run", "--rm", "-i", "-v", f"{CACHE_DIR}:/out", BASE_IMAGE, "bash", "-s"],
        input=script.encode("utf-8"),
        check=False,
    )
    if proc.returncode != 0:
        tmp = CACHE_DIR / f"{spec['filename']}.tmp"
        tmp.unlink(missing_ok=True)
        raise SystemExit(f"Build failed for {name} (rc={proc.returncode})")

    with out_file.open("rb") as stream:
        digest = hashlib.file_digest(stream, "sha256").hexdigest().lower()
    sha_file.write_text(f"{digest}  {spec['filename']}\n", encoding="utf-8")
    print(f"Built {out_file.name} ({out_file.stat().st_size:,} bytes, sha256={digest})", flush=True)
    return out_file


def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument("targets", nargs="+", choices=sorted(TARGETS))
    ap.add_argument("--force", action="store_true")
    args = ap.parse_args()
    for name in args.targets:
        build_target(name, force=args.force)


if __name__ == "__main__":
    main()
