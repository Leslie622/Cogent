/** 重启对账只追加已受理的用户输入和缺失元数据。模型不会因此重新启动。 */
import { closeSync, fsyncSync, mkdirSync, openSync } from 'node:fs'
import { join } from 'node:path'
import { SessionManager as PiSessionManager, type SessionEntry } from '@earendil-works/pi-coding-agent'
import type { AgentMessage } from '@earendil-works/pi-agent-core'
import { REFERENCE_ENTRY, REFERENCE_MEDIA_ENTRY } from '../../protocol'
import type { AttachmentSubmissions } from '../runtime/attachments/submissions'
import { writeAtomicFileSync } from '../../node/atomic-file'
import { formatReferenceDetails, formatReferenceText, hasRequestedReferencePictures, markReferenceInput, referenceTurn } from '../runtime/workspace-context/references'
import { userMessageText } from '../runtime/message-projection'
import { PI_AGENT_DIR_NAME, piSessionDir, readTranscriptEntries } from './transcript'
import { migrateLegacyTranscript } from './transcript-authority'

export function syncTranscript(file: string | undefined): void {
  if (file === undefined) throw new Error('用户输入转录尚未创建')
  const descriptor = openSync(file, 'r+')
  try { fsyncSync(descriptor) } finally { closeSync(descriptor) }
}

export function recoverReferenceInputs(submissions: AttachmentSubmissions, cwd: string, hostRoot: string, sessionId: string,
  options: { legacy?: AgentMessage[]; activeInputId?: string } = {}): void {
  const pending = submissions.list(sessionId).flatMap(record => {
    if (record.turnId === options.activeInputId) return []
    try {
      const input = submissions.pending(record)
      return input === undefined ? [] : [{ record, input }]
    } catch (error) {
      process.stderr.write(`[host] 单条引用输入待恢复（${sessionId}/${record.turnId}）：${String(error)}\n`)
      return []
    }
  }).sort((a, b) => a.input.timestamp - b.input.timestamp)
  if (pending.length === 0) return
  if (options.legacy !== undefined) migrateLegacyTranscript(cwd, hostRoot, sessionId, options.legacy)
  const dir = piSessionDir(cwd, join(hostRoot, PI_AGENT_DIR_NAME))
  const existing = PiSessionManager.findById(cwd, sessionId, dir)
  const original = existing === undefined ? undefined : readTranscriptEntries(existing, sessionId, true)
  const manager = PiSessionManager.inMemory(cwd, { id: sessionId }, original?.entries)
  const header = manager.getHeader()
  if (header === null || header.id !== sessionId) throw new Error('引用恢复无法核对转录身份')
  const file = existing ?? join(dir, `${header.timestamp.replace(/[:.]/g, '-')}_${sessionId}.jsonl`)
  const initialLength = manager.getEntries().length
  const confirmed: string[] = []
  const ownsMetadata = (entry: SessionEntry, type: string, userEntryId: string): boolean =>
    entry.type === 'custom' && entry.customType === type && typeof entry.data === 'object' &&
    entry.data !== null && 'userEntryId' in entry.data && entry.data.userEntryId === userEntryId
  for (const { record, input } of pending) {
    const branch = manager.getBranch()
    const matches = manager.getEntries().filter(entry => entry.type === 'message' && entry.message.role === 'user' &&
      referenceTurn(userMessageText(entry.message.content)) === record.turnId)
    if (matches.length > 1 || (matches.length === 1 && !branch.some(entry => entry.id === matches[0].id))) {
      process.stderr.write(`[host] 引用恢复缺少唯一的当前用户条目（${sessionId}/${record.turnId}）\n`)
      continue
    }
    const cooked = formatReferenceText(input.text, input.references) + formatReferenceDetails(input.references)
    const userEntryId = matches[0]?.id ?? manager.appendMessage({
      role: 'user', timestamp: input.timestamp,
      content: markReferenceInput(record.turnId, cooked)
    })
    const add = (kind: string, data: object): void => {
      if (!branch.some(entry => ownsMetadata(entry, kind, userEntryId))) {
        manager.appendCustomEntry(kind, { version: 1, userEntryId, ...data })
      }
    }
    add(REFERENCE_ENTRY, { inputId: record.turnId, text: input.text, references: input.references })
    if (hasRequestedReferencePictures(input.references)) add(REFERENCE_MEDIA_ENTRY, {})
    if (input.attachments.length > 0 || input.directories.length > 0) add('cogent.attachment-input.v1', {
      inputId: record.turnId, text: input.text, attachments: input.attachments, directories: input.directories
    })
    if (input.skills?.length || input.command) add('cogent.skill-input.v1', { text: input.text, skills: input.skills, command: input.command })
    if (input.mcpResources?.length || input.mcpPrompts?.length) add('cogent.mcp-input.v1', { text: input.text, resources: input.mcpResources, prompts: input.mcpPrompts })
    if (input.namedAgent !== undefined) add('cogent.agent-input.v1', { text: input.text, type: input.namedAgent })
    add('cogent.file-context.v1', { turnId: record.turnId, cwd: input.cwd, roots: input.roots, platform: process.platform })
    confirmed.push(record.turnId)
  }
  if (confirmed.length === 0) return
  if (manager.getEntries().length !== initialLength || original?.tail !== undefined) {
    mkdirSync(dir, { recursive: true })
    if (original?.tail !== undefined) writeAtomicFileSync(file + '.incomplete', original.tail)
    writeAtomicFileSync(file, [header, ...manager.getEntries()].map(entry => JSON.stringify(entry) + '\n').join(''))
  }
  for (const inputId of confirmed) submissions.confirmed(sessionId, inputId)
}
