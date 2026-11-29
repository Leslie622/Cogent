/* eslint-disable @typescript-eslint/no-unnecessary-condition -- OOXML 与动态数组索引来自不可信文档。 */
/** 仅在受监管办公 worker 内解析；不把 ExcelJS/PDFJS 引入 Host 启动图。 */
import { DOMParser } from '@xmldom/xmldom'
import ExcelJS from 'exceljs'
import { unzipSync } from 'fflate'
import { posix } from 'node:path'
import { columnName, sheetAnchor, type DocumentBlock, type DocumentModel } from '../../../shared/office-documents'

export async function parseDocumentModel(bytes: Buffer, format: DocumentModel['format']): Promise<DocumentModel> {
  const model: DocumentModel = { format, blocks: [], pages: [], sheets: [], warnings: [] }
  let chars = 0
  const add = (block: DocumentBlock): void => {
    chars += block.text.length
    if (model.blocks.length >= 50_000 || chars > 2_000_000) throw new Error('文档结构超过 50000 块 / 200 万字上限，请拆分文档后审阅')
    model.blocks.push(block)
  }
  if (format === 'pdf') {
    const pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs')
    const doc = await pdfjs.getDocument({ data: new Uint8Array(bytes), useSystemFonts: true, isEvalSupported: false }).promise
    try {
      for (let n = 1; n <= doc.numPages; n++) {
        const page = await doc.getPage(n), viewport = page.getViewport({ scale: 1 })
        model.pages.push({ number: n, width: viewport.width, height: viewport.height })
        const content = await page.getTextContent()
        for (const item of content.items) {
          if (!('str' in item) || item.str === '') continue
          const transform = pdfjs.Util.transform(viewport.transform, item.transform) as number[]
          const height = Math.hypot(transform[2], transform[3]) || item.height || 10
          add({ anchor: `page:${n}`, kind: 'page', page: n, fontSize: height, text: item.str + (item.hasEOL ? '\n' : ' '), box: { x: transform[4], y: transform[5] - height, width: item.width, height } })
        }
      }
      if (model.blocks.length === 0) model.warnings.push('未提取到文字；扫描件需要外部 OCR，不能声称已读取图中文字。')
    } finally { await doc.destroy() }
    return model
  }
  // 在解压前限制数量与展开体积；结构解析不加载外部实体或执行文档脚本。
  let total = 0, count = 0
  const entries = unzipSync(bytes, { filter: entry => {
    total += entry.originalSize
    if (++count > 20_000 || total > 256 * 1024 * 1024) throw new Error('OOXML 展开量超过预算')
    return /\.(?:xml|rels)$/.test(entry.name)
  } })
  const parse = (path: string) => new DOMParser({ onError: () => { throw new Error(`损坏的 OOXML：${path}`) } }).parseFromString(new TextDecoder().decode(entries[path] ?? new Uint8Array()), 'text/xml')
  type XmlElement = ReturnType<typeof parse>['documentElement'] & {}
  const elements = (node: XmlElement, tag: string): XmlElement[] => Array.from(node.getElementsByTagName(tag))
  const children = (node: XmlElement, tag: string): XmlElement[] => Array.from(node.childNodes).filter((child): child is XmlElement => child.nodeType === 1 && child.nodeName === tag)
  const text = (node: XmlElement, tag: string): string => elements(node, tag).map(item => item.textContent ?? '').join('')
  if (format === 'docx') {
    const body = parse('word/document.xml').getElementsByTagName('w:body')[0]
    if (body === undefined) throw new Error('DOCX 缺少正文')
    let p = 0, t = 0
    for (const child of Array.from(body.childNodes)) {
      if (child.nodeType !== 1) continue
      const element = child as XmlElement
      if (child.nodeName === 'w:p') {
        const style = elements(element, 'w:pStyle')[0]?.getAttribute('w:val') ?? ''
        const heading = /(?:Heading|标题)([1-6])/i.exec(style)
        add({ anchor: `p:${++p}`, kind: 'paragraph', text: text(element, 'w:t'), ...(heading !== null && { heading: Number(heading[1]) }) })
      } else if (child.nodeName === 'w:tbl') {
        t++
        children(element, 'w:tr').forEach((row, r) => children(row, 'w:tc').forEach((cell, c) => {
          add({ anchor: `t:${t}/r${r + 1}c${c + 1}`, kind: 'cell', table: t, row: r + 1, column: c + 1, text: elements(cell, 'w:p').map(paragraph => text(paragraph, 'w:t')).join('\n') })
        }))
      }
    }
    model.warnings.push('结构视图保留正文标题、段落与表格锚点；版式、图片、批注和修订请同时检查保真页面。')
  } else if (format === 'pptx') {
    const presentation = parse('ppt/presentation.xml'), size = presentation.getElementsByTagName('p:sldSz')[0]
    const width = Number(size?.getAttribute('cx')) || 9144000, height = Number(size?.getAttribute('cy')) || 6858000
    const relations = new Map(Array.from(parse('ppt/_rels/presentation.xml.rels').getElementsByTagName('Relationship')).map(relation => [relation.getAttribute('Id'), relation.getAttribute('Target') ?? '']))
    const slidePaths = Array.from(presentation.getElementsByTagName('p:sldId')).map(slide => {
      const target = relations.get(slide.getAttribute('r:id'))
      if (target === undefined) throw new Error('幻灯片关系缺失')
      const path = target.startsWith('/') ? target.slice(1) : posix.normalize(posix.join('ppt', target))
      if (!path.startsWith('ppt/slides/') || entries[path] === undefined) throw new Error('幻灯片关系目标非法')
      return path
    })
    for (const [index, path] of slidePaths.entries()) {
      const slide = index + 1, doc = parse(path)
      const relPath = posix.join(posix.dirname(path), '_rels', posix.basename(path) + '.rels')
      const notesTarget = entries[relPath] === undefined ? undefined : Array.from(parse(relPath).getElementsByTagName('Relationship')).find(relation => relation.getAttribute('Type')?.endsWith('/notesSlide'))?.getAttribute('Target')
      const notePath = notesTarget === undefined || notesTarget === null ? undefined : notesTarget.startsWith('/') ? notesTarget.slice(1) : posix.normalize(posix.join(posix.dirname(path), notesTarget))
      const notes = notePath === undefined || entries[notePath] === undefined ? '' : Array.from(parse(notePath).getElementsByTagName('p:sp')).filter(shape => !['sldNum', 'hdr', 'ftr', 'dt'].includes(elements(shape, 'p:ph')[0]?.getAttribute('type') ?? '')).map(shape => text(shape, 'a:t')).join('\n')
      model.pages.push({ number: slide, width, height, notes })
      for (const shape of Array.from(doc.getElementsByTagName('p:sp'))) {
        const id = elements(shape, 'p:cNvPr')[0]?.getAttribute('id') ?? String(model.blocks.length + 1)
        const off = elements(shape, 'a:off')[0], ext = elements(shape, 'a:ext')[0]
        const box = { x: Number(off?.getAttribute('x')) || 0, y: Number(off?.getAttribute('y')) || 0, width: Number(ext?.getAttribute('cx')) || width, height: Number(ext?.getAttribute('cy')) || height / 10 }
        const body = elements(shape, 'a:bodyPr')[0], runs = elements(shape, 'a:rPr'), fontSize = Number(runs[0]?.getAttribute('sz') || elements(shape, 'a:defRPr')[0]?.getAttribute('sz') || 1800) / 100
        const content = elements(shape, 'a:p').map(paragraph => text(paragraph, 'a:t')).join('\n')
        const inset = (name: string, fallback: number): number => { const value = body?.getAttribute(name); return value === null || value === undefined || value === '' ? fallback : Number(value) }
        const left = inset('lIns', 91440), right = inset('rIns', 91440), top = inset('tIns', 45720), bottom = inset('bIns', 45720), textHeight = fontSize * 12700 * 1.2 * Math.max(1, content.split('\n').length)
        const remaining = Math.max(0, box.height - top - bottom - textHeight), anchor = body?.getAttribute('anchor')
        const textBox = { x: box.x + left, y: box.y + top + (anchor === 'ctr' ? remaining / 2 : anchor === 'b' ? remaining : 0), width: Math.max(1, box.width - left - right), height: textHeight }
        add({ anchor: `slide:${slide}/shape:${id}`, kind: 'shape', page: slide, text: content, box, textBox, fontSize, fontFamily: elements(shape, 'a:latin')[0]?.getAttribute('typeface') || 'Arial' })
      }
    }
    model.warnings.push('幻灯片像素使用原生保真渲染；元素选择按源形状边界，组内变换可能与版式存在偏差。')
  } else {
    const workbook = new ExcelJS.Workbook()
    await workbook.xlsx.load(bytes as unknown as Parameters<typeof workbook.xlsx.load>[0])
    for (const sheet of workbook.worksheets) {
      model.sheets.push({ name: sheet.name, rows: sheet.rowCount, columns: sheet.columnCount, merges: sheet.model.merges })
      sheet.eachRow(row => row.eachCell(cell => {
        const value = cell.value
        const cached = typeof value === 'object' && value !== null && 'formula' in value ? value.result : value
        const valueText = cached === undefined || cached === null ? '' : cached instanceof Date ? cached.toISOString() : typeof cached === 'object' ? ('richText' in cached ? cached.richText.map(run => run.text).join('') : 'text' in cached ? String(cached.text) : 'error' in cached ? cached.error : JSON.stringify(cached)) : String(cached)
        add({ anchor: `${sheetAnchor(sheet.name)}!${columnName(Number(cell.col))}${cell.row}`, kind: 'cell', sheet: sheet.name, row: Number(cell.row), column: Number(cell.col), text: valueText, ...(cell.formula !== undefined && { formula: cell.formula, cached: valueText }) })
      }))
    }
  }
  return model
}
