/** 草稿独立于页面生命周期；异步导入只拥有捕获的草稿/卡片身份。 */
import { create } from 'zustand'
import { ATTACHMENT_LIMITS, attachmentAdmissionIssue, attachmentMime, isAttachmentRef, isDirectoryRef,
  type AttachmentMetadata, type AttachmentRef, type AttachmentRejection, type DirectoryRef, type AttachmentSource, type NativeAttachmentSelection } from '@shared/attachments'
import { unwrapIpcError } from '@/lib/ipc'
import { isComposerEntity, type ComposerEntity } from '@/lib/composer/types'
import { referenceImageIds, referencePictureKeys, restoreReferences } from '@/lib/composer/references'
import { isDraftSendReceipt, type DraftPictureKind, type DraftSendReceipt } from '@shared/workspace-context'

export interface DraftAttachment {
  key: string
  name: string
  size: number
  status: 'queued' | 'importing' | 'ready' | 'error'
  mime?: string
  ref?: AttachmentRef
  directory?: DirectoryRef
  error?: string
  progress?: number
  picture?: DraftPictureKind
}
export interface Draft {
  text: string
  entities: ComposerEntity[]
  items: DraftAttachment[]
  loaded: boolean
  composerUnavailable?: true
  error: string | null
  edit: number
  rejections?: AttachmentRejection[]
  receipt?: DraftSendReceipt
}
export const EMPTY_DRAFT: Draft = { text: '', entities: [], items: [], loaded: false, error: null, edit: 0 }
function readStorage(key: string): string | null {
  try { return localStorage.getItem(key) }
  catch { return null }
}
function writeStorage(key: string, value: string): boolean {
  try { localStorage.setItem(key, value); return true }
  catch { return false }
}
function removeStorage(key: string): void {
  try { localStorage.removeItem(key) }
  catch { /* 本地恢复日志不可写/不可删时仍继续内存与 Host 操作。 */ }
}
function storedChatDraftId(sessionId: string): string | undefined {
  return readStorage(`cogent.chat-draft.${sessionId}`) ?? undefined
}
export function chatDraftIdFor(chatDrafts: Partial<Record<string, string>>, sessionId: string): string {
  return chatDrafts[sessionId] ?? storedChatDraftId(sessionId) ?? `chat-${sessionId}`
}
export function chatDraftId(sessionId: string): string {
  return chatDraftIdFor(useAttachmentStore.getState().chatDrafts, sessionId)
}
export function useChatDraftId(sessionId: string | undefined): string | undefined {
  return useAttachmentStore(state => sessionId === undefined ? undefined : chatDraftIdFor(state.chatDrafts, sessionId))
}
/** 草稿有未发送内容（正文、结构化引用、附件/目录卡任一在场）；与 Host 草稿存在性口径一致。 */
export function draftHasContent(draft: Draft): boolean {
  return draft.text.trim().length > 0 || draft.entities.length > 0 || draft.items.length > 0
}
export function bindChatDraft(sessionId: string, draftId: string): void {
  useAttachmentStore.setState(state => state.chatDrafts[sessionId] === draftId ? state
    : { chatDrafts: { ...state.chatDrafts, [sessionId]: draftId } })
  // 重启后由桌面私有会话快照提供原草稿身份。
  writeStorage(`cogent.chat-draft.${sessionId}`, draftId)
}
export function restoreChatDraftBinding(sessionId: string, draftId: string): void {
  if (useAttachmentStore.getState().chatDrafts[sessionId] === undefined && storedChatDraftId(sessionId) === undefined)
    bindChatDraft(sessionId, draftId)
}
type Source = AttachmentSource | DirectoryRef
const sources = new Map<string, Source>()
const imports = new Map<string, AbortController>()
const queue: Array<{ id: string; key: string }> = []
const loading = new Map<string, Promise<void>>()
const writes = new Map<string, Promise<unknown>>()
const timers = new Map<string, ReturnType<typeof setTimeout>>()
const submissions = new Map<string, symbol>()
const journalKey = (id: string): string => `cogent.attachment-draft.${id}`

interface JournalReadResult {
  journal?: { text: string; entities: ComposerEntity[]; items: DraftAttachment[]; edit: number; receipt?: DraftSendReceipt }
  warning?: string
}

function readJournal(id: string): JournalReadResult {
  const key = journalKey(id)
  const text = readStorage(key)
  if (text === null) return {}
  try {
    const raw: unknown = JSON.parse(text)
    if (typeof raw !== 'object' || raw === null) throw new Error('草稿恢复日志损坏')
    const journal = raw as { version?: unknown; text?: unknown; entities?: unknown; items?: unknown; edit?: number; receipt?: unknown }
    if ((journal.version !== 1 && journal.version !== 2 && journal.version !== 3) || typeof journal.text !== 'string' || !Array.isArray(journal.items)) {
      throw new Error('草稿恢复日志形状不合法')
    }
    const entities: ComposerEntity[] =
      journal.version !== 1 && journal.entities !== undefined
        ? Array.isArray(journal.entities) && journal.entities.every(isComposerEntity)
          ? journal.entities
          : (() => { throw new Error('草稿实体元数据损坏') })()
        : []
    const items = journal.items.map((value: unknown): DraftAttachment => {
      if (typeof value !== 'object' || value === null) throw new Error('草稿附件形状不合法')
      const item = value as Partial<DraftAttachment>
      if (typeof item.key !== 'string' || typeof item.name !== 'string' || typeof item.size !== 'number' ||
        (item.ref !== undefined && !isAttachmentRef(item.ref)) || (item.directory !== undefined && !isDirectoryRef(item.directory)) ||
        (item.ref !== undefined && item.directory !== undefined)) throw new Error('草稿附件元数据损坏')
      const incomplete = item.ref === undefined && item.directory === undefined
      return { key: item.key, name: item.name, size: item.size, ref: item.ref, directory: item.directory,
        ...(item.picture === 'selection' || item.picture === 'panel' ? { picture: item.picture } : {}),
        status: incomplete ? 'error' : 'ready',
        ...(incomplete && { error: '上次导入未完成，请重新选择原文件' }) }
    })
    if (journal.receipt !== undefined && !isDraftSendReceipt(journal.receipt)) throw new Error('草稿的发送确认记录损坏')
    return { journal: { text: journal.text, entities, items, edit: journal.edit ?? 0, receipt: journal.receipt } }
  } catch (error) {
    // 损坏的本地恢复日志不得永久锁死草稿加载：记诊断、清理损坏条目并回退到 Host 草稿，同时向 UI 明示提示。
    console.warn('[attachments] 草稿恢复日志损坏，已清理并回退到引擎草稿：', id, error)
    removeStorage(key)
    return { warning: `本地草稿恢复日志损坏（${unwrapIpcError(error)}），已从引擎记录恢复` }
  }
}

/** 附件/目录引用在草稿恢复后逐项核对 Host：原件被删/目录授权失效改错误卡，不删条目。 */
async function verifyDraftItems(items: DraftAttachment[], directories: readonly DirectoryRef[] | undefined): Promise<void> {
  await Promise.all(items.map(async (item) => {
    if (item.directory !== undefined) {
      try {
        const registered = directories?.find(ref => item.directory!.id === undefined ? ref.path === item.directory!.path : ref.id === item.directory!.id)
        if (registered?.id === undefined || registered.owner === undefined) {
          item.directory = { kind: 'directory', name: item.directory.name, path: item.directory.path }
          throw new Error('该引用未登记在 Host 草稿中，请重新选择文件夹')
        }
        item.directory = registered
        await window.cogent.engineRequest('attachments.directory', { id: registered.id, owner: registered.owner })
      } catch (cause) { item.status = 'error'; item.error = `文件夹不可用：${unwrapIpcError(cause)}` }
      return
    }
    if (item.ref === undefined) return
    try { await window.cogent.engineRequest('attachments.exists', { id: item.ref.id }) }
    catch (cause) { item.status = 'error'; item.error = `附件不可用：${unwrapIpcError(cause)}` }
  }))
}

/** 回填引用的核对：不再回查 Host 草稿，直接按记录自带的 owner 复核目录授权。 */
async function verifyRestoredItems(items: DraftAttachment[]): Promise<void> {
  await Promise.all(items.map(async (item) => {
    if (item.directory !== undefined) {
      try {
        if (item.directory.id === undefined || item.directory.owner === undefined) throw new Error('该文件夹引用缺少 Host 登记信息')
        await window.cogent.engineRequest('attachments.directory', { id: item.directory.id, owner: item.directory.owner })
      } catch (cause) { item.status = 'error'; item.error = `文件夹不可用：${unwrapIpcError(cause)}` }
      return
    }
    if (item.ref === undefined) return
    try { await window.cogent.engineRequest('attachments.exists', { id: item.ref.id }) }
    catch (cause) { item.status = 'error'; item.error = `附件不可用：${unwrapIpcError(cause)}` }
  }))
}

interface DraftState {
  drafts: Partial<Record<string, Draft>>
  chatDrafts: Partial<Record<string, string>>
  /** Host session.drafts 结果：重启后未打开会话仍可显示草稿标记；已载入草稿以实际内容为准。 */
  hostDraftSessions: Partial<Record<string, true>>
  setHostDraftSessions: (sessionIds: readonly string[]) => void
  load: (id: string) => Promise<void>
  setText: (id: string, text: string) => void
  setContent: (id: string, text: string, entities: ComposerEntity[]) => void
  /** 回退回填：正文接在已有草稿后，附件/目录按受管 id 去重，命令实体重建；返回时已校验引用。 */
  restoreInput: (id: string, input: import('@shared/renderer-contracts').RewindComposerInput, sessionId?: string) => Promise<void>
  clearContent: (id: string) => void
  add: (id: string, files: AttachmentSource[]) => void
  reservePicture: (id: string, key: string, kind: DraftPictureKind) => DraftAttachment | undefined
  importPicture: (id: string, reservation: DraftAttachment, file: File) => void
  copyPicture: (id: string, key: string, attachmentId: string, sessionId: string) => Promise<void>
  failPicture: (id: string, reservation: DraftAttachment, reason: string) => void
  remove: (id: string, key: string) => void
  retry: (id: string, key: string) => void
  clearRejections: (id: string) => void
  startSubmission: (id: string) => symbol
  finishSubmission: (id: string, token: symbol) => void
  rememberSubmission: (id: string, snapshot: Draft, sessionId: string, inputId: string, attachmentIds: string[]) => Promise<void>
  confirmSubmission: (id: string) => Promise<boolean>
  clearSubmission: (id: string, inputId: string) => void
  consume: (id: string, snapshot: Draft, token: symbol) => boolean
  discardChat: (sessionId: string) => Promise<void>
}
function patch(id: string, update: (draft: Draft) => Draft): void {
  useAttachmentStore.setState((state) => ({ drafts: { ...state.drafts, [id]: update(state.drafts[id] ?? EMPTY_DRAFT) } }))
}
function metadata(item: DraftAttachment): AttachmentMetadata {
  if (item.directory !== undefined) return { name: item.name, size: 0, mime: 'inode/directory' }
  return item.ref ?? { name: item.name, size: item.size, mime: item.mime ?? attachmentMime(item.name) }
}
function dequeue(key: string): void {
  const index = queue.findIndex((item) => item.key === key)
  if (index >= 0) queue.splice(index, 1)
}
function drain(): void {
  while (imports.size < ATTACHMENT_LIMITS.importConcurrency && queue.length > 0) {
    const item = queue.shift()!
    void runImport(item.id, item.key)
  }
}
function refuse(id: string, key: string, info: AttachmentMetadata, reason: string): void {
  releaseSelection(id, sources.get(key))
  sources.delete(key)
  patch(id, (draft) => ({ ...draft, items: draft.items.filter((item) => item.key !== key),
    rejections: [...(draft.rejections ?? []), { name: info.name, reason }], edit: draft.edit + 1 }))
  save(id)
}
function save(id: string): void
function save(id: string, immediate: true): Promise<void>
function save(id: string, immediate = false): void | Promise<void> {
  const draft = useAttachmentStore.getState().drafts[id]
  if (draft === undefined) {
    if (immediate) return Promise.reject(new Error('草稿不存在或已删除'))
    return
  }
  if (draft.composerUnavailable) {
    if (immediate) return Promise.reject(new Error('无法保存引用损坏或版本不受支持的草稿'))
    return
  }
  const api = window.cogent
  // 本地日志用于编辑恢复，发送身份由 Host 确认落盘后才可用于提交。
  const journal = JSON.stringify({
    version: 3,
    text: draft.text,
    entities: draft.entities,
    edit: draft.edit,
    receipt: draft.receipt,
    items: draft.items.map(({ key, name, size, ref, directory, picture }) => ({ key, name, size, ref, directory, picture }))
  })
  let journalSaved = true
  try { localStorage.setItem(journalKey(id), journal) }
  catch (error) {
    journalSaved = false
    const message = `草稿恢复日志写入失败：${unwrapIpcError(error)}`
    patch(id, (d) => ({ ...d, error: message }))
  }
  const old = timers.get(id); if (old !== undefined) clearTimeout(old)
  const write = (): Promise<void> => {
    timers.delete(id)
    const directories = draft.items.flatMap((item) => item.directory?.id === undefined ? [] : [item.directory])
    const snapshot = { id, text: draft.text, attachmentIds: draft.items.flatMap((i) => i.ref === undefined ? [] : [i.ref.id]),
      ...(directories.length > 0 && { directories }),
      ...(api.workspaceContext !== undefined && { composer: {
        version: 1 as const, revision: draft.edit, entities: draft.entities, receipt: draft.receipt,
        pictures: draft.items.flatMap(item => item.picture === undefined ? [] : [{ key: item.key, kind: item.picture, attachmentId: item.ref?.id }])
      } })
    }
    const previous = writes.get(id) ?? Promise.resolve()
    // 每份草稿串行落盘；前一轮失败已在 UI 公开，后续编辑允许重新保存。
    const operation = previous.then(async () => {
      const result = await api.engineRequest('attachments.saveDraft', snapshot)
      const acknowledged = result.composerRevision === draft.edit || (draft.entities.length === 0 && draft.receipt === undefined)
      if (immediate && !acknowledged) throw new Error('引擎未确认保存本次发送记录')
      if (journalSaved && acknowledged && draft.items.every(item => item.status === 'ready')) {
        if (readStorage(journalKey(id)) === journal) removeStorage(journalKey(id))
      }
      if (acknowledged && useAttachmentStore.getState().drafts[id] !== undefined) patch(id, d =>
        d.edit === draft.edit && d.error !== null && /^草稿(?:保存|恢复日志写入)失败：/.test(d.error) ? { ...d, error: null } : d)
    })
    const next = operation.catch((error: unknown) => {
      if (useAttachmentStore.getState().drafts[id] !== undefined) patch(id, d => ({ ...d, error: `草稿保存失败：${unwrapIpcError(error)}` }))
    })
    writes.set(id, next)
    void next.finally(() => { if (writes.get(id) === next) writes.delete(id) })
    return operation
  }
  if (immediate) return write()
  timers.set(id, setTimeout(() => { void write() }, 150))
}
function releaseSelection(id: string, source: Source | undefined): void {
  if (source === undefined || !('selectionId' in source)) return
  if ('kind' in source.info) { releaseDirectory(id, source.info); return }
  void window.cogent.releaseAttachmentSelection(id, source.selectionId).catch((cause: unknown) => patch(id, d => ({ ...d, error: `附件选择清理失败：${unwrapIpcError(cause)}` })))
}
function releaseDirectory(id: string, directory: DirectoryRef | undefined): void {
  if (directory?.id === undefined) return
  void window.cogent.engineRequest('attachments.releaseDirectory', { id: directory.id, draftId: id })
    .catch((cause: unknown) => patch(id, d => ({ ...d, error: `文件夹引用清理失败：${unwrapIpcError(cause)}` })))
}
async function importSource(draftId: string, source: File | NativeAttachmentSelection, controller: AbortController, progress: (bytes: number) => void): Promise<AttachmentRef> {
  if ('selectionId' in source) {
    const operationId = crypto.randomUUID()
    let cancellation: Promise<unknown> | undefined
    const cancel = (): void => { cancellation = window.cogent.releaseAttachmentSelection(draftId, source.selectionId) }
    controller.signal.throwIfAborted()
    controller.signal.addEventListener('abort', cancel, { once: true })
    try { return await window.cogent.importAttachmentSelection(draftId, source.selectionId, operationId) }
    finally { controller.signal.removeEventListener('abort', cancel); await cancellation }
  }
  const file = source
  const { id } = await window.cogent.engineRequest('attachments.begin', { name: file.name, size: file.size, mime: file.type, draftId })
  try {
    for (let offset = 0; offset < file.size; offset += ATTACHMENT_LIMITS.chunkBytes) {
      controller.signal.throwIfAborted()
      const bytes = new Uint8Array(await file.slice(offset, offset + ATTACHMENT_LIMITS.chunkBytes).arrayBuffer())
      let binary = ''
      for (let i = 0; i < bytes.length; i += 8192) binary += String.fromCharCode(...bytes.subarray(i, i + 8192))
      await window.cogent.engineRequest('attachments.chunk', { id, base64: btoa(binary) })
      progress(offset + bytes.length)
    }
    controller.signal.throwIfAborted()
    return await window.cogent.engineRequest('attachments.finish', { id })
  } catch (error) {
    // 清暂存失败不能隐藏导入的原始错误；同时把清理错误展示给调用方。
    try { await window.cogent.engineRequest('attachments.cancel', { id }) }
    catch (cleanupError) { throw new Error(`${unwrapIpcError(error)}；清理暂存失败：${unwrapIpcError(cleanupError)}`) }
    throw error
  }
}
async function runImport(id: string, key: string): Promise<void> {
  const controller = new AbortController(); imports.set(key, controller)
  const update = (f: (item: DraftAttachment) => DraftAttachment): void => {
    patch(id, (d) => ({ ...d, items: d.items.map((item) => item.key === key ? f(item) : item) }))
  }
  try {
    let source = sources.get(key)
    if (source === undefined) return
    if (!('selectionId' in source) && !('kind' in source) && !useAttachmentStore.getState().drafts[id]?.items.find(item => item.key === key)?.picture) {
      const selected = await window.cogent.attachmentFromFile(id, source)
      if (selected !== null) {
        if (controller.signal.aborted) {
          releaseSelection(id, selected)
          if ('kind' in selected.info) releaseDirectory(id, selected.info)
          return
        }
        source = selected; sources.set(key, selected)
      }
    }
    const info = 'selectionId' in source ? source.info : 'kind' in source ?
      await window.cogent.engineRequest('attachments.directory', { id: source.id!, owner: source.owner! }) :
      { name: source.name, size: source.size, mime: attachmentMime(source.name, source.type) }
    if ('selectionId' in source && source.error !== undefined) throw new Error(source.error)
    controller.signal.throwIfAborted()
    const currentDraft = useAttachmentStore.getState().drafts[id]
    const currentItem = currentDraft?.items.find((item) => item.key === key)
    if (currentDraft === undefined || currentItem === undefined) return
    if ('kind' in info) {
      const duplicate = currentDraft.items.some((item) => item.key !== key && item.directory?.path === info.path)
      if (duplicate) {
        const same = currentDraft.items.find(item => item.key !== key && item.directory?.path === info.path)?.directory
        if (same?.id !== info.id) releaseDirectory(id, info)
        sources.delete(key); patch(id, (draft) => ({ ...draft, items: draft.items.filter((item) => item.key !== key) })); save(id); return
      }
      update((item) => ({ ...item, name: info.name, size: 0, directory: info, status: 'ready', error: undefined }))
      sources.delete(key); save(id); return
    }
    if (currentItem.directory !== undefined) throw new Error('路径已不是文件夹')
    const others = (): AttachmentMetadata[] => (useAttachmentStore.getState().drafts[id]?.items ?? []).filter((item) => item.key !== key).map(metadata)
    const issue = attachmentAdmissionIssue(info, others())
    if (issue !== undefined) {
      if (useAttachmentStore.getState().drafts[id]?.items.find(item => item.key === key)?.picture !== undefined) throw new Error(issue)
      refuse(id, key, info, issue); return
    }
    // 描述返回后同步预留真实大小，另一并发任务看到的是同一份容量账本。
    update((item) => ({ ...item, name: info.name, size: info.size, mime: info.mime, status: 'importing' }))
    if ('kind' in source) throw new Error('路径已不是文件夹')
    const ref = await importSource(id, source, controller, (bytes) => update((i) => ({ ...i, progress: bytes })))
    if (controller.signal.aborted) { await window.cogent.engineRequest('attachments.release', { id: ref.id }); return }
    const actualIssue = attachmentAdmissionIssue(ref, others())
    if (actualIssue !== undefined) {
      await window.cogent.engineRequest('attachments.release', { id: ref.id })
      if (useAttachmentStore.getState().drafts[id]?.items.find(item => item.key === key)?.picture !== undefined) throw new Error(actualIssue)
      refuse(id, key, ref, actualIssue); return
    }
    update((item) => ({ ...item, ref, name: ref.name, size: ref.size, status: 'ready', error: undefined }))
    save(id)
  } catch (error) {
    if (!controller.signal.aborted) { update((item) => ({ ...item, status: 'error', error: unwrapIpcError(error) })); save(id) }
  } finally { imports.delete(key); drain() }
}
export const useAttachmentStore = create<DraftState>((set, get) => ({
  drafts: {},
  chatDrafts: {},
  hostDraftSessions: {},
  setHostDraftSessions: (sessionIds) => set({ hostDraftSessions: Object.fromEntries(sessionIds.map(id => [id, true] as const)) }),
  load: async (id) => {
    if (get().drafts[id]?.loaded) return
    const pending = loading.get(id); if (pending !== undefined) return pending
    const ownsLoad = (): boolean => loading.get(id) === promise
    // 先登记恢复身份。删除时让整次读取失效，包含迟到的原件校验与回写。
    const promise = Promise.resolve().then(async () => {
      if (!ownsLoad()) return
      try {
        const { journal: recovered, warning } = readJournal(id)
        const draft = await window.cogent.engineRequest('attachments.draft', { id })
        if (!ownsLoad()) return
        const composer = draft.composer
        const revision = composer?.revision ?? 0
        const journal = recovered !== undefined && (recovered.edit > revision ||
          (recovered.edit === revision && composer?.receipt === undefined)) ? recovered : undefined
        const pictures = composer?.pictures ?? []
        const items: DraftAttachment[] = journal?.items ?? [
          ...draft.attachments.map((ref): DraftAttachment => {
            const picture = pictures.find(item => item.attachmentId === ref.id)
            return { key: picture?.key ?? ref.id, name: ref.name, size: ref.size, ref, picture: picture?.kind, status: 'ready' }
          }),
          ...pictures.filter(picture => !draft.attachments.some(ref => ref.id === picture.attachmentId)).map((picture): DraftAttachment =>
            ({ key: picture.key, name: '引用配图', size: 0, status: 'error', picture: picture.kind, error: '配图不可用，请重新截取' })),
          ...(draft.directories ?? []).map((directory): DraftAttachment => ({ key: crypto.randomUUID(), name: directory.name, size: 0, directory, status: 'ready' }))
        ]
        // 原生选择在回包前已登记；旧的小日志还没看到该选择时也应恢复 pending 目录。
        if (journal !== undefined) for (const directory of draft.pendingDirectories ?? []) {
          if (!items.some(item => item.directory?.id === directory.id || item.directory?.path === directory.path)) {
            items.push({ key: crypto.randomUUID(), name: directory.name, size: 0, directory, status: 'ready' })
          }
        }
        await verifyDraftItems(items, draft.directories)
        if (!ownsLoad()) return
        const entities = journal?.entities ?? composer?.entities ?? []
        const pictureKeys = referencePictureKeys(entities)
        const retained = items.filter(item => item.picture === undefined || pictureKeys.has(item.key))
        const issues = [warning, ...(draft.issues ?? [])].filter((item): item is string => item !== undefined && item !== '')
        patch(id, () => ({ text: journal?.text ?? draft.text, entities, items: retained, loaded: true,
          composerUnavailable: draft.composerUnavailable,
          error: issues.join('；') || null, edit: journal?.edit ?? composer?.revision ?? 0,
          receipt: journal === undefined ? composer?.receipt : journal.receipt }))
        if (journal !== undefined || retained.length !== items.length) save(id)
      } catch (error) {
        if (ownsLoad()) patch(id, (d) => ({ ...d, error: `草稿恢复失败：${unwrapIpcError(error)}` }))
      } finally {
        if (ownsLoad()) loading.delete(id)
      }
    })
    loading.set(id, promise); return promise
  },
  setText: (id, text) => { patch(id, (d) => ({ ...d, text, edit: d.edit + 1 })); save(id) },
  setContent: (id, text, entities) => {
    const keys = referencePictureKeys(entities)
    const discard = get().drafts[id]?.items.filter(item => item.picture !== undefined && item.status !== 'ready' && !keys.has(item.key)) ?? []
    for (const item of discard) {
      dequeue(item.key); imports.get(item.key)?.abort(); sources.delete(item.key)
    }
    patch(id, d => ({ ...d, text, entities, items: d.items.filter(item => !discard.includes(item)), edit: d.edit + 1 }))
    save(id)
  },
  restoreInput: async (id, input, sessionId) => {
    // 未载入时先走完整恢复（journal + Host 草稿），不能拿空草稿覆盖已有内容。
    if (!get().drafts[id]?.loaded) await get().load(id)
    const current = get().drafts[id] ?? EMPTY_DRAFT
    if (!current.loaded || current.composerUnavailable) throw new Error('草稿尚未恢复')
    const restored = restoreReferences(input.text, input.references, true)
    const originalImages = referenceImageIds(restored.entities)
    const copies = new Map<string, NonNullable<import('@shared/workspace-context').WorkspaceReference['image']>>()
    if (sessionId !== undefined) restored.entities = restored.entities.map(entity => {
      if (entity.kind !== 'workspace-reference' || entity.reference.image === undefined) return entity
      const pictureKey = crypto.randomUUID()
      copies.set(pictureKey, entity.reference.image)
      return { ...entity, pictureKey, reference: { ...entity.reference, image: undefined } }
    })
    const text = [current.text, restored.text].filter(Boolean).join('\n\n')
    const seenRefs = new Set(current.items.flatMap((item) => item.ref === undefined ? [] : [item.ref.id]))
    const seenDirectories = new Set(current.items.flatMap((item) => item.directory === undefined ? [] : [item.directory.id ?? item.directory.path]))
    const added: DraftAttachment[] = []
    for (const ref of input.attachments ?? []) {
      if (sessionId !== undefined && originalImages.has(ref.id)) continue
      if (seenRefs.has(ref.id)) continue
      seenRefs.add(ref.id)
      added.push({ key: ref.id, name: ref.name, size: ref.size, mime: ref.mime, ref: { ...ref }, status: 'ready' })
    }
    for (const directory of input.directories ?? []) {
      const key = directory.id ?? directory.path
      if (seenDirectories.has(key)) continue
      seenDirectories.add(key)
      added.push({ key: directory.id ?? crypto.randomUUID(), name: directory.name, size: 0, directory: { ...directory }, status: 'ready' })
    }
    const entities = [...current.entities, ...restored.entities]
    if (input.command !== undefined && !entities.some((entity) => entity.kind === 'command' && entity.name === input.command!.name)) {
      entities.push({ id: crypto.randomUUID(), kind: 'command', name: input.command.name, mode: 'prompt' })
    }
    const commandAdded = entities.length > current.entities.length + restored.entities.length
    patch(id, (draft) => ({ ...draft, text: text + (commandAdded ? '\uFFFC' : ''), entities, items: [...draft.items, ...added], edit: draft.edit + 1, error: null }))
    save(id)
    if (sessionId !== undefined) await Promise.all(Array.from(copies).map(async ([key, image]) => {
      if (get().reservePicture(id, key, image.kind)) await get().copyPicture(id, key, image.attachmentId, sessionId)
    }))
    if (added.length === 0) return
    await verifyRestoredItems(added)
    if (added.some((item) => item.status === 'error')) {
      const byKey = new Map(added.map((item) => [item.key, item]))
      patch(id, (draft) => ({ ...draft, items: draft.items.map((item) => byKey.get(item.key) ?? item) }))
      save(id)
    }
  },
  clearContent: (id) => get().setContent(id, '', []),
  add: (id, files) => {
    const draft = get().drafts[id]
    if (draft === undefined || draft.composerUnavailable) return
    const added: DraftAttachment[] = []
    const rejected: AttachmentRejection[] = []
    const reserved = draft.items.map(metadata)
    for (const source of files) {
      const selected = 'selectionId' in source ? source.info : undefined
      const name = selected?.name ?? (source as File).name
      // File 可能代表目录；原生凭证核验前不因后缀提前计入图片配额。
      const size = selected !== undefined && !('kind' in selected) ? selected.size : 0
      const mime = selected === undefined ? 'application/octet-stream' : 'kind' in selected ? 'inode/directory' : selected.mime
      const info = { name, size, mime }
      const issue = attachmentAdmissionIssue(info, reserved)
      if (issue !== undefined) { rejected.push({ name, reason: issue }); releaseSelection(id, source); continue }
      const key = crypto.randomUUID(); sources.set(key, source)
      added.push({ key, ...info, status: 'queued' }); reserved.push(info)
      queue.push({ id, key })
    }
    patch(id, (d) => ({ ...d, items: [...d.items, ...added], rejections: [...(d.rejections ?? []), ...rejected], edit: d.edit + (added.length > 0 ? 1 : 0) }))
    save(id)
    drain()
  },
  reservePicture: (id, key, picture) => {
    const draft = get().drafts[id]
    if (draft?.loaded !== true || draft.composerUnavailable || !referencePictureKeys(draft.entities).has(key) ||
        draft.items.some(item => item.key === key && item.status !== 'error')) return
    const reservation: DraftAttachment = { key, name: '引用配图.png', size: 0, status: 'queued', picture }
    patch(id, d => ({ ...d, items: [...d.items.filter(item => item.key !== key),
      reservation], edit: d.edit + 1 }))
    save(id)
    return reservation
  },
  importPicture: (id, reservation, file) => {
    const draft = get().drafts[id]
    const { key } = reservation
    if (!draft || !referencePictureKeys(draft.entities).has(key) || !draft.items.includes(reservation)) return
    sources.set(key, file)
    queue.push({ id, key })
    drain()
  },
  copyPicture: async (id, key, attachmentId, sessionId) => {
    const reservation = get().drafts[id]?.items.find(item => item.key === key && item.status === 'queued')
    if (reservation === undefined) return
    const owns = () => get().drafts[id]?.items.includes(reservation) === true
    try {
      const ref = await window.cogent.engineRequest('attachments.copyToDraft', { id: attachmentId, draftId: id, sessionId })
      if (!owns()) { await window.cogent.engineRequest('attachments.release', { id: ref.id }); return }
      const latest = get().drafts[id]
      if (latest === undefined) { await window.cogent.engineRequest('attachments.release', { id: ref.id }); return }
      const others = latest.items.filter(item => item.key !== key && (item.picture === undefined ||
        referencePictureKeys(latest.entities).has(item.key))).map(metadata)
      const issue = attachmentAdmissionIssue(ref, others)
      if (issue !== undefined) {
        await window.cogent.engineRequest('attachments.release', { id: ref.id })
        throw new Error(issue)
      }
      if (!owns()) { await window.cogent.engineRequest('attachments.release', { id: ref.id }); return }
      patch(id, d => ({ ...d, items: d.items.map(item => item.key === key ? { ...item, ref, name: ref.name,
        size: ref.size, mime: ref.mime, status: 'ready' } : item) }))
      save(id)
    } catch (error) { get().failPicture(id, reservation, unwrapIpcError(error)) }
  },
  failPicture: (id, reservation, reason) => {
    const draft = get().drafts[id]
    if (draft === undefined || !draft.items.includes(reservation)) return
    patch(id, d => ({ ...d, items: d.items.map(item => item === reservation ? { ...item, status: 'error', error: reason } : item) }))
    save(id)
  },
  remove: (id, key) => {
    const draft = get().drafts[id]
    if (draft === undefined) return
    const item = draft.items.find((entry) => entry.key === key), ref = item?.ref
    releaseSelection(id, sources.get(key)); releaseDirectory(id, item?.directory)
    dequeue(key); imports.get(key)?.abort(); sources.delete(key)
    patch(id, (d) => ({ ...d, items: d.items.filter((i) => i.key !== key), edit: d.edit + 1 })); save(id)
    if (ref !== undefined) void window.cogent.engineRequest('attachments.release', { id: ref.id }).catch((cause: unknown) => patch(id, (d) => ({ ...d, error: `附件清理失败：${unwrapIpcError(cause)}` })))
  },
  retry: (id, key) => {
    const item = get().drafts[id]?.items.find((entry) => entry.key === key)
    if (item === undefined) return
    const directory = item.directory
    if (directory !== undefined) {
      if (directory.id === undefined || directory.owner === undefined) { patch(id, d => ({ ...d, error: '请重新选择文件夹' })); return }
      sources.set(key, directory)
    }
    if (!sources.has(key)) { patch(id, (d) => ({ ...d, error: '请重新选择原文件' })); return }
    patch(id, (d) => ({ ...d, items: d.items.map((i) => i.key === key ? { ...i, status: 'queued', error: undefined } : i) }))
    queue.push({ id, key }); save(id); drain()
  },
  clearRejections: (id) => patch(id, (draft) => ({ ...draft, rejections: [] })),
  startSubmission: (id) => { const token = Symbol('draft-submit'); submissions.set(id, token); return token },
  finishSubmission: (id, token) => { if (submissions.get(id) === token) submissions.delete(id) },
  rememberSubmission: async (id, snapshot, sessionId, inputId, attachmentIds) => {
    const draft = get().drafts[id]
    if (draft?.loaded !== true || draft.composerUnavailable || draft.receipt !== undefined) throw new Error('草稿已变化或有发送结果待确认')
    const receipt = { sessionId, inputId, edit: snapshot.edit, attachmentIds }
    patch(id, d => ({ ...d, receipt }))
    try { await save(id, true) }
    catch (error) {
      get().clearSubmission(id, inputId)
      throw error
    }
  },
  clearSubmission: (id, inputId) => {
    if (get().drafts[id]?.receipt?.inputId !== inputId) return
    patch(id, d => ({ ...d, receipt: undefined, edit: d.edit + 1 }))
    save(id)
  },
  confirmSubmission: async (id) => {
    if (submissions.has(id)) return false
    const receipt = get().drafts[id]?.receipt
    const api = window.cogent.workspaceContext
    if (receipt === undefined || api === undefined) return false
    const result = await api.submission({ sessionId: receipt.sessionId, inputId: receipt.inputId })
    if (get().drafts[id]?.receipt !== receipt) return false
    if (result.status !== 'accepted') {
      if (result.status === 'missing') get().clearSubmission(id, receipt.inputId)
      return false
    }
    const draft = get().drafts[id]
    if (draft === undefined) return false
    const clean = draft.edit === receipt.edit
    const retained = clean ? [] : draft.entities
    const imageIds = referenceImageIds(retained)
    const pictureKeys = referencePictureKeys(retained)
    const directoryIds = new Set(result.directoryIds)
    const attachmentIds = new Set(receipt.attachmentIds)
    const items = draft.items.filter(item => {
      if (item.directory?.id !== undefined && directoryIds.has(item.directory.id)) {
        releaseDirectory(id, item.directory)
        return false
      }
      return item.ref === undefined || !attachmentIds.has(item.ref.id) || imageIds.has(item.ref.id) || pictureKeys.has(item.key)
    })
    patch(id, d => ({ ...d, receipt: undefined, text: clean ? '' : d.text, entities: clean ? [] : d.entities,
      items, edit: d.edit + 1 }))
    save(id)
    return true
  },
  discardChat: async (sessionId) => {
    const id = chatDraftId(sessionId)
    const snapshot = get().drafts[id]
    submissions.delete(id)
    loading.delete(id)
    for (const item of get().drafts[id]?.items ?? EMPTY_DRAFT.items) {
      releaseSelection(id, sources.get(item.key)); releaseDirectory(id, item.directory)
      dequeue(item.key); imports.get(item.key)?.abort(); sources.delete(item.key)
    }
    const timer = timers.get(id); if (timer !== undefined) { clearTimeout(timer); timers.delete(id) }
    await writes.get(id)
    const composer = window.cogent.workspaceContext === undefined ? undefined : {
      version: 1 as const,
      revision: Math.max(snapshot?.edit ?? 0, (await window.cogent.engineRequest('attachments.draft', { id })).composer?.revision ?? 0) + 1,
      entities: []
    }
    await window.cogent.engineRequest('attachments.saveDraft', { id, text: '', attachmentIds: [],
      ...(composer !== undefined && { composer })
    })
    if (snapshot !== undefined) for (const item of snapshot.items) if (item.ref !== undefined) await window.cogent.engineRequest('attachments.release', { id: item.ref.id })
    if (get().drafts[id] === snapshot) set(state => { const drafts = { ...state.drafts }; delete drafts[id]; return { drafts } })
    set(state => {
      const chatDrafts = { ...state.chatDrafts }
      delete chatDrafts[sessionId]
      const hostDraftSessions = { ...state.hostDraftSessions }
      delete hostDraftSessions[sessionId]
      return { chatDrafts, hostDraftSessions }
    })
    removeStorage(journalKey(id)); removeStorage(`cogent.chat-draft.${sessionId}`)
  },
  consume: (id, snapshot, token) => {
    if (submissions.get(id) !== token) return false
    get().finishSubmission(id, token)
    const keys = new Set(snapshot.items.map((i) => i.key))
    snapshot.items.forEach(item => releaseDirectory(id, item.directory))
    keys.forEach((key) => sources.delete(key))
    patch(id, (d) => {
      const same = d.edit === snapshot.edit
      const retained = same ? [] : d.entities
      const pictureKeys = referencePictureKeys(retained), imageIds = referenceImageIds(retained)
      return {
      ...d,
      text: same ? '' : d.text,
      entities: retained,
      receipt: undefined,
      edit: d.edit + 1,
      items: d.items.filter(i => !keys.has(i.key) || pictureKeys.has(i.key) || (i.ref !== undefined && imageIds.has(i.ref.id))),
      rejections: d.rejections === snapshot.rejections ? [] : d.rejections
      }
    })
    save(id)
    return true
  }
}))
