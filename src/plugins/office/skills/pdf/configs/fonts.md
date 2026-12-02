# Font System (Cogent Bundled Offline Fonts)

All production PDF fonts are pre-bundled as **embeddable TrueType (`.ttf`)** files inside the Cogent runtime toolchain directory exposed via `COGENT_OFFICE_FONTS_DIR` (no network CDN, no CFF/PostScript-outline rejection in ReportLab).

## Bundled TrueType Inventory (`COGENT_OFFICE_FONTS_DIR`)

| Role | Font Family | Bundled Files | License |
|------|-------------|---------------|---------|
| CJK Sans (Body / Headings / Tables / Charts) | `Noto Sans SC` | `NotoSansSC-Regular.ttf`, `NotoSansSC-Bold.ttf` | SIL OFL 1.1 |
| CJK Serif (Formal / Academic / Cover 06–09) | `Noto Serif SC` | `NotoSerifSC-Regular.ttf`, `NotoSerifSC-Bold.ttf` | SIL OFL 1.1 |
| Latin Sans | `Liberation Sans` | `LiberationSans-Regular.ttf`, `LiberationSans-Bold.ttf`, `LiberationSans-Italic.ttf`, `LiberationSans-BoldItalic.ttf` | SIL OFL 1.1 |
| Latin Serif (English Reports / ATS Resume) | `Liberation Serif` | `LiberationSerif-Regular.ttf`, `LiberationSerif-Bold.ttf`, `LiberationSerif-Italic.ttf`, `LiberationSerif-BoldItalic.ttf` | SIL OFL 1.1 |
| Monospace (Code / Identifiers / Formulas) | `Liberation Mono` | `LiberationMono-Regular.ttf`, `LiberationMono-Bold.ttf`, `LiberationMono-Italic.ttf`, `LiberationMono-BoldItalic.ttf` | SIL OFL 1.1 |

## ReportLab Registration Pattern

```python
import os
import sys
from pathlib import Path
from reportlab.pdfbase import pdfmetrics
from reportlab.pdfbase.ttfonts import TTFont
from reportlab.pdfbase.pdfmetrics import registerFontFamily

def get_fonts_dir() -> Path:
    env_dir = os.environ.get("COGENT_OFFICE_FONTS_DIR")
    if env_dir and Path(env_dir).is_dir():
        return Path(env_dir)
    exe = Path(sys.executable).resolve()
    for parent in exe.parents:
        cand = parent / "fonts"
        if (cand / "NotoSansSC-Regular.ttf").exists():
            return cand
    raise FileNotFoundError("Bundled fonts directory not found (set COGENT_OFFICE_FONTS_DIR)")

FONTS = get_fonts_dir()

pdfmetrics.registerFont(TTFont("NotoSansSC", str(FONTS / "NotoSansSC-Regular.ttf")))
pdfmetrics.registerFont(TTFont("NotoSansSC-Bold", str(FONTS / "NotoSansSC-Bold.ttf")))
registerFontFamily("NotoSansSC", normal="NotoSansSC", bold="NotoSansSC-Bold")

pdfmetrics.registerFont(TTFont("NotoSerifSC", str(FONTS / "NotoSerifSC-Regular.ttf")))
pdfmetrics.registerFont(TTFont("NotoSerifSC-Bold", str(FONTS / "NotoSerifSC-Bold.ttf")))
registerFontFamily("NotoSerifSC", normal="NotoSerifSC", bold="NotoSerifSC-Bold")

pdfmetrics.registerFont(TTFont("LiberationSerif", str(FONTS / "LiberationSerif-Regular.ttf")))
pdfmetrics.registerFont(TTFont("LiberationSerif-Bold", str(FONTS / "LiberationSerif-Bold.ttf")))
pdfmetrics.registerFont(TTFont("LiberationSerif-Italic", str(FONTS / "LiberationSerif-Italic.ttf")))
pdfmetrics.registerFont(TTFont("LiberationSerif-BoldItalic", str(FONTS / "LiberationSerif-BoldItalic.ttf")))
registerFontFamily("LiberationSerif", normal="LiberationSerif", bold="LiberationSerif-Bold", italic="LiberationSerif-Italic", boldItalic="LiberationSerif-BoldItalic")

pdfmetrics.registerFont(TTFont("LiberationSans", str(FONTS / "LiberationSans-Regular.ttf")))
pdfmetrics.registerFont(TTFont("LiberationSans-Bold", str(FONTS / "LiberationSans-Bold.ttf")))
registerFontFamily("LiberationSans", normal="LiberationSans", bold="LiberationSans-Bold")

pdfmetrics.registerFont(TTFont("LiberationMono", str(FONTS / "LiberationMono-Regular.ttf")))
pdfmetrics.registerFont(TTFont("LiberationMono-Bold", str(FONTS / "LiberationMono-Bold.ttf")))
registerFontFamily("LiberationMono", normal="LiberationMono", bold="LiberationMono-Bold")
```

> **⚠️ ReportLab CANNOT render color emoji.** Replace emoji with clean typographic hierarchy, numbered badges, or ReportLab vector markers.

## Matplotlib CJK Chart Registration

```python
from matplotlib import font_manager
import matplotlib.pyplot as plt

font_manager.fontManager.addfont(str(FONTS / "NotoSansSC-Regular.ttf"))
font_manager.fontManager.addfont(str(FONTS / "NotoSansSC-Bold.ttf"))
plt.rcParams["font.sans-serif"] = ["Noto Sans SC", "Liberation Sans", "DejaVu Sans"]
plt.rcParams["axes.unicode_minus"] = False
```

## CJK Font Weight Guide

| Weight Value | Liberation Equivalent | Noto Sans SC / Serif SC File | Usage |
|-------------|----------------------|------------------------------|-------|
| 400 | Regular | `NotoSansSC-Regular.ttf` / `NotoSerifSC-Regular.ttf` | Body text, captions, meta text |
| 700 | Bold | `NotoSansSC-Bold.ttf` / `NotoSerifSC-Bold.ttf` | Headlines, emphasis, stat numbers |

## Font Size Scale

Recommended type scale (base: 10.5–11pt ReportLab body / 16px layout reference):

| Role | ReportLab Size | Weight | Line-Height |
|------|----------------|--------|-------------|
| Hero (Cover) | 45–66pt | Bold | 1.15 |
| H1 Section Title | 18–20pt | Bold | 1.25 |
| H2 Subsection | 14–15pt | Bold | 1.3 |
| H3 Heading | 11.5–12pt | Bold | 1.35 |
| Body | 10.5–11pt | Regular | 1.5–1.6 (CJK) |
| Caption / Footnote | 8.5–9pt | Regular | 1.4 |
| Stat Number | 22–32pt | Bold | 1.1 |
| Stat Label | 9pt | Regular | 1.2 |
