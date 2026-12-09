"""Python/ReportLab 与 Node/Typst 共用字体角色清单；返回字节摘要和实际family。"""
from __future__ import annotations
import hashlib
import json
import os
import base64
from pathlib import Path
from fontTools.ttLib import TTFont

_local_roles = Path(__file__).with_name("font-roles.json")
_shared_roles = Path(__file__).resolve().parents[4] / "shared" / "office-font-roles.json"
MANIFEST = json.loads((_local_roles if _local_roles.is_file() else _shared_roles).read_text(encoding="utf-8"))

def resolve_font_role(role, *, fonts_dir=None, weight="regular", text=""):
    fonts_dir = fonts_dir or os.environ.get("COGENT_OFFICE_FONTS_DIR")
    if not fonts_dir: raise ValueError("BUNDLED_FONT_DIRECTORY_REQUIRED")
    selected = MANIFEST["aliases"].get(role, role)
    definition = MANIFEST["roles"].get(selected)
    if not definition or weight not in definition: raise ValueError("FONT_ROLE_OR_WEIGHT_UNSUPPORTED")
    path = Path(fonts_dir) / definition[weight]
    with TTFont(path) as font:
        names = font["name"]
        family = names.getBestFamilyName()
        if family != definition["family"]: raise ValueError(f"FONT_FAMILY_MISMATCH: {family}/{definition['family']}")
        cmap = font.getBestCmap()
        missing = sorted({character for character in text if not character.isspace() and ord(character) not in cmap})
        if missing: raise ValueError(f"FONT_MISSING_GLYPHS: {''.join(missing)}")
    return {"role": selected, "requested": role, "family": family, "path": str(path), "sha256": hashlib.sha256(path.read_bytes()).hexdigest(), "missingGlyphs": missing}

def register_reportlab_role(role, **options):
    from reportlab.pdfbase import pdfmetrics
    from reportlab.pdfbase.ttfonts import TTFont as ReportlabFont
    identity = resolve_font_role(role, **options)
    alias = "Cogent_" + identity["sha256"][:20]
    if alias not in pdfmetrics.getRegisteredFontNames(): pdfmetrics.registerFont(ReportlabFont(alias, identity["path"]))
    return {**identity, "reportlabName": alias}

def html_font_faces(roles, **options):
    if not isinstance(roles, list) or not 1 <= len(roles) <= 8: raise ValueError("HTML_FONT_ROLES_REQUIRED")
    faces, identities = [], []
    for role in dict.fromkeys(roles):
        identity = resolve_font_role(role, **options)
        encoded = base64.b64encode(Path(identity["path"]).read_bytes()).decode("ascii")
        style = "italic" if options.get("weight") == "italic" else "normal"
        weight = 700 if options.get("weight") == "bold" else 400
        faces.append("@font-face{font-family:" + json.dumps(role) + f";font-style:{style};font-weight:{weight};src:url(data:font/ttf;base64," + encoded + ") format('truetype');}")
        identities.append(identity)
    return {"css": "\n".join(faces), "fonts": identities}
