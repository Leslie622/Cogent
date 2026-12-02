#!/usr/bin/env python3
"""
page_map.py — Turn an exported PDF into a page map: which page each heading lands on and
which page number the footer actually prints.

Purpose: the single read-only observation step for TOC page back-fill and layout checks,
so the agent never has to hand-write pdfplumber snippets for this.

  1) Continuous page numbering: prefer `add_toc_placeholders.py --from-pdf` (locates headings by
     PDF navigation destinations).
  2) Restarted / roman section numbering (PDF carries no /PageLabels, `--from-pdf` refuses):
     read the printed footer numbers here, then back-fill with `--entries`:
         cogent-python page_map.py exported.pdf --docx report.docx --entries > entries.json
         cogent-python add_toc_placeholders.py report.docx --entries "$(cat entries.json)"

Usage:
    cogent-python page_map.py <exported.pdf> [--docx output.docx] [--entries] [--json]

Without --docx the script reports page count, per-page printed footer numbers and the
pages that look like a table of contents. Exit codes: 0 ok, 2 bad args, 3 unresolved headings.
"""
from __future__ import annotations

import argparse
import json
import re
import sys
from collections import Counter

FOOTER_ZONE = 0.90  # bottom 10 % of the page
DOT_LEADER = re.compile(r"\.{4,}|…{2,}")
PAGE_NUMBER = re.compile(r"(?:第\s*([0-9IVXLCDMivxlcdm]+)\s*页|([0-9IVXLCDMivxlcdm]+)\s*/\s*[0-9IVXLCDMivxlcdm]+|^([0-9IVXLCDMivxlcdm]+)$)")
HEADING_STYLE = re.compile(r"Heading\s*[1-3]$")


def normalize(value: str) -> str:
    return " ".join(str(value).split())


def footer_text(page) -> str:
    """Bottom zone of the page, reading order, whitespace-normalised."""
    try:
        words = page.extract_words()
    except Exception:
        return ""
    limit = float(page.height) * FOOTER_ZONE
    picked = sorted((w for w in words if float(w["top"]) >= limit), key=lambda w: (round(w["top"]), w["x0"]))
    return normalize(" ".join(w["text"] for w in picked))


def printed_page_number(text: str):
    for token in reversed(text.split(" ")):
        match = PAGE_NUMBER.search(token.strip())
        if match:
            return next(group for group in match.groups() if group is not None)
    match = PAGE_NUMBER.search(text)
    return next(group for group in match.groups() if group is not None) if match else None


def docx_headings(docx_path: str):
    from docx import Document

    document = Document(docx_path)
    headings = []
    for paragraph in document.paragraphs:
        style = paragraph.style.name if paragraph.style else ""
        match = HEADING_STYLE.match(style)
        if match and normalize(paragraph.text):
            headings.append({"level": int(match.group(0)[-1]), "text": normalize(paragraph.text)})
    return headings


def outline_pages(pdf_path: str, page_count: int):
    """Title → first physical page (1-based) from PDF bookmarks, when the exporter wrote them."""
    try:
        from pypdf import PdfReader
    except ImportError:
        return {}
    try:
        reader = PdfReader(pdf_path)
    except Exception:
        return {}
    found = {}
    titles = Counter()

    def walk(items):
        for item in items:
            if isinstance(item, list):
                walk(item)
                continue
            try:
                index = reader.get_destination_page_number(item)
            except Exception:
                index = None
            if index is None or not 0 <= index < page_count:
                continue
            key = normalize(item.title)
            titles[key] += 1
            found.setdefault((key, titles[key]), index + 1)

    try:
        walk(reader.outline)
    except Exception:
        return {}
    return found


def main(argv: list) -> int:
    parser = argparse.ArgumentParser(description="Map headings and printed page numbers of an exported PDF")
    parser.add_argument("pdf_path")
    parser.add_argument("--docx", help="Source .docx whose Heading 1-3 paragraphs should be located")
    parser.add_argument("--entries", action="store_true", help="Print only the add_toc_placeholders --entries JSON array")
    parser.add_argument("--json", action="store_true", help="Print the full map as JSON")
    args = parser.parse_args(argv)

    try:
        import pdfplumber
    except ImportError:
        print(json.dumps({"status": "error", "error": "DependencyMissing", "message": "pdfplumber is required"}, ensure_ascii=False))
        return 2

    headings = docx_headings(args.docx) if args.docx else []
    page_texts, footers, toc_pages = [], [], []
    with pdfplumber.open(args.pdf_path) as pdf:
        page_count = len(pdf.pages)
        for index, page in enumerate(pdf.pages, start=1):
            text = page.extract_text() or ""
            page_texts.append(normalize(text))
            footer = footer_text(page)
            footers.append(footer)
            leaders = sum(1 for line in text.splitlines() if DOT_LEADER.search(line))
            if leaders >= 3:
                toc_pages.append(index)
    printed = [printed_page_number(footer) for footer in footers]
    body_start = (max(toc_pages) + 1) if toc_pages else 1
    outlines = outline_pages(args.pdf_path, page_count)
    outline_seen = Counter()

    resolved, unresolved = [], []
    for heading in headings:
        title = heading["text"]
        page, via = None, None
        outline_seen[title] += 1
        candidate = outlines.get((title, outline_seen[title]))
        if candidate is not None:
            page, via = candidate, "outline"
        else:
            for index in range(body_start, page_count + 1):
                if title in page_texts[index - 1]:
                    page, via = index, "text"
                    break
        if page is None:
            for index in range(1, body_start):
                if title in page_texts[index - 1]:
                    page, via = index, "text"
                    break
        if page is None:
            unresolved.append(title)
            continue
        resolved.append({**heading, "page": page, "printed": printed[page - 1] or str(page), "via": via})

    if args.entries:
        print(json.dumps([{"level": item["level"], "text": item["text"], "page": item["printed"]} for item in resolved], ensure_ascii=False))
        if unresolved:
            print(json.dumps({"unresolved": unresolved}, ensure_ascii=False), file=sys.stderr)
            return 3
        return 0

    report = {
        "status": "ok",
        "pages": page_count,
        "tocPages": toc_pages,
        "printedPageNumbers": {str(index + 1): value for index, value in enumerate(printed)},
        "footers": {str(index + 1): footer for index, footer in enumerate(footers) if footer},
        "headings": resolved,
        "unresolved": unresolved,
    }
    if args.json:
        print(json.dumps(report, ensure_ascii=False, indent=2))
    else:
        print(f"pages: {page_count}   toc pages: {toc_pages or '-'}")
        for index, footer in enumerate(footers, start=1):
            if footer:
                print(f"  p{index}: footer {footer!r} -> {printed[index - 1] or '?'}")
        for item in resolved:
            print(f"  H{item['level']} p{item['page']} (printed {item['printed']}, {item['via']})  {item['text']}")
        for title in unresolved:
            print(f"  UNRESOLVED  {title}")
    return 3 if unresolved else 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
