/** 最终 PDF 分页是视觉核对合同，不能回到可编辑文档的节/数据区截图。 */
import { describe, expect, it, vi } from 'vitest'
import { dirname, join } from 'node:path'
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { PDFDocument } from 'pdf-lib'
import type { Converter, RenderImagesResult } from '@deepseek-ai/libreoffice-kit'
import { createEngine, renderNativePdfPages, type OfficeFormat } from '../../../src/host/runtime/office/engine'

function fixture() {
  const calls: string[] = []
  const convert = vi.fn<Converter['convert']>(() => {
    calls.push('convert')
    return Promise.resolve({ backend: 'native', missingFonts: ['ExportFont'], pageCount: 8 })
  })
  const renderImages = vi.fn<Converter['renderImages']>(request => {
    calls.push('render')
    const pages = Array.isArray(request.pages) ? request.pages as number[] : [1, 2, 3, 4, 5, 6, 7, 8]
    const result: RenderImagesResult = {
      schemaVersion: 1, backend: 'native', rasterEngine: 'pdfium', source: 'saved',
      inputPath: request.inputPath, sourceSha256: 'fixture', dpi: request.dpi!, pageCount: 8,
      missingFonts: ['RasterFont', 'ExportFont'],
      images: pages.map((page, index) => ({ index: index + 1, page, path: join(request.outputDir, `page-${String(index + 1).padStart(4, '0')}.png`), width: 595, height: 842, byteLength: 1, rectangle: { x: 0, y: 0, width: 595, height: 842 } }))
    }
    return Promise.resolve(result)
  })
  return { converter: { convert, renderImages }, calls }
}

describe('最终 PDF 页面渲染', () => {
  it.each<OfficeFormat>(['docx', 'pptx', 'xlsx'])('%s 先转换再按 PDF 页码渲染，合并缺失字体', async source => {
    const { converter, calls } = fixture()
    const input = join(process.cwd(), 'private-input', `input.${source}`), output = join(process.cwd(), 'output')
    const result = await renderNativePdfPages(converter, input, source, output, { pages: [2, 7], scale: 1.25 })
    const pdf = join(dirname(input), 'rendered.pdf')
    expect(calls).toEqual(['convert', 'render'])
    expect(converter.convert).toHaveBeenCalledWith({ inputPath: input, outputPath: pdf }, undefined)
    expect(converter.renderImages).toHaveBeenCalledWith(expect.objectContaining({ inputPath: pdf, outputDir: join(output, 'pages'), pages: [2, 7], dpi: 120 }), undefined)
    expect(result).toMatchObject({ totalPages: 8, pageLayout: 'pdf', rasterEngine: 'pdfium', sourceFormat: source, pages: [{ relPath: 'pages/page-0001.png', page: 2 }, { relPath: 'pages/page-0002.png', page: 7 }], missingFonts: ['ExportFont', 'RasterFont'] })
  })

  it('PDF 直接栅格化；取消导出后不再启动栅格化', async () => {
    const { converter } = fixture()
    await renderNativePdfPages(converter, 'input.pdf', 'pdf', 'output', {})
    expect(converter.convert).not.toHaveBeenCalled()
    expect(converter.renderImages).toHaveBeenCalledWith(expect.objectContaining({ inputPath: 'input.pdf', dpi: 144 }), undefined)
    const canceled = fixture(), controller = new AbortController()
    canceled.converter.convert.mockImplementation(() => { controller.abort(); return Promise.resolve({ backend: 'native', missingFonts: [] }) })
    await expect(renderNativePdfPages(canceled.converter, 'input.docx', 'docx', 'output', {}, controller.signal)).rejects.toThrow()
    expect(canceled.converter.renderImages).not.toHaveBeenCalled()
  })

  it('JS 后端的倒序页面也携带文件身份，重复页在写同名 PNG 前拒绝', async () => {
    const root = mkdtempSync(join(tmpdir(), 'cogent-js-pages-')), source = join(root, 'source.pdf')
    try {
      const pdf = await PDFDocument.create()
      for (let page = 1; page <= 3; page++) pdf.addPage([100, 80]).drawText(String(page), { x: 10, y: 30, size: 12 })
      writeFileSync(source, await pdf.save())
      const engine = createEngine(undefined)
      const result = await engine.render({ path: source }, join(root, 'unique'), { pages: [3, 1], scale: 0.5 })
      expect(result.details?.pages).toEqual([
        { relPath: 'page-003.png', page: 3, width: 50, height: 40 },
        { relPath: 'page-001.png', page: 1, width: 50, height: 40 }
      ])
      expect(result.files.map(file => file.relPath)).toEqual(['page-001.png', 'page-003.png'])
      await expect(engine.render({ path: source }, join(root, 'duplicate'), { pages: [2, 2] })).rejects.toThrow('重复页')
    } finally { rmSync(root, { recursive: true, force: true }) }
  })
})
