/** 目录声明伪造不能绕过实际展开验证；覆盖原始字节直交原生/ExcelJS的入口及只选XML的解析器。 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { strToU8, zipSync } from 'fflate'
import { afterEach, expect, it, vi } from 'vitest'
import { createEngine, type OfficeNativeBackend } from '../../../src/host/runtime/office/engine'
import { parseDocumentModel } from '../../../src/host/runtime/office/document-model'
import { parseAttachment } from '../../../src/host/runtime/attachments/parser'

const roots: string[] = []
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }) })

function forgedArchive(): Buffer {
  const bytes = Buffer.from(zipSync({
    'word/document.xml': strToU8('<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>不能伪装成功</w:t></w:r></w:p></w:body></w:document>'),
    'media/payload.bin': new Uint8Array(32_768).fill(7)
  }))
  const signature = Buffer.from([0x50, 0x4b, 0x01, 0x02])
  const first = bytes.indexOf(signature), second = bytes.indexOf(signature, first + 4)
  const local = bytes.readUInt32LE(second + 42)
  bytes.writeUInt32LE(1, second + 24); bytes.writeUInt32LE(1, local + 22)
  return bytes
}
function fixture(extension: string): string {
  const root = mkdtempSync(join(tmpdir(), 'cogent-office-zip-')); roots.push(root)
  const path = join(root, 'input.' + extension); writeFileSync(path, forgedArchive()); return path
}

it.each(['convert', 'render', 'recalculate'] as const)('%s 在调用原生后端前验证完整OOXML的真实成员', async operation => {
  const path = fixture(operation === 'recalculate' ? 'xlsx' : 'docx')
  const convert = vi.fn<OfficeNativeBackend['convert']>(), render = vi.fn<OfficeNativeBackend['render']>(), recalculate = vi.fn<OfficeNativeBackend['recalculate']>()
  const native: OfficeNativeBackend = { name: 'libreoffice-kit', convert, render, recalculate }
  const engine = createEngine(native), output = join(path, '..', 'output')
  const result = operation === 'convert' ? engine.convert({ path }, 'pdf', output)
    : operation === 'render' ? engine.render({ path }, output, {}) : engine.recalculate({ path }, output)
  await expect(result).rejects.toMatchObject({ code: 'OFFICE_CORRUPT' })
  expect(convert).not.toHaveBeenCalled(); expect(render).not.toHaveBeenCalled(); expect(recalculate).not.toHaveBeenCalled()
})

it('ExcelJS分支与只留XML的模型/附件解析也验证未选媒体的真实长度', async () => {
  const path = fixture('xlsx'), engine = createEngine(undefined)
  await expect(engine.convert({ path }, 'json', join(path, '..', 'output'))).rejects.toMatchObject({ code: 'OFFICE_CORRUPT' })
  await expect(parseDocumentModel(forgedArchive(), 'docx')).rejects.toMatchObject({ code: 'OFFICE_CORRUPT' })
  await expect(parseAttachment({ path, name: 'input.docx', cursor: 0 })).rejects.toMatchObject({ code: 'corrupt' })
})

it('伪装PDF的ZIP在进入会嗅探内容的原生转换/渲染前也会校验', async () => {
  const path = fixture('pdf'), convert = vi.fn<OfficeNativeBackend['convert']>(), render = vi.fn<OfficeNativeBackend['render']>()
  const engine = createEngine({ name: 'libreoffice-kit', convert, render, recalculate: vi.fn() })
  await expect(engine.convert({ path }, 'docx', join(path, '..', 'converted'))).rejects.toMatchObject({ code: 'OFFICE_CORRUPT' })
  await expect(engine.render({ path }, join(path, '..', 'rendered'), {})).rejects.toMatchObject({ code: 'OFFICE_CORRUPT' })
  expect(convert).not.toHaveBeenCalled(); expect(render).not.toHaveBeenCalled()
})
