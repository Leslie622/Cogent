"""固定模板摘要、严格变量与沙箱 Jinja 的 DOCX 套版；不执行模板任意 Python。"""
from __future__ import annotations
import argparse
import json
from pathlib import Path
from jinja2 import StrictUndefined
from jinja2.sandbox import SandboxedEnvironment
from docxtpl import DocxTemplate
from cogent_archive import validate_zip, atomic_zip_output
from patch import digest

def render_template(source, destination, context, expected_sha256):
    source, destination = Path(source), Path(destination)
    if source.resolve() == destination.resolve(): raise ValueError("TEMPLATE_SOURCE_READONLY")
    validate_zip(source)
    if digest(source) != expected_sha256: raise ValueError("TEMPLATE_REVISION_CONFLICT")
    # 仅 JSON 数据；外部对象/函数不得成为模板能力。递归预算防深层/巨量上下文。
    encoded = json.dumps(context, ensure_ascii=False, allow_nan=False)
    if len(encoded.encode("utf-8")) > 2_000_000: raise ValueError("TEMPLATE_CONTEXT_LIMIT")
    safe_context = json.loads(encoded)
    environment = SandboxedEnvironment(undefined=StrictUndefined, autoescape=True)
    environment.globals.clear()
    document = DocxTemplate(source)
    document.render(safe_context, jinja_env=environment, autoescape=True)
    with atomic_zip_output(destination) as temporary:
        document.save(temporary)
        if digest(source) != expected_sha256: raise ValueError("TEMPLATE_REVISION_CONFLICT")
    return {"status": "pass", "sha256": digest(destination), "sourceSha256": expected_sha256, "layout": "unverified"}

if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("source"); parser.add_argument("destination"); parser.add_argument("context"); parser.add_argument("--sha256", required=True)
    args = parser.parse_args()
    print(json.dumps(render_template(args.source, args.destination, json.loads(Path(args.context).read_text(encoding="utf-8")), args.sha256), ensure_ascii=False))
