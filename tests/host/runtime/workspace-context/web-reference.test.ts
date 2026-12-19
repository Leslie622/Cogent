/** 网页位置只供本机回跳，历史完整保留，模型只见用户确认的材料。 */
import { describe, expect, it } from 'vitest'
import { parseReferenceInput, parseWebReferenceSource, type WebReferenceSource } from '../../../../src/protocol'
import { formatReferenceDetails } from '../../../../src/host/runtime/workspace-context/references'

const A = 'a'.repeat(32), B = 'b'.repeat(32), C = 'c'.repeat(32), D = 'd'.repeat(32)
const source: WebReferenceSource = {
  kind: 'web', tabId: 'desktop-browser-tab-A', viewId: 'desktop-instance-A', anchor: '差旅 / 保存草稿',
  page: A, document: C, content: D, frames: [B],
  target: { kind: 'element', tag: 'button', identity: B, context: C, key: A }
}
const make = (source: WebReferenceSource) => ({
  version: 1 as const, items: [{ refId: 'reference-1', label: '验收页', excerpt: 'font-size 16px', source, at: 1, capturedAt: 100 }]
})

describe('网页引用 wire 与模型投影', () => {
  it('解析只保留明确定义的字段并保留本机定位，模型投影不带实例、页面或框架标记', () => {
    const untrusted = { ...source, url: 'https://example.test/private', target: { ...source.target, html: '<input>' } }
    const input = parseReferenceInput(make(untrusted), '甲乙')!
    expect(input.items[0].source).toEqual(source)
    const projection = formatReferenceDetails(input)
    expect(projection).toContain('保存草稿')
    expect(projection).toContain('font-size 16px')
    for (const privateValue of [source.tabId, source.viewId, A, B, C, D, 'example.test', '<input>'])
      expect(projection).not.toContain(privateValue)
  })

  it('支持继续查看旧引用快照，校验新引用的内容指纹', () => {
    const { content: _content, ...older } = source
    expect(parseWebReferenceSource(older)).toEqual(older)
    expect(parseWebReferenceSource({ ...source, content: '原始页面文字' })).toBeUndefined()
  })

  it('拒绝无授权附件的纯区域、过深框架和非有限几何', () => {
    const region = { ...source, target: { kind: 'region' as const } }
    expect(parseReferenceInput(make(region), '甲乙')).toBeUndefined()
    expect(parseWebReferenceSource({ ...source, frames: Array.from({ length: 9 }, () => A) })).toBeUndefined()
    expect(parseWebReferenceSource({ ...region, target: { kind: 'region', container: source.target,
      box: { x: 0, y: 0, width: Number.NaN, height: 1 }, layout: A } })).toBeUndefined()
  })
})
