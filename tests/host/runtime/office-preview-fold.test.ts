/** C2仅按owner登记的同源新页替代；有效投影与文字裁剪共同生成一条替换，不丢已有编辑。 */
import { createHash } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { buildSessionProjection, type SessionEntry } from '@earendil-works/pi-coding-agent'
import { planContextGovernance } from '../../../src/host/runtime/compaction'
import { OfficePreviewHistory } from '../../../src/host/runtime/office/candidates/preview-history'

const data = Buffer.from('old PNG').toString('base64'), sha256 = createHash('sha256').update(Buffer.from(data, 'base64')).digest('hex')
function result(id: string, toolName = 'office_render', callId = 'old', text = 'effective prior edit') {
  const message = { role: 'toolResult' as const, toolName, toolCallId: callId, content: [{ type: 'text' as const, text }, { type: 'image' as const, data, mimeType: 'image/png' }], isError: false, timestamp: 1 }
  return { sourceEntry: { type: 'message', id, parentId: null, timestamp: new Date(1).toISOString(), message } as SessionEntry, messages: [message] }
}
const replacement = [{ callId: 'old', images: [{ sha256, page: 1 }], replacementCandidateId: 'new', reviewCallId: 'review-new' }]
const review = () => result('review', 'office_review', 'review-new')
describe('office来源同页旧图折叠', () => {
  it('只替代当前有效office页图，保护read/MCP/用户图片和未检页；独立开关生效', () => {
    const office = result('office'), read = result('reference', 'read'), mcp = result('mcp', 'mcp__vision'), unreviewed = result('unreviewed', 'office_render', 'unreviewed')
    const projection = { entries: [office, read, mcp, unreviewed, review()] }
    const plan = planContextGovernance(projection, replacement, { pruneText: false, foldImages: true })
    expect(plan.edits).toHaveLength(1); expect(plan.edits[0].targetId).toBe('office')
    expect(plan.edits[0].content[0]).toEqual({ type: 'text', text: 'effective prior edit' })
    expect(plan.edits[0].content[1].type).toBe('text')
    expect(plan.edits[0].content[1].type === 'text' && plan.edits[0].content[1].text).toContain('第 1 页')
    expect(plan.foldedImages).toBe(1); expect(plan.savedImageBytes).toBe(Buffer.from(data, 'base64').length)
    expect(planContextGovernance(projection, replacement, { pruneText: false, foldImages: false }).edits).toEqual([])
  })
  it('文字与图片只合成一个target替换，使用已编辑投影而非raw旧content', () => {
    const entry = result('office', 'office_render', 'old', 'effective '.repeat(3000))
    const plan = planContextGovernance({ entries: [entry, review()] }, replacement, { pruneText: true, foldImages: true, text: { keepRecentToolRounds: 0, minTokenSavings: 1 } })
    expect(plan.edits).toHaveLength(1)
    expect(plan.edits[0].content.every(block => block.type === 'text')).toBe(true)
    expect(plan.edits[0].content[0].type === 'text' && plan.edits[0].content[0].text).toContain('已裁剪')
    expect(plan.foldedImages).toBe(1)
  })
  it('新版本实际送达并最终审阅通过之前不替代，跨会话/跨链/未检页保护', () => {
    const history = new OfficePreviewHistory()
    history.delivered({ sessionId: 's', candidateId: 'v1', chain: 'doc', fileSha256: 'a', callId: 'old', images: [{ sha256, page: 1 }, { sha256: 'page2', page: 2 }] })
    history.delivered({ sessionId: 's', candidateId: 'other', chain: 'reference', fileSha256: 'b', callId: 'other', images: [{ sha256: 'ref', page: 2 }] }); history.reviewed('s', 'other', 'review-other')
    history.delivered({ sessionId: 's', candidateId: 'v2', chain: 'doc', fileSha256: 'b', callId: 'new', images: [{ sha256: 'new', page: 1 }] })
    expect(history.replacements('s')).toEqual([])
    history.reviewed('s', 'v2', 'review-new')
    expect(history.replacements('s')).toEqual([{ callId: 'old', images: [{ sha256, page: 1 }], replacementCandidateId: 'v2', reviewCallId: 'review-new' }])
    expect(history.replacements('other')).toEqual([])
    history.release('s'); expect(history.replacements('s')).toEqual([])
  })
  it('pi实际投影保留最新文字context_edit与compaction保留区，回退分支没有新审阅时不裁图', () => {
    const raw = result('raw', 'office_render', 'old', 'RAW MUST NOT RESTORE').sourceEntry
    const edited: SessionEntry = { type: 'context_edit', id: 'edited', parentId: raw.id, timestamp: new Date(2).toISOString(), targetId: raw.id,
      replacement: { content: [{ type: 'text', text: 'already shortened' }, { type: 'image', data, mimeType: 'image/png' }] } }
    const confirmed = { ...review().sourceEntry, parentId: edited.id }
    const compacted: SessionEntry = { type: 'compaction', id: 'compact', parentId: confirmed.id, timestamp: new Date(3).toISOString(), summary: 'keep active', firstKeptEntryId: raw.id, tokensBefore: 100 }
    const branch = [raw, edited, confirmed, compacted]
    const projection = buildSessionProjection(branch, compacted.id)
    const plan = planContextGovernance(projection, replacement, { pruneText: false, foldImages: true })
    expect(plan.edits).toHaveLength(1)
    expect(plan.edits[0].content[0]).toEqual({ type: 'text', text: 'already shortened' })
    expect(JSON.stringify(plan)).not.toContain('RAW MUST NOT RESTORE')
    const rollback = buildSessionProjection(branch, edited.id)
    expect(planContextGovernance(rollback, replacement, { pruneText: false, foldImages: true }).edits).toEqual([])
  })
})
