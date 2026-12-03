# Route: Edit Existing Document

## Workflow Overview

```
1. Receive .docx (or .doc → convert)
2. Unpack → working directory
3. Analyze structure (document.xml, styles.xml)
4. Plan changes → batch by type
5. OUTPUT → By default pack to a NEW sibling file (`<stem>_updated.docx`),
            never touch the input; overwrite in place ONLY if the user explicitly
            asks to edit their own file — then first copy it to `<stem>_backup.docx`
            next to it (never /tmp)
6. Implement via Document library (Python)
7. Pack → <stem>_updated.docx
8. Verify (python-docx text check + postcheck.py + office_render visual check)
```

> **Decide the output path BEFORE you modify anything.** The unpack step in Step 1 copies content out
> of the input, so the input itself stays intact — but the pack step in Step 7 will silently clobber
> whatever path you name. Never pass the user's original path to the pack step (whether you pack with
> `zipfile` or any other tool).

## Step 0: Format Conversion

If the input is legacy `.doc`, convert it to `.docx` first using the built-in **`office_convert`** tool (or in a script: `cogent-office convert input.doc --to docx --output input_converted.docx`).

## Step 1: Unpack

Unpack with the bundled standard-library safety helper. The output directory must not exist;
all members are checked before extraction, with 10,000-entry, 200 MiB archive/compressed,
128 MiB per-file and 512 MiB total expanded limits. Path aliases, links, devices and encrypted
entries are rejected; failures remove staging and preserve any existing target.

```bash
cogent-python "${COGENT_SKILL_DIR}/scripts/cogent_archive.py" extract input.docx work_dir
```

Key files: `word/document.xml` (content), `word/styles.xml` (styles), `word/numbering.xml` (lists), `word/media/` (images), `[Content_Types].xml`, `word/_rels/document.xml.rels`

## Step 2: Plan Changes

Group changes into batches, process in order:

1. **Structural** — Add/remove sections, reorder paragraphs
2. **Style** — Font, size, color modifications
3. **Text** — Find/replace, fix typos
4. **Table** — Add/remove rows/columns, update data
5. **Image** — Replace/add images

## Step 3: Implement

Load `references/ooxml.md` for the full Document library API. Key patterns:

```python
from scripts.document import Document

doc = Document('work_dir')

# Text replacement with tracked changes
node = doc["word/document.xml"].get_node(tag="w:r", contains="old text")
rpr = tags[0].toxml() if (tags := node.getElementsByTagName("w:rPr")) else ""
replacement = f'<w:del><w:r>{rpr}<w:delText>old text</w:delText></w:r></w:del><w:ins><w:r>{rpr}<w:t>new text</w:t></w:r></w:ins>'
doc["word/document.xml"].replace_node(node, replacement)

doc.save()
```

## Step 4: Pack

Pack to a **NEW** sibling file (`<stem>_updated.docx`) — never overwrite the user's original path.
Always pack with the standard-library `zipfile` module via `cogent-python`; do not rely on a system
`zip`/`unzip` (absent on Windows and on the minimized Linux runtime):

```bash
cogent-python "${COGENT_SKILL_DIR}/scripts/cogent_archive.py" pack work_dir input_updated.docx --skip-hidden
```

The helper writes a temporary ZIP next to the destination, validates it, then replaces the
destination atomically. Errors preserve the old file. It rejects links in the input tree;
`--skip-hidden` omits stray dot-files while retaining required `_rels/.rels` parts.

## Step 5: Verify

1. Run `postcheck.py` (resolve `scripts/postcheck.py` against `Base directory for this skill`) with `cogent-python`.
2. Verify edited text/paragraphs via `python-docx` (`cogent-python`).
3. Call **`office_render`** on `<stem>_updated.docx` for visual verification (or **`office_convert`** if a PDF deliverable is requested).

---

## Template Matching Workflow

When user says "use this format" or provides a template:

1. Unpack template, extract `styles.xml`, `numbering.xml`
2. Analyze font/size/spacing/margins
3. Copy `styles.xml` into target document
4. Match heading hierarchy and spacing

## Multi-File Merge

1. Use first document as base
2. Extract content from additional documents
3. Insert with page breaks between sections
4. Merge styles (prefer base document's)
5. Re-number figures/tables sequentially

## Redlining (Tracked Changes) — Default for Revisions

When user asks for revisions, **default to tracked changes** so they can review:

```python
doc = Document('work_dir', track_revisions=True)
# ... make changes using replace_node with <w:del>/<w:ins>
doc.save()
```

Ask user if they want clean output or tracked changes only if ambiguous.

## Common Operations Quick Reference

| Operation | Approach |
|-----------|----------|
| Replace text | `get_node` + `replace_node` with tracked changes |
| Change font | Modify `<w:rFonts>` in run properties |
| Add paragraph | `insert_after` with `<w:p>` element |
| Delete paragraph | `suggest_deletion` on `<w:p>` |
| Add table row | Clone `<w:tr>`, modify cells |
| Update header | Edit `word/headerN.xml` |
| Change margins | Edit `<w:pgMar>` in `<w:sectPr>` |
| Add image | See `references/ooxml.md` image insertion pattern |
| Add comment | `doc.add_comment(start, end, text)` |
