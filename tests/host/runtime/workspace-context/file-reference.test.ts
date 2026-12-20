import { describe, expect, it } from 'vitest'
import { parseFileReferenceTarget, parseReferenceInput, REFERENCE_LIMIT, supportedReferenceSources, type FileReferenceSource } from '../../../../src/protocol'
import { formatReferenceDetails } from '../../../../src/host/runtime/workspace-context/references'

const content = 'a'.repeat(64), origin = 'b'.repeat(64)
const target = { kind: 'code', start: 0, end: 4, line: 1, endLine: 1, context: 'c'.repeat(64) } as const
const source: FileReferenceSource = { kind: 'file', tabId: 'file-fixture', content, origin, anchor: '第 1 行', target }
const item = { refId: 'file-quote', at: 2, capturedAt: 3, label: 'contract.ts', excerpt: '合成条款', source }

describe('文件与差异引用', () => {
  it('保留本机定位，模型仅收到文件名、行、选文和差异侧', () => {
    const input = parseReferenceInput({ version: 1, items: [
      { ...item, source: { ...item.source, path: 'D:/private/test.ts', anchor: '伪造位置' } },
      { ...item, refId: 'diff-quote', source: { kind: 'diff', tabId: 'diff-fixture', turnId: 'turn-fixture',
        revision: 7, changeId: 'change-fixture', side: 'before', content, target } }
    ] }, '😀说明')!
    expect(input.items[0].source).toEqual(source)
    const model = formatReferenceDetails(input)
    expect(model).toContain('合成条款')
    expect(model).toContain('修改前 · 第 1 行')
    for (const internal of [content, origin, source.tabId, target.context, 'D:/private', 'turn-fixture', 'change-fixture', '伪造位置'])
      expect(model).not.toContain(internal)
  })

  it('纯区域依赖配图，坏坐标、重复业务键和超大选区整条拒绝', () => {
    const region = { kind: 'region', surface: 'pdf', page: 1, x: 0.2, y: 0.3, width: 0.5, height: 0.7 } as const
    const quote = { ...item, at: 0, excerpt: '', source: { ...source, target: region } }
    expect(parseReferenceInput({ version: 1, items: [quote] }, '')).toBeUndefined()
    expect(parseReferenceInput({ version: 1, items: [{ ...quote, image: {
      kind: 'selection', attachmentId: 'a'.repeat(36)
    } }] }, '')?.items).toHaveLength(1)
    expect(parseFileReferenceTarget({ ...region, x: NaN })).toBeUndefined()
    const cells = { kind: 'cells', sheet: '费用', row: 8, endRow: 9, column: 1, endColumn: 2 }
    expect(parseFileReferenceTarget({ ...cells, endRow: 1_048_577 })).toBeUndefined()
    expect(parseFileReferenceTarget({ ...cells, endColumn: 1024 })).toBeUndefined()
    expect(parseFileReferenceTarget({ ...cells, evidence: { column: 1, rows: [
      { key: origin, fields: [content, null] }, { key: origin, fields: [content, content] }
    ] } })).toBeUndefined()
  })

  it('旧 Host 的缺字段、空列表和新来源分别生效', () => {
    expect(supportedReferenceSources({})).toEqual([])
    expect(supportedReferenceSources({ workspaceContextVersion: 1 })).toEqual(['office', 'mcp-app'])
    expect(supportedReferenceSources({ workspaceContextVersion: 1, workspaceReferenceSources: [] })).toEqual([])
    expect(supportedReferenceSources({ workspaceContextVersion: 1, workspaceReferenceSources: ['web', 'file'] })).toEqual(['web', 'file'])
  })

  it('纯引用可发送，按序列化字节拒绝多字节超限和超额项目', () => {
    const blank = { version: 1, items: [{ ...item, at: 0, excerpt: '' }] }
    const fixedBytes = Buffer.byteLength(JSON.stringify(blank))
    const letters = Math.floor((REFERENCE_LIMIT.bytes - fixedBytes) / 3)
    const spare = REFERENCE_LIMIT.bytes - fixedBytes - letters * 3
    const excerpt = '中'.repeat(letters) + 'a'.repeat(spare)
    const exact = { ...blank, items: [{ ...blank.items[0], excerpt }] }
    expect(Buffer.byteLength(JSON.stringify(exact))).toBe(64 * 1024)
    expect(parseReferenceInput(exact, '')).toEqual(exact)
    expect(parseReferenceInput({ ...exact, items: [{ ...exact.items[0], excerpt: excerpt + 'a' }] }, '')).toBeUndefined()

    const items = Array.from({ length: 17 }, (_, i) => ({ ...item, refId: 'file-' + i, at: 0 }))
    expect(parseReferenceInput({ version: 1, items: items.slice(0, 16) }, '')?.items).toHaveLength(16)
    expect(parseReferenceInput({ version: 1, items }, '')).toBeUndefined()
    expect(parseReferenceInput({ version: 1, items: [{ ...item, at: 1 }] }, '😀')).toBeUndefined()
  })

  it('工作表遗漏位置只能是有序且唯一的范围内偏移，至少保留一格', () => {
    const cells = { kind: 'cells', sheet: '费用', row: 8, endRow: 9, column: 1, endColumn: 2 }
    expect(parseFileReferenceTarget({ ...cells, omitted: [1, 3] })).toEqual({ ...cells, omitted: [1, 3] })
    for (const omitted of [[-1], [4], [0.5], [1, 1], [2, 1], [0, 1, 2, 3]])
      expect(parseFileReferenceTarget({ ...cells, omitted })).toBeUndefined()
    expect(parseFileReferenceTarget({ ...cells, omitted: [1], evidence: { column: 1, rows: [
      { key: origin, fields: [content, content] }, { key: content, fields: [origin, content] }
    ] } })).toBeUndefined()
  })
})
