"""DOCX 摘要乐观锁窄补丁：只改指定文字节点，保留原 ZIP 部件和跨 run 样式。"""
from __future__ import annotations
import argparse
from copy import copy
import hashlib
import json
from pathlib import Path
import re
import zipfile
from lxml import etree
from cogent_archive import validate_zip, atomic_zip_output

W = "http://schemas.openxmlformats.org/wordprocessingml/2006/main"
XML_SPACE = "{http://www.w3.org/XML/1998/namespace}space"

def digest(path):
    value = hashlib.sha256()
    with open(path, "rb") as stream:
        for chunk in iter(lambda: stream.read(65536), b""): value.update(chunk)
    return value.hexdigest()

def _tree(data):
    if b"<!DOCTYPE" in data or b"<!ENTITY" in data: raise ValueError("XML_DTD_FORBIDDEN")
    return etree.fromstring(data, etree.XMLParser(resolve_entities=False, no_network=True))

def _replace(data, find, replacement):
    if not isinstance(find, str) or not find or isinstance(replacement, str) is False: raise ValueError("PATCH_TEXT_INVALID")
    if any(ord(c) < 32 and c not in "\t\n\r" for c in replacement) or any(c in replacement for c in "\t\n\r"): raise ValueError("PATCH_TEXT_CONTROL: use native structural editing for tabs/breaks")
    root = _tree(data)
    elements = root.xpath(".//*[namespace-uri()=$w and local-name()='t']", w=W)
    groups = {}
    for element in elements:
        text = element.text or ""
        paragraph = next((parent for parent in element.iterancestors() if parent.tag == f"{{{W}}}p"), None)
        if paragraph is not None: groups.setdefault(paragraph, []).append((element, text))
    matches = []
    for paragraph, nodes in groups.items():
        text = "".join(node[1] for node in nodes)
        start = 0
        while (position := text.find(find, start)) >= 0:
            matches.append((paragraph, nodes, position)); start = position + len(find)
    if len(matches) != 1: raise ValueError(f"PATCH_MATCH_NOT_UNIQUE: {len(matches)}")
    paragraph, nodes, position = matches[0]
    # 含复杂字段/换行的段落须走原生结构适配器，不能将非相邻可见文字误当连续串。
    if paragraph.xpath(".//*[namespace-uri()=$w and (local-name()='fldChar' or local-name()='instrText' or local-name()='br' or local-name()='tab')]", w=W): raise ValueError("PATCH_COMPLEX_PARAGRAPH_UNSUPPORTED")
    offset, consumed = 0, 0
    spans = []
    for node, text in nodes:
        left, right = max(0, position - offset), min(len(text), position + len(find) - offset)
        if left < right:
            if node.getparent().tag != f"{{{W}}}r" or node.getparent().getparent() is not paragraph: raise ValueError("PATCH_PROTECTED_STRUCTURE_UNSUPPORTED")
            spans.append((node, text, left, right))
        offset += len(text)
    for index, (node, text, left, right) in enumerate(spans):
        take = replacement[consumed:] if index == len(spans) - 1 else replacement[consumed:consumed + right - left]
        consumed += len(take)
        new_text = text[:left] + take + text[right:]
        node.text = new_text
        if new_text != new_text.strip(): node.set(XML_SPACE, "preserve")
    out = etree.tostring(root, xml_declaration=True, encoding="UTF-8", standalone=True)
    _tree(out)
    return out

def patch_document(source, destination, expected_sha256, patches, expected_revision=None):
    source, destination = Path(source), Path(destination)
    if source.resolve() == destination.resolve(): raise ValueError("PATCH_SOURCE_READONLY")
    validate_zip(source)
    if digest(source) != expected_sha256: raise ValueError("PATCH_REVISION_CONFLICT")
    if not patches or len(patches) > 1000: raise ValueError("PATCH_COUNT_INVALID")
    with zipfile.ZipFile(source) as archive:
        entries = archive.infolist()
        originals = {entry.filename: archive.read(entry) for entry in entries}
    if expected_revision is not None:
        core = _tree(originals.get("docProps/core.xml", b"<properties/>"))
        revision = core.xpath('string(//*[local-name()="revision"])')
        if revision != str(expected_revision): raise ValueError("PATCH_REVISION_CONFLICT")
    modified = {}
    for patch in patches:
        part = patch.get("part", "word/document.xml")
        if not re.fullmatch(r"word/(?:document|header\d+|footer\d+|footnotes|endnotes)\.xml", part) or part not in originals: raise ValueError("PATCH_PART_UNSUPPORTED")
        modified[part] = _replace(modified.get(part, originals[part]), patch["find"], patch["replace"])
    with atomic_zip_output(destination) as temporary:
        with zipfile.ZipFile(temporary, "w") as archive:
            for entry in entries: archive.writestr(copy(entry), modified.get(entry.filename, originals[entry.filename]))
        if digest(source) != expected_sha256: raise ValueError("PATCH_REVISION_CONFLICT")
        with zipfile.ZipFile(temporary) as archive:
            for name, original in originals.items():
                if name not in modified and archive.read(name) != original: raise ValueError("PATCH_UNEXPECTED_PART_CHANGE")
    return {"status": "pass", "sha256": digest(destination), "sourceSha256": expected_sha256, "changedParts": list(modified), "preservedParts": len(originals) - len(modified), "schema": "unverified"}

if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("source"); parser.add_argument("destination"); parser.add_argument("--sha256", required=True); parser.add_argument("--patches", required=True); parser.add_argument("--revision")
    args = parser.parse_args()
    print(json.dumps(patch_document(args.source, args.destination, args.sha256, json.loads(Path(args.patches).read_text(encoding="utf-8")), args.revision), ensure_ascii=False))
