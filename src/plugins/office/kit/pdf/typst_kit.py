"""随包 Typst 编译入口：固定输入身份、保留原稿、传播失败，不把编译成功当视觉通过。"""
from __future__ import annotations
import argparse
import hashlib
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import re
import tempfile
sys.path.insert(0, str(Path(__file__).resolve().parent.parent / "shared"))
from font_roles import resolve_font_role

def digest(path):
    value = hashlib.sha256()
    with open(path, "rb") as stream:
        for chunk in iter(lambda: stream.read(65536), b""): value.update(chunk)
    return value.hexdigest()

def compile_pdf(source, destination, *, expected_sha256=None, timeout=120):
    source, destination = Path(source), Path(destination)
    if source.suffix.lower() != ".typ" or destination.suffix.lower() != ".pdf" or source.resolve() == destination.resolve(): raise ValueError("TYPST_PATH_INVALID")
    if not source.is_file() or source.stat().st_size > 10 * 1024 * 1024: raise ValueError("TYPST_SOURCE_LIMIT")
    before = digest(source)
    # 尽早验证默认角色存在且真实family匹配；完整任务依赖仍由Host固定。
    font = resolve_font_role("bodySans")
    if expected_sha256 is not None and before != expected_sha256: raise ValueError("TYPST_REVISION_CONFLICT")
    cli = os.environ.get("COGENT_OFFICE") or shutil.which("cogent-office")
    if not cli: raise FileNotFoundError("COGENT_OFFICE_REQUIRED")
    content = source.read_text(encoding="utf-8")
    macro = Path(__file__).with_name("report.typ")
    dependencies = []
    pattern = r'(?m)^\s*#import\s+"report\.typ"\s*:\s*report\s*,\s*data-table\s*$'
    if re.search(pattern, content):
        content = re.sub(pattern, lambda _: macro.read_text(encoding="utf-8"), content)
        dependencies.append({"name": "report.typ", "sha256": digest(macro)})
    with tempfile.TemporaryDirectory(prefix="cogent-typst-kit-") as temporary:
        # Host只收自包含字节；允许宏在本地显式展开，不转授任意用户文件/目录。
        composed = Path(temporary) / "main.typ"
        composed.write_text(content, encoding="utf-8")
        process = subprocess.run([cli, "compile", str(composed), "--output", str(destination.resolve()), "--timeout", str(int(timeout * 1000))], capture_output=True, text=True, encoding="utf-8", errors="replace", timeout=timeout + 15, shell=False)
    if process.returncode != 0: raise RuntimeError(f"TYPST_COMPILE_FAILED: {(process.stderr or process.stdout)[-4000:]}")
    if not destination.is_file() or destination.read_bytes()[:5] != b"%PDF-": raise RuntimeError("TYPST_OUTPUT_MISSING_OR_INVALID")
    if digest(source) != before: raise ValueError("TYPST_SOURCE_CHANGED")
    return {"status": "pass", "sourceSha256": before, "dependencies": dependencies, "sha256": digest(destination), "font": font, "output": str(destination), "visual": "unverified"}

if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("source"); parser.add_argument("destination"); parser.add_argument("--sha256"); parser.add_argument("--timeout", type=int, default=120)
    args = parser.parse_args()
    print(json.dumps(compile_pdf(args.source, args.destination, expected_sha256=args.sha256, timeout=args.timeout), ensure_ascii=False))
