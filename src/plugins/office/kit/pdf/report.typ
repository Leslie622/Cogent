// Cogent 原创核心宏：无外部包，实际字体身份由 Host 运行时绑定。
#let report(title: none, author: none, font: "Noto Sans SC", body) = {
  set page(paper: "a4", margin: (x: 20mm, y: 20mm), numbering: "1", footer: context align(center, text(size: 9pt, counter(page).display())))
  set text(font: font, size: 10.5pt, lang: "zh")
  show math.equation: set text(font: "STIX Two Math")
  set par(justify: true, leading: 0.7em)
  set heading(numbering: "1.1")
  show heading: it => block(above: 1.2em, below: 0.65em, text(fill: rgb("1b365d"), it))
  if title != none { align(center, text(size: 20pt, weight: "bold", title)); v(5mm) }
  if author != none { align(center, text(size: 9pt, fill: luma(45%), author)); v(5mm) }
  body
}
#let data-table(columns: auto, header: (), rows: ()) = {
  table(columns: columns, inset: 6pt, stroke: 0.5pt + luma(80%), fill: (x, y) => if y == 0 { rgb("eaf0f6") } else { none }, table.header(repeat: true, ..header), ..rows)
}
