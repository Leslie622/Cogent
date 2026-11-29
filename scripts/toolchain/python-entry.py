"""POSIX 专用入口：在最终版本目录创建附加 venv，核心与显式 PYTHONPATH 保持独立。"""
import fcntl
import os
from pathlib import Path
import subprocess
import sys

root = Path(__file__).resolve().parent
core = root / "python/bin/python3"
overlay = Path(os.environ.get("COGENT_PYTHON_OVERLAY", root / "overlay")).resolve()
env = os.environ.copy()
for key in ("PYTHONHOME", "PIP_TARGET", "PIP_PREFIX", "PIP_USER"):
    env.pop(key, None)
env.update(PYTHONNOUSERSITE="1", PYTHONUTF8="1", PYTHONDONTWRITEBYTECODE="1", PIP_CONSTRAINT=(root / "constraints.txt").as_uri())
identity = str(core) + "\n" + (root / "lock-id").read_text().strip()
overlay.parent.mkdir(parents=True, exist_ok=True)
with open(str(overlay) + ".lock", "w") as gate:
    fcntl.flock(gate, fcntl.LOCK_EX)
    marker = overlay / ".cogent-core"
    if marker.exists() and marker.read_text() != identity:
        raise RuntimeError("Overlay belongs to another core/path; create a new version overlay")
    if not marker.exists():
        subprocess.run([str(core), "-m", "venv", "--system-site-packages", "--without-pip", str(overlay)], env=env, check=True)
        marker.write_text(identity)
    if "include-system-site-packages = true" not in (overlay / "pyvenv.cfg").read_text():
        raise RuntimeError("Invalid Python overlay configuration")
target = str(overlay / "bin/python")
os.execve(target, [target, *sys.argv[1:]], env)
