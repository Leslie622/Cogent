/** 派生语料读取：目录身份由 Host 供给，文件指纹只决定重读，不把孤儿转录恢复成会话。 */
import { statSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { AgentMessage } from '@earendil-works/pi-agent-core'
import { findPiTranscriptFile } from '../../kernel/transcript'
import { transcriptAuthority } from '../../kernel/transcript-authority'
import { toChatMessages } from '../message-projection'
import type { MessageSource, SearchSession } from '../../../shared/session-search'

export interface SearchDescriptor { summary: SearchSession; cwd: string }
export interface SearchDocumentSource extends MessageSource { referenceId?: string }
export interface SearchDocument { id: string; role: 'user' | 'assistant'; text: string; sources: SearchDocumentSource[] }
export interface SearchSource { revision: string; documents: SearchDocument[] }

export function locateSearchSource(root: string, descriptor: SearchDescriptor): { file: string; revision: string; pi: boolean } {
  const piFile = findPiTranscriptFile(descriptor.cwd, root, descriptor.summary.id)
  const file = join(root, 'sessions', `${descriptor.summary.id}.json`)
  const stat = statSync(file)
  const piStat = piFile === undefined ? undefined : statSync(piFile)
  return { file, revision: `references-v1:${file}:${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}:${piStat === undefined ? 'none' : `${piStat.size}:${piStat.mtimeMs}:${piStat.ctimeMs}`}`, pi: piFile !== undefined }
}

export function loadSearchSource(root: string, descriptor: SearchDescriptor, source: ReturnType<typeof locateSearchSource>): SearchSource {
  const doc = JSON.parse(readFileSync(source.file, 'utf8')) as { version?: unknown; summary?: { id?: unknown }; transcript?: unknown }
  if (doc.summary?.id !== descriptor.summary.id || (doc.version !== 1 && doc.version !== 2)) throw new Error('会话摘要版本或身份损坏')
  if (doc.version === 1 && !Array.isArray(doc.transcript)) throw new Error('旧会话转录损坏')
  const messages = transcriptAuthority(descriptor.cwd, root, descriptor.summary.id,
    doc.version === 1 ? doc.transcript as AgentMessage[] : undefined).messages
  const documents = toChatMessages(messages).flatMap((message): SearchDocument[] => {
    if (message.role === 'compaction' || !message.sources?.length) return []
    const references = message.references?.items ?? []
    const pictures = new Set(references.flatMap(ref => ref.image?.attachmentId ?? []))
    const attachments = message.attachments?.filter(ref => !pictures.has(ref.id)) ?? []
    const text = [message.content, ...attachments.map(ref => ref.name), ...(message.directories ?? []).map(ref => ref.name)].join('\n').trimEnd()
    const documents: SearchDocument[] = text === '' ? [] : [{ id: message.id, role: message.role, text, sources: message.sources }]
    for (const ref of references) {
      const material = [ref.label, ref.source.anchor, ref.excerpt, ref.note].filter(Boolean).join('\n')
      documents.push({ id: `${message.id}:${ref.refId}`, role: message.role, text: material,
        sources: [{ id: message.sources[0].id, start: 0, end: material.length, referenceId: ref.refId }] })
    }
    return documents
  })
  const after = locateSearchSource(root, descriptor)
  if (after.revision !== source.revision) throw new Error('转录正在更新，请重试搜索')
  return { revision: source.revision, documents }
}
