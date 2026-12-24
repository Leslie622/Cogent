/** 最终 PDF 页面光栅与统一引擎调度：校验 UNO 转 PDF + pdfjs-canvas 光栅、重复页拒收与无后端降级。 */
import { describe, expect, it, vi } from 'vitest'
import { join, resolve } from 'node:path'
import { mkdtempSync, readFileSync, writeFileSync, rmSync, mkdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { PDFDocument } from 'pdf-lib'
import { createEngine, OFFICE_LIMITS } from '../../../../src/host/runtime/office/engine'
import type { ResidentUnoSession } from '../../../../src/host/runtime/office/engines/full-office'
import { Document, Packer, Paragraph } from 'docx'

describe('统一 PDF 光栅化与常驻 UNO 调度', () => {
  it('缺省渲染保持已验证的1.5档，显式默认值与局部放大使用同一像素公式', async () => {
    const root = mkdtempSync(join(tmpdir(), 'cogent-default-pages-')), source = join(root, 'source.pdf')
    try {
      const pdf = await PDFDocument.create(); pdf.addPage([595.28, 841.89]); writeFileSync(source, await pdf.save())
      const engine = createEngine(undefined), implicit = await engine.render({ path: source }, join(root, 'implicit'), {})
      const explicit = await engine.render({ path: source }, join(root, 'explicit'), { scale: OFFICE_LIMITS.defaultRenderScale })
      expect(OFFICE_LIMITS.defaultRenderScale).toBe(1.5)
      expect(implicit.details).toMatchObject({ scale: 1.5, pages: [{ width: 1191, height: 1684 }] })
      expect(explicit.details?.pages).toEqual(implicit.details?.pages)
      const enlarged = await engine.render({ path: source }, join(root, 'enlarged'), { pages: [1], scale: 2 })
      expect(enlarged.details).toMatchObject({ scale: 2, pages: [{ width: 1588, height: 2246 }] })
    } finally { rmSync(root, { recursive: true, force: true }) }
  })
  it('未嵌入宋体的 PDF 通过离线 CMap 同时保留文字与中文页面像素', async () => {
    const root = mkdtempSync(join(tmpdir(), 'cogent-cjk-pdf-'))
    try {
      const source = resolve('tests/fixtures/附件兼容/中文离线映射.pdf')
      const engine = createEngine(undefined)
      const text = await engine.convert({ path: source }, 'txt', join(root, 'text'))
      const content = readFileSync(text.files[0].path, 'utf8')
      expect(content).toContain('中文排版测试')
      expect(content).toContain('宋体离线映射')

      const result = await engine.render({ path: source }, join(root, 'pages'), { scale: 0.75 })
      const { createCanvas, loadImage } = await import('@napi-rs/canvas')
      const page = await loadImage(result.files[0].path)
      const surface = createCanvas(page.width, page.height), context = surface.getContext('2d')
      context.drawImage(page, 0, 0)
      // 样本只有两行中文，无边框/图片；不能只断言 PNG 存在、尺寸或文字层可读。
      for (const top of [30, 58]) {
        const { data } = context.getImageData(35, top, 115, 25)
        let ink = 0
        for (let i = 0; i < data.length; i += 4) {
          if (data[i] < 180 && data[i + 1] < 180 && data[i + 2] < 180 && data[i + 3] > 0) ink++
        }
        expect(ink).toBeGreaterThan(50)
      }
    } finally { rmSync(root, { recursive: true, force: true }) }
  })

  it('pdfjs-canvas 的倒序页面按实际页身份写 PNG，重复页明确拒绝', async () => {
    const root = mkdtempSync(join(tmpdir(), 'cogent-js-pages-')), source = join(root, 'source.pdf')
    try {
      const pdf = await PDFDocument.create()
      for (let page = 1; page <= 3; page++) pdf.addPage([100, 80]).drawText(String(page), { x: 10, y: 30, size: 12 })
      writeFileSync(source, await pdf.save())
      const engine = createEngine(undefined)
      const result = await engine.render({ path: source }, join(root, 'unique'), { pages: [3, 1], scale: 0.5 })
      // 100x80 pt 在 96 DPI * 0.5 下对应 ceil(100 * (96/72) * 0.5)=67, ceil(80 * (96/72) * 0.5)=54
      expect(result.details?.pages).toEqual([
        { relPath: 'page-003.png', page: 3, width: 67, height: 54 },
        { relPath: 'page-001.png', page: 1, width: 67, height: 54 }
      ])
      expect(result.details?.rasterEngine).toBe('pdfjs-canvas')
      expect(result.files.map(file => file.relPath)).toEqual(['page-001.png', 'page-003.png'])
      await expect(engine.render({ path: source }, join(root, 'duplicate'), { pages: [2, 2] })).rejects.toThrow('重复页')
    } finally { rmSync(root, { recursive: true, force: true }) }
  })

  it('缺少随包 LibreOffice 时报告 OFFICE_BACKEND_REQUIRED；就绪后转 DOCX→PDF→pdfjs-canvas 光栅', async () => {
    const root = mkdtempSync(join(tmpdir(), 'cogent-uno-mock-'))
    try {
      const docxPath = join(root, 'sample.docx')
      writeFileSync(docxPath, await Packer.toBuffer(new Document({ sections: [{ children: [new Paragraph('Hello')] }] })))
      vi.stubEnv('COGENT_LIBREOFFICE_ROOT', '')
      const noNative = createEngine(undefined)
      expect(noNative.backend).toBe('javascript')
      await expect(noNative.convert({ path: docxPath }, 'pdf', join(root, 'no-native'))).rejects.toMatchObject({ code: 'OFFICE_BACKEND_REQUIRED' })

      const fakeLo = join(root, 'fake-lo')
      mkdirSync(join(fakeLo, 'program'), { recursive: true })
      writeFileSync(join(fakeLo, 'program', process.platform === 'win32' ? 'python.exe' : 'python'), '')
      writeFileSync(join(fakeLo, 'program', 'uno.py'), '')
      vi.stubEnv('COGENT_LIBREOFFICE_ROOT', fakeLo)

      const pdfDoc = await PDFDocument.create()
      pdfDoc.addPage([220, 180]).drawText('Page 1', { x: 20, y: 80, size: 14 })
      pdfDoc.addPage([220, 180]).drawText('Page 2', { x: 20, y: 80, size: 14 })
      const pdfBytes = Buffer.from(await pdfDoc.save())
      const mockUno = {
        convert: vi.fn((_bytes: unknown, _source: unknown, _target: unknown, outputDir: string) => {
          mkdirSync(outputDir, { recursive: true })
          const out = join(outputDir, 'converted.pdf')
          writeFileSync(out, pdfBytes)
          return Promise.resolve({ outputDir, files: [{ path: out, relPath: 'converted.pdf', mime: 'application/pdf', bytes: pdfBytes.length }], backend: 'libreoffice-uno' as const, warnings: [], details: { fieldConverged: true } })
        }),
        dispose: vi.fn(() => Promise.resolve())
      } as unknown as ResidentUnoSession

      const withUno = createEngine(mockUno)
      expect(withUno.backend).toBe('libreoffice-uno')
      const rendered = await withUno.render({ path: docxPath }, join(root, 'out-pages'), { pages: [2], scale: 0.5 })
      expect(rendered.backend).toBe('libreoffice-uno')
      expect(rendered.details).toMatchObject({ totalPages: 2, pageLayout: 'pdf', rasterEngine: 'pdfjs-canvas', sourceFormat: 'docx', fieldConverged: true })
      expect(rendered.details?.pages).toEqual([{ relPath: 'page-002.png', page: 2, width: 147, height: 120 }])
    } finally {
      vi.unstubAllEnvs()
      rmSync(root, { recursive: true, force: true })
    }
  })
})
