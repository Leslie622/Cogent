"""POSIX 专用入口：常态只读直跑随包 Python 核心，仅在用户隔离区已存在或 pip 写安装时懒初始化 overlay venv。"""
import fcntl
import os
from pathlib import Path
import shutil
import subprocess
import sys

STRIPPED_PIP_VARS = (
    "PYTHONHOME",
    "PIP_TARGET",
    "PIP_PREFIX",
    "PIP_USER",
    "PIP_ISOLATED",
    "PIP_REQUIRE_VIRTUALENV",
    "PIP_BREAK_SYSTEM_PACKAGES",
    "PIP_NO_INDEX",
    "PIP_FIND_LINKS",
    "PIP_CONFIG_FILE",
    "PIP_CONSTRAINT",
)


def build_python_env(root: Path) -> dict[str, str]:
    env = os.environ.copy()
    for key in STRIPPED_PIP_VARS:
        env.pop(key, None)
    # POSIX 下 os.devnull 为 /dev/null，pip/_internal/configuration.py:257 精确匹配后跳过全部 GLOBAL/USER/SITE 配置。
    env.update(
        PYTHONNOUSERSITE="1",
        PYTHONUTF8="1",
        PYTHONDONTWRITEBYTECODE="1",
        PIP_CONFIG_FILE=os.devnull,
        PIP_CONSTRAINT=(root / "constraints.txt").as_uri(),
    )
    fonts = root / "fonts"
    if not env.get("COGENT_OFFICE_FONTS_DIR") and fonts.is_dir():
        env["COGENT_OFFICE_FONTS_DIR"] = str(fonts)
    return env


def needs_overlay_write(argv: list[str]) -> bool:
    for idx, arg in enumerate(argv):
        if arg in ("--", "-c"):
            return False
        mod = None
        next_idx = idx + 1
        if arg == "-m" and idx + 1 < len(argv):
            mod = argv[idx + 1]
            next_idx = idx + 2
        elif arg.startswith("-m") and len(arg) > 2:
            mod = arg[2:]
            next_idx = idx + 1
        if mod is not None:
            if mod.lower() != "pip":
                return False
            for sub in argv[next_idx:]:
                if sub.startswith("-"):
                    continue
                return sub.lower() in ("install", "uninstall")
            return False
        if not arg.startswith("-"):
            return False
    return False


def resolve_overlay_path(lock_id: str) -> Path:
    from_env = os.environ.get("COGENT_PYTHON_OVERLAY", "").strip()
    if from_env:
        return Path(from_env).resolve()
    return (Path.home() / ".cogent" / "runtime-overlay" / lock_id).resolve()


def clean_stale_venv_anchors(overlay: Path) -> None:
    cfg = overlay / "pyvenv.cfg"
    if cfg.exists() or cfg.is_symlink():
        cfg.unlink()
    bin_dir = overlay / "bin"
    if bin_dir.is_dir():
        # Python venv --upgrade 在 POSIX 下不会覆写既有的 broken symlink，先删除旧解释器入口。
        for entry in bin_dir.iterdir():
            if entry.name.startswith("python") and (entry.is_symlink() or entry.is_file()):
                entry.unlink()


def ensure_overlay(root: Path, core: Path, lock_id: str, overlay: Path, env: dict[str, str]) -> Path:
    identity = f"{core}\n{lock_id}"
    overlay.parent.mkdir(parents=True, exist_ok=True)
    with open(str(overlay) + ".lock", "w", encoding="utf-8") as gate:
        fcntl.flock(gate, fcntl.LOCK_EX)
        marker = overlay / ".cogent-core"
        if marker.exists():
            raw = marker.read_text(encoding="utf-8")
            if raw != identity:
                lines = raw.splitlines()
                saved_lock_id = lines[1].strip() if len(lines) >= 2 else ""
                if saved_lock_id != lock_id:
                    raise RuntimeError("Overlay belongs to another toolchain version (lockId mismatch)")
                relocated = False
                try:
                    clean_stale_venv_anchors(overlay)
                    res = subprocess.run(
                        [str(core), "-m", "venv", "--system-site-packages", "--without-pip", "--upgrade", str(overlay)],
                        env=env,
                        check=False,
                    )
                    cfg = overlay / "pyvenv.cfg"
                    if res.returncode == 0 and cfg.exists() and "include-system-site-packages = true" in cfg.read_text(encoding="utf-8"):
                        marker.write_text(identity, encoding="utf-8")
                        relocated = True
                except OSError:
                    relocated = False
                if not relocated:
                    if overlay.exists():
                        shutil.rmtree(overlay)
                    subprocess.run(
                        [str(core), "-m", "venv", "--system-site-packages", "--without-pip", str(overlay)],
                        env=env,
                        check=True,
                    )
                    marker.write_text(identity, encoding="utf-8")
        else:
            if overlay.exists():
                shutil.rmtree(overlay)
            subprocess.run(
                [str(core), "-m", "venv", "--system-site-packages", "--without-pip", str(overlay)],
                env=env,
                check=True,
            )
            marker.write_text(identity, encoding="utf-8")
        cfg = overlay / "pyvenv.cfg"
        if not cfg.exists() or "include-system-site-packages = true" not in cfg.read_text(encoding="utf-8"):
            raise RuntimeError("Invalid Python overlay configuration")
    return overlay / "bin" / "python"


def main() -> None:
    root = Path(__file__).resolve().parent
    core = root / "python" / "bin" / "python3"
    lock_id = (root / "lock-id").read_text(encoding="utf-8").strip()
    env = build_python_env(root)
    overlay = resolve_overlay_path(lock_id)
    overlay_present = (overlay / ".cogent-core").exists() or (overlay / "pyvenv.cfg").exists()
    if overlay_present or needs_overlay_write(sys.argv[1:]):
        target = str(ensure_overlay(root, core, lock_id, overlay, env))
    else:
        target = str(core)
    os.execve(target, [target, *sys.argv[1:]], env)


if __name__ == "__main__":
    main()
