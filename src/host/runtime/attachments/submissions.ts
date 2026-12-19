/** 受理记录是附件、目录和引用共用的持久提交点。 */
import { createHash } from 'node:crypto'
import { mkdirSync, readFileSync, readdirSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import {
  isReferenceImageId, isWorkspaceId, parseReferenceInput, type AgentSubmitParams
} from '../../../protocol'
import { writeAtomicFileSync } from '../../../node/atomic-file'
import { isAttachmentRef, isDirectoryRef, type AttachmentRef, type DirectoryRef } from '../../../shared/attachments'

export interface AcceptedReferenceInput {
  text: string
  timestamp: number
  references: NonNullable<AgentSubmitParams['references']>
  attachments: AttachmentRef[]
  directories: DirectoryRef[]
  cwd: string
  roots: string[]
  skills?: AgentSubmitParams['skills']
  command?: AgentSubmitParams['command']
  mcpResources?: AgentSubmitParams['mcpResources']
  mcpPrompts?: AgentSubmitParams['mcpPrompts']
  namedAgent?: string
}

interface SubmissionRecord {
  version: 1
  runId: string
  turnId: string
  signature: string
  attachmentIds: string[]
  directoryIds: string[]
  pending?: AcceptedReferenceInput
}

export const inputSignature = (input: object): string => createHash('sha256').update(JSON.stringify(input)).digest('hex')

export class AttachmentSubmissions {
  private readonly root: string
  private readonly attachmentOwners = new Map<string, Set<string>>()
  constructor(hostRoot: string) {
    this.root = join(hostRoot, 'attachments', 'v1', 'submissions')
    mkdirSync(this.root, { recursive: true })
    for (const entry of readdirSync(this.root, { withFileTypes: true })) {
      if (entry.isDirectory() && isWorkspaceId(entry.name)) {
        for (const record of this.list(entry.name)) this.index(entry.name, record)
      }
    }
  }

  private path(sessionId: string, inputId?: string): string {
    if (!isWorkspaceId(sessionId) || (inputId !== undefined && !isWorkspaceId(inputId))) throw new Error('提交身份不合法')
    return inputId === undefined ? join(this.root, sessionId) : join(this.root, sessionId, `${inputId}.json`)
  }

  get(sessionId: string, inputId: string): SubmissionRecord | undefined {
    let raw: unknown
    try { raw = JSON.parse(readFileSync(this.path(sessionId, inputId), 'utf8')) }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return
      throw error
    }
    const record = raw as Partial<SubmissionRecord> | null
    if (record?.version !== 1 || record.turnId !== inputId || !isWorkspaceId(record.runId) ||
        typeof record.signature !== 'string' || !/^[a-f0-9]{64}$/.test(record.signature) ||
        !Array.isArray(record.attachmentIds) || !record.attachmentIds.every(isReferenceImageId) ||
        !Array.isArray(record.directoryIds) || !record.directoryIds.every(isReferenceImageId))
      throw new Error('发送记录损坏')
    return record as SubmissionRecord
  }

  pending(record: SubmissionRecord): AcceptedReferenceInput | undefined {
    const raw: unknown = record.pending
    if (raw === undefined) return
    if (typeof raw !== 'object' || raw === null) throw new Error('待恢复的引用输入损坏')
    const pending = raw as Partial<Record<keyof AcceptedReferenceInput, unknown>>
    if (typeof pending.text !== 'string' ||
        !parseReferenceInput(pending.references, pending.text) || !Number.isSafeInteger(pending.timestamp) ||
        !Array.isArray(pending.attachments) || !pending.attachments.every(isAttachmentRef) ||
        !Array.isArray(pending.directories) || !pending.directories.every(isDirectoryRef) || typeof pending.cwd !== 'string' ||
        !Array.isArray(pending.roots) || !pending.roots.every(root => typeof root === 'string'))
      throw new Error('待恢复的引用输入损坏')
    return pending as AcceptedReferenceInput
  }

  list(sessionId: string): SubmissionRecord[] {
    try {
      return readdirSync(this.path(sessionId)).flatMap(name => {
        if (!name.endsWith('.json') || !isWorkspaceId(name.slice(0, -5))) return []
        try {
          const record = this.get(sessionId, name.slice(0, -5))
          return record === undefined ? [] : [record]
        } catch (error) {
          process.stderr.write(`[host] 发送记录已隔离于恢复流程（${sessionId}/${name}）：${error instanceof Error ? error.message : String(error)}\n`)
          return []
        }
      })
    } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []; throw error }
  }

  publish(sessionId: string, accepted: { runId: string; turnId: string }, signature: string, input: AcceptedReferenceInput): void {
    const path = this.path(sessionId, accepted.turnId)
    if (this.get(sessionId, accepted.turnId) !== undefined) throw new Error('此次输入已经受理')
    mkdirSync(this.path(sessionId), { recursive: true })
    const record: SubmissionRecord = {
      version: 1, ...accepted, signature, pending: input,
      attachmentIds: input.attachments.map(ref => ref.id),
      directoryIds: input.directories.flatMap(ref => ref.id === undefined ? [] : [ref.id])
    }
    writeAtomicFileSync(path, JSON.stringify(record))
    this.index(sessionId, record)
  }

  confirmed(sessionId: string, inputId: string): void {
    const record = this.get(sessionId, inputId)
    if (record?.pending === undefined) return
    delete record.pending
    writeAtomicFileSync(this.path(sessionId, inputId), JSON.stringify(record))
  }

  private index(sessionId: string, record: SubmissionRecord): void {
    for (const id of record.attachmentIds) {
      const owners = this.attachmentOwners.get(id) ?? new Set<string>()
      owners.add(sessionId)
      this.attachmentOwners.set(id, owners)
    }
  }

  hasAttachment(id: string, sessionId?: string): boolean {
    const owners = this.attachmentOwners.get(id)
    return owners !== undefined && (sessionId === undefined ? owners.size > 0 : owners.has(sessionId))
  }

  attachmentsForSession(sessionId: string): Set<string> {
    return new Set(this.list(sessionId).flatMap(record => record.attachmentIds))
  }

  hasOtherOwner(id: string, sessionId: string): boolean {
    const owners = this.attachmentOwners.get(id)
    return owners !== undefined && owners.size > Number(owners.has(sessionId))
  }

  removeSession(sessionId: string, ids: ReadonlySet<string>): void {
    const path = this.path(sessionId)
    try {
      for (const name of readdirSync(path)) if (/^[\w-]{1,100}\.json$/.test(name)) rmSync(join(path, name), { force: true })
    } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error }
    for (const id of ids) {
      const owners = this.attachmentOwners.get(id)
      owners?.delete(sessionId)
      if (owners?.size === 0) this.attachmentOwners.delete(id)
    }
  }
}
