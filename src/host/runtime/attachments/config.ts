/**
 * 附件草稿的 Host 真源；磁盘读取和 RPC 都在这里校验。
 * `media` / `saveMedia` 是弃用兼容：read_attachment 不再消费媒体绑定（docs/模块/图片与文件附件.md），
 * 两个 RPC 没有产品消费者，保留到下一次破坏性协议变更时随 PROTOCOL_VERSION 递增一并移除。
 */
import { existsSync, mkdirSync, readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { writeAtomicFileSync } from '../../../node/atomic-file'
import { ATTACHMENT_LIMITS, isDirectoryRef, type DirectoryRef, type AttachmentMethods, type MediaBindings } from '../../../shared/attachments'
import type { AttachmentService } from './service'
import { DirectoryGrants } from './directory-grants'
import { isWorkspaceId, parseComposerDraft, type ComposerDraft } from '../../../protocol'

interface StoredDraft {
  id: string
  text: string
  attachmentIds: string[]
  directories?: DirectoryRef[]
  composer?: ComposerDraft
  composerUnavailable?: true
  legacyIds?: string[]
  issues?: string[]
}

export function validateMediaBindings(value: unknown): asserts value is MediaBindings {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new Error('媒体绑定必须是对象')
  for (const [key, raw] of Object.entries(value)) {
    if (!['image', 'video', 'document'].includes(key) || typeof raw !== 'object' || raw === null) throw new Error('媒体绑定类型不合法')
    const b = raw as Record<string, unknown>
    for (const field of ['server', 'tool', 'pathArgument', 'questionArgument']) {
      if (typeof b[field] !== 'string' || !/^[a-zA-Z0-9_-]+$/.test(b[field])) throw new Error(`媒体绑定 ${field} 必须是名称`)
    }
    if (b.pathArgument === b.questionArgument || (b.pagesArgument !== undefined &&
      (typeof b.pagesArgument !== 'string' || !/^[a-zA-Z0-9_-]+$/.test(b.pagesArgument) ||
        b.pagesArgument === b.pathArgument || b.pagesArgument === b.questionArgument))) throw new Error('媒体参数映射重复或不合法')
    if (!Array.isArray(b.formats) || !b.formats.every((f) => typeof f === 'string' && /^\.[a-z0-9]+$/.test(f))) throw new Error('格式需为 .png 等扩展名数组')
    if (b.maxBytes !== undefined && (typeof b.maxBytes !== 'number' || !Number.isSafeInteger(b.maxBytes) || b.maxBytes <= 0)) throw new Error('媒体容量限制必须为正整数')
    if (b.audio !== undefined && typeof b.audio !== 'boolean') throw new Error('音轨声明必须为布尔值')
  }
}

export class AttachmentConfig {
  private directory: string
  constructor(root: string, readonly directories = new DirectoryGrants(root)) { this.directory = join(root, 'attachments', 'v1'); mkdirSync(join(this.directory, 'drafts'), { recursive: true }) }
  private draftPath(id: string): string {
    if (!/^[a-zA-Z0-9_-]{1,100}$/.test(id)) throw new Error('草稿 id 不合法')
    return join(this.directory, 'drafts', `${id}.json`)
  }
  hasDraft(id: string): boolean { return existsSync(this.draftPath(id)) }
  /** 有未发送内容（正文、附件/目录或结构化实体）；空壳 manifest 不算。只读投影，不修登记表。 */
  draftHasContent(id: string): boolean {
    const path = this.draftPath(id)
    if (!existsSync(path)) return false
    try {
      const raw = JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown> | null
      if (raw === null || (raw.version !== 1 && raw.version !== 2) || raw.id !== id ||
        typeof raw.text !== 'string' || !Array.isArray(raw.attachmentIds) ||
        (raw.directories !== undefined && !Array.isArray(raw.directories))) return true
      if (raw.text.trim().length > 0 || raw.attachmentIds.length > 0 || (raw.directories as unknown[] | undefined)?.length) return true
      if (raw.composer === undefined) return false
      if (typeof raw.composer !== 'object' || raw.composer === null || Array.isArray(raw.composer)) return true
      const composer = raw.composer as Record<string, unknown>
      if (!Array.isArray(composer.entities) || (composer.pictures !== undefined && !Array.isArray(composer.pictures))) return true
      return composer.entities.length > 0 || (composer.pictures?.length ?? 0) > 0
    } catch { return true }
  }
  /** 列出全部有内容的草稿 id；损坏 manifest 按有内容处理，不因单份坏草稿拖垮会话列表。 */
  draftIdsWithContent(): string[] {
    return readdirSync(join(this.directory, 'drafts')).flatMap(name => {
      if (!/^[a-zA-Z0-9_-]{1,100}\.json$/.test(name)) return []
      const id = name.slice(0, -5)
      return this.draftHasContent(id) ? [id] : []
    })
  }
  readDraft(id: string, includePending = true): StoredDraft {
    const path = this.draftPath(id)
    let draft: ReturnType<AttachmentConfig['validateDraft']> = { id, text: '', attachmentIds: [] }
    if (existsSync(path)) {
      const raw: unknown = JSON.parse(readFileSync(path, 'utf8'))
      const stored = raw as { version?: number; id?: string; text?: unknown; attachmentIds?: unknown; directories?: unknown; composer?: unknown } | null
      if ((stored?.version !== 1 && stored?.version !== 2) || stored.id !== id) throw new Error('草稿版本或身份不合法')
      draft = this.validateDraft({ ...stored, composer: undefined })
      if (stored.version === 1) draft.legacyIds = draft.attachmentIds
      if (stored.composer !== undefined) {
        draft.composer = parseComposerDraft(stored.composer, draft.text, draft.attachmentIds)
        if (draft.composer === undefined) {
          draft.composerUnavailable = true
          draft.issues = ['草稿引用损坏或版本不受支持。原件已保留，请使用支持此草稿的版本恢复。']
        }
      }
    }
    const directories = this.directories.restore({ kind: 'draft', draftId: id }, draft.directories ?? [])
    if (includePending) for (const pending of this.directories.pending(id)) {
      if (!directories.some(ref => ref.id === pending.id)) directories.push(pending)
    }
    return { ...draft, ...(directories.length > 0 || draft.directories !== undefined ? { directories } : {}) }
  }
  validateDraft(value: unknown): StoredDraft {
    const p = value as { id?: unknown; text?: unknown; attachmentIds?: unknown; directories?: unknown; composer?: unknown }
    if (typeof p.id !== 'string' || typeof p.text !== 'string' || p.text.length > 1_000_000 ||
      !Array.isArray(p.attachmentIds) ||
      !p.attachmentIds.every((id) => typeof id === 'string' && /^[a-f0-9-]{36}$/.test(id))) throw new Error('草稿形状不合法')
    this.draftPath(p.id)
    if (p.directories !== undefined && (!Array.isArray(p.directories) || !p.directories.every(isDirectoryRef))) throw new Error('草稿文件夹引用不合法')
    const composer = p.composer === undefined ? undefined : parseComposerDraft(p.composer, p.text, p.attachmentIds)
    if (p.composer !== undefined && composer === undefined) throw new Error('草稿引用格式或版本不合法')
    return { id: p.id, text: p.text, attachmentIds: p.attachmentIds as string[],
      ...(p.directories !== undefined && { directories: p.directories }), ...(composer !== undefined && { composer }) }
  }
  saveDraft(value: unknown): void {
    const draft = this.validateDraft(value)
    const previous = this.readDraft(draft.id, false)
    if (previous.composerUnavailable) throw new Error('无法覆盖引用损坏或版本不受支持的草稿')
    const directories = this.directories.prepare(draft.id, draft.directories ?? [])
    if (draft.composer !== undefined && previous.composer !== undefined && draft.composer.revision < previous.composer.revision)
      throw new Error('草稿版本已经更新，请重新读取')
    writeAtomicFileSync(this.draftPath(draft.id), JSON.stringify({ version: 2, ...draft, ...(draft.directories !== undefined && { directories }) }))
    this.directories.acknowledge(draft.id, directories)
    for (const ref of previous.directories ?? []) if (ref.id !== undefined && !directories.some(current => current.id === ref.id)) this.directories.release(ref.id, draft.id)
  }
  references(id: string): boolean {
    return readdirSync(join(this.directory, 'drafts')).filter((name) => name.endsWith('.json'))
      .some((name) => this.readDraft(name.slice(0, -5)).attachmentIds.includes(id))
  }
  media(): MediaBindings {
    const path = join(this.directory, 'media.json')
    if (!existsSync(path)) return {}
    const raw: unknown = JSON.parse(readFileSync(path, 'utf8'))
    validateMediaBindings(raw); return raw
  }
  saveMedia(value: unknown): void { validateMediaBindings(value); writeAtomicFileSync(join(this.directory, 'media.json'), JSON.stringify(value)) }
}

/** 壳专用方法注册表；HTTP/WS 在传输边界整体拒绝 attachments.*。 */
export function attachmentHandlers(service: AttachmentService, config: AttachmentConfig, sessionOfDraft: (draftId: string) => string | undefined = () => undefined): Array<[keyof AttachmentMethods, (params: unknown) => unknown]> {
  const object = (raw: unknown): Record<string, unknown> => {
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) throw new Error('附件参数必须为对象')
    return raw as Record<string, unknown>
  }
  const string = (p: Record<string, unknown>, field: string): string => {
    if (typeof p[field] !== 'string') throw new Error(`附件 ${field} 必须为字符串`)
    return p[field]
  }
  const draftOf = (p: Record<string, unknown>): string | undefined => {
    if (p.draftId === undefined || isWorkspaceId(p.draftId)) return p.draftId
    throw new Error('附件草稿身份不合法')
  }
  return [
    ['attachments.describe', (raw) => service.describePath(string(object(raw), 'path'))],
    ['attachments.importPath', (raw) => {
      const p = object(raw); const path = string(p, 'path')
      return service.importPathOperation(p.operationId === undefined ? randomUUID() : string(p, 'operationId'), path, draftOf(p))
    }],
    ['attachments.registerDirectory', (raw) => {
      const p = object(raw); return config.directories.register(string(p, 'draftId'), string(p, 'path'), p.expectedRealPath === undefined ? undefined : string(p, 'expectedRealPath'))
    }],
    ['attachments.directory', (raw) => {
      const p = object(raw)
      return config.directories.resolve(string(p, 'id'), p.owner as import('../../../shared/attachments').DirectoryOwner)
    }],
    ['attachments.directoryTarget', (raw) => {
      const p = object(raw)
      return { path: config.directories.target(string(p, 'id'), p.owner as import('../../../shared/attachments').DirectoryOwner) }
    }],
    ['attachments.releaseDirectory', (raw) => {
      const p = object(raw); config.directories.release(string(p, 'id'), string(p, 'draftId')); return { ok: true }
    }],
    ['attachments.begin', (raw) => {
      const p = object(raw)
      if (typeof p.size !== 'number') throw new Error('附件 size 必须为数字')
      return { id: service.begin(string(p, 'name'), p.size, string(p, 'mime'), draftOf(p)) }
    }],
    ['attachments.chunk', async (raw) => {
      const p = object(raw); const base64 = string(p, 'base64')
      if (base64.length > Math.ceil(ATTACHMENT_LIMITS.chunkBytes / 3) * 4 || !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(base64)) throw new Error('附件分片不合法')
      await service.chunk(string(p, 'id'), Buffer.from(base64, 'base64')); return { ok: true }
    }],
    ['attachments.finish', (raw) => service.finish(string(object(raw), 'id'))],
    ['attachments.cancel', (raw) => { service.cancel(string(object(raw), 'id')); return { ok: true } }],
    ['attachments.release', (raw) => { service.release(string(object(raw), 'id'), (id) => config.references(id)); return { ok: true } }],
    ['attachments.resolve', (raw) => service.resolve(string(object(raw), 'id'))],
    // 渲染层仅核对存在性与元数据，不暴露本地对象存储路径 path
    ['attachments.exists', async (raw) => ({ ref: (await service.resolve(string(object(raw), 'id'))).ref })],
    ['attachments.copyToDraft', (raw) => {
      const p = object(raw), draftId = string(p, 'draftId'), sessionId = string(p, 'sessionId')
      if (sessionOfDraft(draftId) !== sessionId) throw new Error('草稿不属于该历史消息所在会话')
      return service.copyToDraft(string(p, 'id'), sessionId, draftId)
    }],
    ['attachments.draft', (raw) => {
      const d = config.readDraft(string(object(raw), 'id'))
      const issues = [...(d.issues ?? [])]
      const attachments = d.attachmentIds.flatMap(id => {
        try { return [service.get(id)] }
        catch { issues.push('有附件记录不可用，请核对草稿材料'); return [] }
      })
      return { id: d.id, text: d.text, attachments,
        ...(d.composer !== undefined && { composer: d.composer }),
        ...(d.composerUnavailable && { composerUnavailable: true as const }),
        ...(issues.length > 0 && { issues }),
        ...(d.directories !== undefined && { directories: d.directories }),
        pendingDirectories: config.directories.pending(d.id) }
    }],
    ['attachments.saveDraft', (raw) => {
      const d = config.validateDraft(object(raw))
      const previous = config.readDraft(d.id)
      if (previous.composerUnavailable) throw new Error('无法覆盖引用损坏或版本不受支持的草稿')
      if (d.composer === undefined && (previous.composer?.entities.length || previous.composer?.receipt !== undefined))
        throw new Error('此草稿含结构化内容，请使用支持引用的客户端修改')
      service.registerDraftRecords(d.attachmentIds, d.id, sessionOfDraft(d.id), previous.legacyIds ?? [])
      config.saveDraft(d)
      for (const id of previous.attachmentIds) if (!d.attachmentIds.includes(id)) service.release(id, (target) => config.references(target))
      return { ok: true, ...(d.composer !== undefined && { composerRevision: d.composer.revision }) }
    }],
    ['attachments.media', () => config.media()],
    ['attachments.saveMedia', (raw) => { config.saveMedia(object(raw).bindings); return { ok: true } }]
  ]
}
