/** C2仅按owner登记的同源新页替代；有效投影与文字裁剪共同生成一条替换，不丢已有编辑。 */
import { createHash } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import type { AssistantMessage } from '@earendil-works/pi-ai'
import { buildSessionProjection, SessionManager, type SessionEntry } from '@earendil-works/pi-coding-agent'
import { planContextGovernance } from '../../../../src/host/runtime/compaction'
import { buildPreviewHistoryFromBranch, OfficePreviewHistory, type OfficePreviewEvent } from '../../../../src/host/runtime/office/candidates/preview-history'

const data = Buffer.from('old PNG').toString('base64'), sha256 = createHash('sha256').update(Buffer.from(data, 'base64')).digest('hex')
function result(id: string, toolName = 'office_render', callId = 'old', text = 'effective prior edit') {
  const message = { role: 'toolResult' as const, toolName, toolCallId: callId, content: [{ type: 'text' as const, text }, { type: 'image' as const, data, mimeType: 'image/png' }], isError: false, timestamp: 1 }
  return { sourceEntry: { type: 'message', id, parentId: null, timestamp: new Date(1).toISOString(), message } as SessionEntry, messages: [message] }
}
const replacement = [{ callId: 'old', images: [{ sha256, page: 1 }], replacementCandidateId: 'new', reviewCallId: 'review-new' }]
const review = () => result('review', 'office_review', 'review-new')
function assistantEntry(id: string, stopReason: 'stop' | 'error' | 'aborted' = 'stop'): Extract<SessionEntry, { type: 'message' }> & { message: AssistantMessage } {
  return { type: 'message', id, parentId: null, timestamp: new Date(1).toISOString(), message: {
    role: 'assistant', content: [{ type: 'text', text: 'reviewed images' }], provider: 'mock', model: 'image', api: 'openai-completions', stopReason, timestamp: 1,
    usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } }
  } }
}
function eventEntries(events: OfficePreviewEvent[]): SessionEntry[] {
  const entries: SessionEntry[] = []
  for (const event of events) {
    if (event.kind === 'model_delivered') entries.push(assistantEntry(event.assistantEntryId))
    entries.push({ type: 'custom', id: `event-${entries.length}`, parentId: null, timestamp: new Date(1).toISOString(), customType: 'cogent.office-preview.v1', data: event })
  }
  return entries.map((entry, index) => ({ ...entry, parentId: index === 0 ? null : entries[index - 1].id }))
}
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
    history.modelDelivered('s', 'new')
    history.reviewed('s', 'v2', 'review-new')
    expect(history.replacements('s')).toEqual([{ callId: 'old', images: [{ sha256, page: 1 }], replacementCandidateId: 'v2', reviewCallId: 'review-new', replacementImages: [{ callId: 'new', sha256: 'new', page: 1 }] }])
    expect(history.replacements('other')).toEqual([])
    history.release('s'); expect(history.replacements('s')).toEqual([])
  })
  it('按活动分支原序重建完整送达/终审链；缺模型确认、回退、损坏事件均不能误折', () => {
    const oldSha = 'a'.repeat(64), newSha = 'b'.repeat(64)
    const delivered = (candidateId: string, imageSha: string, fileSha256: string): OfficePreviewEvent => ({ version: 1, kind: 'delivered', candidateId,
      chain: 'doc', fileSha256, callId: candidateId, receiptId: candidateId, total: 1, images: [{ page: 1, sha256: imageSha }] })
    const events: OfficePreviewEvent[] = [delivered('old', oldSha, oldSha), delivered('new', newSha, newSha),
      { version: 1, kind: 'model_delivered', candidateId: 'new', callId: 'new', receiptId: 'new', assistantEntryId: 'assistant' },
      { version: 1, kind: 'reviewed', candidateId: 'new', reviewCallId: 'review-new' }]
    const entries = eventEntries(events)
    expect(buildPreviewHistoryFromBranch('s', entries).replacements('s')).toHaveLength(1)
    expect(buildPreviewHistoryFromBranch('s', entries.slice(0, 2)).replacements('s')).toEqual([])
    expect(buildPreviewHistoryFromBranch('s', [entries[0], entries[1], entries[2], entries[4]]).replacements('s')).toEqual([])
    // 早到的 reviewed 不能在后续 model_delivered 时被倒序补认。
    expect(buildPreviewHistoryFromBranch('s', [entries[0], entries[1], entries[2], entries[4], entries[3]]).replacements('s')).toEqual([])
    const diagnostics: string[] = []
    const bad: SessionEntry = { type: 'custom', id: 'bad', parentId: null, timestamp: new Date(0).toISOString(), customType: 'cogent.office-preview.v1', data: { ...events[0], images: [{ page: -1, sha256: newSha }] } }
    expect(buildPreviewHistoryFromBranch('s', [bad], [], message => diagnostics.push(message)).replacements('s')).toEqual([])
    expect(diagnostics).toHaveLength(1)
  })
  it('512条上限按完整候选组裁剪且保持原分支顺序，不拆散模型送达与审阅记录', () => {
    const hash = (value: string) => createHash('sha256').update(value).digest('hex'), entries: SessionEntry[] = []
    for (let index = 0; index < 180; index++) {
      const candidateId = `v${index}`, events: OfficePreviewEvent[] = [
        { version: 1, kind: 'delivered', candidateId, chain: 'doc', fileSha256: hash(candidateId), callId: candidateId, receiptId: candidateId, total: 1, images: [{ page: 1, sha256: hash(candidateId) }] },
        { version: 1, kind: 'model_delivered', candidateId, callId: candidateId, receiptId: candidateId, assistantEntryId: `assistant-${index}` },
        { version: 1, kind: 'reviewed', candidateId, reviewCallId: `review-${index}` }
      ]
      for (const event of events) {
        if (event.kind === 'model_delivered') entries.push({ ...assistantEntry(event.assistantEntryId), parentId: entries.at(-1)?.id ?? null })
        entries.push({ type: 'custom', id: String(entries.length), parentId: entries.at(-1)?.id ?? null,
          timestamp: new Date(entries.length).toISOString(), customType: 'cogent.office-preview.v1', data: event })
      }
    }
    const replacements = buildPreviewHistoryFromBranch('s', entries).replacements('s')
    expect(replacements).toHaveLength(169)
    expect(replacements[0].callId).toBe('v10')
    expect(replacements.every(item => item.replacementCandidateId === 'v179')).toBe(true)
  })
  it.each(['missing', 'other-branch', 'future', 'error', 'aborted'] as const)('送达标记引用%s assistant时保守保留旧图', state => {
    const delivered = (candidateId: string, hash: string): OfficePreviewEvent => ({ version: 1, kind: 'delivered', candidateId,
      chain: 'doc', fileSha256: hash, callId: candidateId, receiptId: candidateId, total: 1, images: [{ page: 1, sha256: hash }] })
    const entries = eventEntries([delivered('old', 'a'.repeat(64)), delivered('new', 'b'.repeat(64)),
      { version: 1, kind: 'model_delivered', candidateId: 'new', callId: 'new', receiptId: 'new', assistantEntryId: 'assistant' },
      { version: 1, kind: 'reviewed', candidateId: 'new', reviewCallId: 'review-new' }])
    let branch = entries
    if (state === 'missing' || state === 'other-branch') branch = entries.filter(entry => entry.id !== 'assistant')
    else if (state === 'future') branch = [entries[0], entries[1], entries[3], entries[2], entries[4]]
    else branch = entries.map(entry => entry.id === 'assistant' ? assistantEntry('assistant', state) : entry)
    const diagnostics: string[] = []
    expect(buildPreviewHistoryFromBranch('s', branch, [], message => diagnostics.push(message)).replacements('s')).toEqual([])
    expect(diagnostics).toHaveLength(1)
  })
  it('真实JSONL重开后仍能关联前序成功assistant并恢复C2来源链', () => {
    const root = mkdtempSync(join(tmpdir(), 'cogent-c2-restart-'))
    try {
      const manager = SessionManager.create(root, root)
      const delivered = (candidateId: string, hash: string): OfficePreviewEvent => ({ version: 1, kind: 'delivered', candidateId,
        chain: 'doc', fileSha256: hash, callId: candidateId, receiptId: candidateId, total: 1, images: [{ page: 1, sha256: hash }] })
      manager.appendCustomEntry('cogent.office-preview.v1', delivered('old', 'a'.repeat(64)))
      manager.appendCustomEntry('cogent.office-preview.v1', delivered('new', 'b'.repeat(64)))
      const assistant = assistantEntry('temporary')
      const id = manager.appendMessage(assistant.message)
      manager.appendCustomEntry('cogent.office-preview.v1', { version: 1, kind: 'model_delivered', candidateId: 'new', callId: 'new', receiptId: 'new', assistantEntryId: id })
      manager.appendCustomEntry('cogent.office-preview.v1', { version: 1, kind: 'reviewed', candidateId: 'new', reviewCallId: 'review-new' })
      const path = manager.getSessionFile()
      if (path === undefined) throw new Error('fixture没有JSONL')
      const reopened = SessionManager.open(path, root)
      expect(buildPreviewHistoryFromBranch('s', reopened.getBranch()).replacements('s')).toMatchObject([{ callId: 'old', replacementCandidateId: 'new' }])
      expect(buildPreviewHistoryFromBranch('s', reopened.getBranch().filter(entry => entry.id !== id)).replacements('s')).toEqual([])
    } finally { rmSync(root, { recursive: true, force: true }) }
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
