#!/usr/bin/env python3
"""
page_map.py — Turn an exported PDF into a page map: which page each heading lands on and
which page number the footer actually prints.

Purpose: the single read-only observation step for TOC page back-fill and layout checks,
so the agent never has to hand-write pdfplumber snippets for this.

  Both continuous and restarted numbering use the same strict PDF navigation resolver as
  `add_toc_placeholders.py --from-pdf`. Without /PageLabels, restarted numbering requires
  unambiguous printed footer numbers. Missing evidence is an error, never a physical-page guess:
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
NUMBER = r"(?:[0-9]+|[IVXLCDMivxlcdm]+)"
PAGE_NUMBER = re.compile(
    rf"(?:Page\s+)?(?P<current>{NUMBER})(?:\s*(?:/|of\s+)\s*(?P<total>{NUMBER}))?"
    rf"|第\s*(?P<cn_current>{NUMBER})\s*页(?:\s*[,，]?\s*共\s*(?P<cn_total>{NUMBER})\s*页)?",
    re.IGNORECASE
)
ROMAN_NUMBER = re.compile(r"M{0,3}(?:CM|CD|D?C{0,3})(?:XC|XL|L?X{0,3})(?:IX|IV|V?I{0,3})", re.IGNORECASE)
HEADING_STYLE = re.compile(r"Heading\s*[1-3]$")


def normalize(value: str) -> str:
    return " ".join(str(value).split())


def footer_text(page) -> str:
    """Bottom zone of the page, reading order, whitespace-normalised."""
    words = page.extract_words()
    limit = float(page.height) * FOOTER_ZONE
    picked = sorted((w for w in words if float(w["top"]) >= limit), key=lambda w: (round(w["top"]), w["x0"]))
    return normalize(" ".join(w["text"] for w in picked))


def printed_page_number(text: str):
    """只认完整页码元素，不能把版权年份、章节名或总页数当成当前页。"""
    match = PAGE_NUMBER.fullmatch(normalize(text))
    if match is None:
        return None
    values = match.groupdict()
    for token in values.values():
        if token is not None and not (token.isdecimal() or ROMAN_NUMBER.fullmatch(token)):
            return None
    return values['current'] or values['cn_current']


def footer_page_number(page):
    """裸页码要求整个页脚只有页码；混合文本中仅认有页码语法标识的元素。"""
    whole = printed_page_number(footer_text(page))
    if whole is not None:
        return whole
    words = sorted(
        (word for word in page.extract_words() if float(word['top']) >= float(page.height) * FOOTER_ZONE),
        key=lambda word: (float(word['top']), float(word['x0']))
    )
    lines = []
    for word in words:
        if not lines or abs(float(word['top']) - float(lines[-1][0]['top'])) > 3:
            lines.append([])
        lines[-1].append(word)
    segments = []
    for line in lines:
        previous = None
        for word in sorted(line, key=lambda item: float(item['x0'])):
            if previous is None or float(word['x0']) - float(previous['x1']) > 24:
                segments.append([])
            segments[-1].append(word['text'])
            previous = word
    candidates = []
    for segment in segments:
        text = ' '.join(segment)
        # 单独年份即使被空白隔开也不构成页码证据；不按版权等内容词特判。
        if re.fullmatch(NUMBER, text):
            return None
        number = printed_page_number(text)
        if number is not None:
            candidates.append(number)
    return candidates[0] if len(candidates) == 1 else None


def printed_page_numbers(pdf_path: str):
    """共享的只读页脚观测；无法提取或解析时不编造逻辑页码。"""
    import pdfplumber

    with pdfplumber.open(pdf_path) as pdf:
        return [footer_page_number(page) for page in pdf.pages]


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
    except Exception as exc:
        print(f"WARNING: failed to open PDF outline for {pdf_path}: {exc}", file=sys.stderr)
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
    except Exception as exc:
        print(f"WARNING: failed to read PDF outline entries for {pdf_path}: {exc}", file=sys.stderr)
        return {}
    return found


def main(argv: list) -> int:
    parser = argparse.ArgumentParser(description="Map headings and printed page numbers of an exported PDF")
    parser.add_argument("pdf_path")
    parser.add_argument("--docx", help="Source .docx whose Heading 1-3 paragraphs should be located")
    parser.add_argument("--entries", action="store_true", help="Print only the add_toc_placeholders --entries JSON array")
    parser.add_argument("--json", action="store_true", help="Print the full map as JSON")
    args = parser.parse_args(argv)
    if args.entries and not args.docx:
        parser.error("--entries requires --docx")

    headings = docx_headings(args.docx) if args.docx else []
    if args.entries:
        from add_toc_placeholders import _entries_from_pdf

        try:
            entries = _entries_from_pdf(args.docx, args.pdf_path, headings)
        except (ValueError, OSError) as exc:
            print(json.dumps({"status": "error", "message": str(exc)}, ensure_ascii=False), file=sys.stderr)
            return 3
        print(json.dumps(entries, ensure_ascii=False))
        return 0

    try:
        import pdfplumber
    except ImportError:
        print(json.dumps({"status": "error", "error": "DependencyMissing", "message": "pdfplumber is required"}, ensure_ascii=False))
        return 2

    page_texts, footers, toc_pages, printed = [], [], [], []
    with pdfplumber.open(args.pdf_path) as pdf:
        page_count = len(pdf.pages)
        for index, page in enumerate(pdf.pages, start=1):
            text = page.extract_text() or ""
            page_texts.append(normalize(text))
            footer = footer_text(page)
            footers.append(footer)
            printed.append(footer_page_number(page))
            leaders = sum(1 for line in text.splitlines() if DOT_LEADER.search(line))
            if leaders >= 3:
                toc_pages.append(index)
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
        # 普通地图可以提供正文检索线索，但不把它作为严格回填证据。
        resolved.append({**heading, "page": page, "printed": printed[page - 1], "via": via})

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
