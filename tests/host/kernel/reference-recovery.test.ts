import { appendFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { SessionManager as PiSessionManager } from '@earendil-works/pi-coding-agent'
import { afterEach, expect, it } from 'vitest'
import { AttachmentSubmissions, inputSignature, type AcceptedReferenceInput } from '../../../src/host/runtime/attachments/submissions'
import { markReferenceInput } from '../../../src/host/runtime/workspace-context/references'
import { recoverReferenceInputs } from '../../../src/host/kernel/reference-recovery'
import { findPiTranscriptFile, PI_AGENT_DIR_NAME, piSessionDir, readPiTranscript } from '../../../src/host/kernel/transcript'
import { toChatMessages } from '../../../src/host/runtime/message-projection'

const roots: string[] = []
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }) })

function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'cogent-reference-recovery-'))
  roots.push(root)
  const submissions = new AttachmentSubmissions(root)
  const input: AcceptedReferenceInput = { text: '比较。', timestamp: 1, attachments: [], directories: [], cwd: root, roots: [root],
    references: { version: 1, items: [{ at: 2, refId: 'ref', label: '合同', capturedAt: 1, excerpt: '验收后付款',
      source: { kind: 'mcp-app', server: 'fixture', resourceLabel: '合同' } }] } }
  return { root, submissions, input, dir: piSessionDir(root, join(root, PI_AGENT_DIR_NAME)) }
}

it('末尾中断时保留已写入的用户条目，补齐元数据并原子对账，不重复写用户消息', () => {
  const { root, submissions, input, dir } = fixture()
  const id = 'partial-entry', turnId = 'turn-one'
  submissions.publish(id, { turnId, runId: 'run-one' }, inputSignature(input), input)
  const manager = PiSessionManager.create(root, dir, { id })
  const entryId = manager.appendMessage({ role: 'user', timestamp: 1, content: markReferenceInput(turnId, '比较〔引用 1〕。') })
  const path = manager.getSessionFile()!
  const truncated = '{"type":"custom","customType":"cogent.reference-in'
  appendFileSync(path, truncated)
  const record = join(root, 'attachments', 'v1', 'submissions', id, 'bad-record.json')
  writeFileSync(record, '{bad')
  const restarted = new AttachmentSubmissions(root)
  recoverReferenceInputs(restarted, root, root, id)
  expect(toChatMessages(readPiTranscript(root, root, id)!)).toMatchObject([{ content: input.text, references: input.references, sources: [{ id: entryId }] }])
  expect(restarted.get(id, turnId)?.pending).toBeUndefined()
  expect(readFileSync(path + '.incomplete', 'utf8')).toBe(truncated)
  const saved = readFileSync(path, 'utf8')
  recoverReferenceInputs(restarted, root, root, id)
  expect(readFileSync(path, 'utf8')).toBe(saved)
})

it('受理后尚未写用户条目可以恢复，并保留同文不同输入的各自引用', () => {
  const { root, submissions, input } = fixture()
  const sessionId = 'unstarted'
  submissions.publish(sessionId, { turnId: 'one', runId: 'run-one' }, inputSignature(input), input)
  const second = { ...input, timestamp: 2, references: { ...input.references, items: [{ ...input.references.items[0], excerpt: '发货后付款' }] } }
  submissions.publish(sessionId, { turnId: 'two', runId: 'run-two' }, inputSignature(second), second)
  expect(findPiTranscriptFile(root, root, sessionId)).toBeUndefined()
  recoverReferenceInputs(submissions, root, root, sessionId)
  const messages = toChatMessages(readPiTranscript(root, root, sessionId)!)
  expect(messages).toHaveLength(2)
  expect(messages.map(message => message.references?.items[0].excerpt)).toEqual(['验收后付款', '发货后付款'])
  expect(messages.map(message => message.turnId)).toEqual(['one', 'two'])
})

it('恢复时保留旧转录，暂缓本轮仍会由 pi 接管的输入', () => {
  const { root, submissions, input } = fixture()
  const sessionId = 'legacy-pending'
  submissions.publish(sessionId, { turnId: 'failed', runId: 'run-failed' }, inputSignature(input), input)
  submissions.publish(sessionId, { turnId: 'active', runId: 'run-active' }, inputSignature(input), input)
  recoverReferenceInputs(submissions, root, root, sessionId, {
    legacy: [{ role: 'user', timestamp: 0, content: '原有正文' }],
    activeInputId: 'active'
  })
  expect(toChatMessages(readPiTranscript(root, root, sessionId)!).map(message => message.content)).toEqual(['原有正文', input.text])
  expect(submissions.get(sessionId, 'failed')?.pending).toBeUndefined()
  expect(submissions.get(sessionId, 'active')?.pending).toBeDefined()
})
