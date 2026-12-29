/** 草稿异步身份与同步恢复日志，覆盖页面卸载之外的存活边界。 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { bindChatDraft, EMPTY_DRAFT, useAttachmentStore } from '@/stores/attachments'
import { attachmentMime, type AttachmentRef, type DirectoryRef, type NativeAttachmentSelection } from '@shared/attachments'

const previous = window.cogent
const ref: AttachmentRef = { id: '11111111-1111-1111-1111-111111111111', name: 'a.txt', size: 3, mime: 'text/plain', sha256: 'a'.repeat(64) }
const request = vi.fn()
const selectedPaths = new Map<string, string>()
let describeSource = (path: string): AttachmentRef => reference(path)
const select = (path: string, directory?: DirectoryRef): NativeAttachmentSelection => {
  const selectionId = crypto.randomUUID(); selectedPaths.set(selectionId, path)
  return { selectionId, info: directory ?? describeSource(path) }
}
const folder = (draftId: string, path: string, name = path.split('/').at(-1)!): DirectoryRef => ({
  kind: 'directory', id: crypto.randomUUID(), owner: { kind: 'draft', draftId }, name, path
})
function draft(id: string) { return useAttachmentStore.getState().drafts[id]! }
function reference(path: string, size = 3): AttachmentRef {
  const name = path.split(/[\\/]/).at(-1)!
  return { ...ref, id: crypto.randomUUID(), name, size, mime: attachmentMime(name) }
}
function sourceMock(importer: (path: string) => Promise<AttachmentRef>, size: (path: string) => number = () => 3) {
  describeSource = path => reference(path, size(path))
  const previousRequest = request.getMockImplementation()! as (method: string, params: { path?: string }) => Promise<unknown>
  request.mockImplementation((method: string, params: { path?: string }) => {
    if (method === 'attachments.describe') { const value = reference(params.path!, size(params.path!)); return Promise.resolve(value) }
    if (method === 'attachments.importPath') return importer(params.path!)
    return previousRequest(method, params)
  })
}
beforeEach(() => {
  localStorage.clear(); vi.useFakeTimers()
  selectedPaths.clear(); describeSource = path => reference(path)
  useAttachmentStore.setState({ drafts: {}, chatDrafts: {} })
  request.mockReset().mockImplementation((method: string, params: { id?: string; composer?: { revision: number } }) => {
    if (method === 'attachments.draft') return Promise.resolve({ id: params.id, text: '', attachments: [] })
    if (method === 'attachments.exists') return Promise.resolve({ ref })
    if (method === 'attachments.describe') return Promise.resolve({ name: ref.name, size: ref.size, mime: ref.mime })
    if (method === 'attachments.importPath') return Promise.resolve(ref)
    if (method === 'attachments.directory') return Promise.reject(new Error('路径已不是文件夹'))
    return Promise.resolve({ ok: true, ...(params.composer !== undefined && { composerRevision: params.composer.revision }) })
  })
  window.cogent = { ...previous, engineRequest: request,
    attachmentFromFile: () => Promise.resolve(null),
    importAttachmentSelection: (_draftId, selectionId) => request('attachments.importPath', { path: selectedPaths.get(selectionId) }) as Promise<AttachmentRef>,
    releaseAttachmentSelection: vi.fn().mockResolvedValue(undefined)
  } as typeof window.cogent
})
afterEach(async () => { await vi.runAllTimersAsync(); vi.useRealTimers(); window.cogent = previous })
describe('附件草稿', () => {
  it('目录只探测不复制，同一路径去重，移除不释放/删除目录', async () => {
    const directory = folder('folder', 'C:/文件夹.png')
    const previousRequest = request.getMockImplementation()! as (method: string, params: unknown) => Promise<unknown>
    request.mockImplementation((method: string, params: unknown) => method === 'attachments.describe' ? Promise.resolve(directory) : previousRequest(method, params))
    const store = useAttachmentStore.getState(); await store.load('folder')
    store.add('folder', [select(directory.path, directory), select(directory.path, directory)]); await vi.runAllTimersAsync()
    expect(draft('folder').items).toHaveLength(1)
    expect(draft('folder').items[0]).toMatchObject({ directory, status: 'ready', size: 0 })
    expect(request.mock.calls.some(([method]) => method === 'attachments.importPath' || method === 'attachments.begin')).toBe(false)
    expect(request.mock.calls.some(([method, params]) => method === 'attachments.saveDraft' && (params as { directories?: unknown }).directories !== undefined)).toBe(true)
    store.remove('folder', draft('folder').items[0].key); await vi.runAllTimersAsync()
    expect(request.mock.calls.some(([method]) => method === 'attachments.release')).toBe(false)
  })
  it('目录草稿重启可恢复，路径暂失保留错误卡，修复后可重试', async () => {
    const directory = folder('dir-recover', 'C:/目录')
    localStorage.setItem('cogent.attachment-draft.dir-recover', JSON.stringify({ version: 1, text: '目录正文', items: [{ key: 'directory', name: directory.name, size: 0, directory }] }))
    const previousRequest = request.getMockImplementation()! as (method: string, params: unknown) => Promise<unknown>
    let exists = false
    request.mockImplementation((method: string, params: unknown) => method === 'attachments.directory' ? (exists ? Promise.resolve(directory) : Promise.reject(new Error('ENOENT'))) :
      method === 'attachments.draft' ? Promise.resolve({ id: 'dir-recover', text: '', attachments: [], directories: [directory] }) : previousRequest(method, params))
    const store = useAttachmentStore.getState(); await store.load('dir-recover')
    expect(draft('dir-recover').text).toBe('目录正文')
    expect(draft('dir-recover').items[0]).toMatchObject({ directory, status: 'error' })
    exists = true; store.retry('dir-recover', 'directory'); await vi.runAllTimersAsync()
    expect(draft('dir-recover').items[0]).toMatchObject({ directory, status: 'ready' })
    expect(request.mock.calls.some(([method]) => method === 'attachments.importPath')).toBe(false)
  })
  it('已引用的目录变成文件后重试仍报错，不自动复制并变更引用语义', async () => {
    const directory = folder('changed-dir', 'C:/目录')
    const store = useAttachmentStore.getState(); await store.load('changed-dir')
    useAttachmentStore.setState({ drafts: { 'changed-dir': { ...draft('changed-dir'), items: [{ key: 'dir', name: directory.name, size: 0, directory, status: 'error' }] } } })
    store.retry('changed-dir','dir'); await vi.runAllTimersAsync()
    expect(draft('changed-dir').items[0]).toMatchObject({ directory, status: 'error', error: '路径已不是文件夹' })
    expect(request.mock.calls.some(([method]) => method === 'attachments.importPath')).toBe(false)
  })
  it('仅旧 localStorage 自报的目录不授信，也不进入 Host 保存；Host 新登记目录可补回旧日志', async () => {
    const unauthorized: DirectoryRef = { kind: 'directory', name: '伪造', path: 'C:/private' }
    localStorage.setItem('cogent.attachment-draft.owner-recover', JSON.stringify({ version: 1, text: '旧文字', items: [{ key: 'fake', name: unauthorized.name, size: 0, directory: unauthorized }] }))
    const registered = folder('owner-recover', 'C:/selected')
    const fallback = request.getMockImplementation()! as (method: string, params: unknown) => Promise<unknown>
    request.mockImplementation((method: string, params: unknown) => method === 'attachments.draft' ?
      Promise.resolve({ id: 'owner-recover', text: '', attachments: [], directories: [registered], pendingDirectories: [registered] }) :
      method === 'attachments.directory' ? Promise.resolve(registered) : fallback(method, params))
    await useAttachmentStore.getState().load('owner-recover'); await vi.runAllTimersAsync()
    expect(draft('owner-recover').items).toHaveLength(2)
    expect(draft('owner-recover').items[0].status).toBe('error')
    expect(draft('owner-recover').items[0].error).toContain('未登记')
    expect(draft('owner-recover').items[1]).toMatchObject({ status: 'ready', directory: registered })
    expect(request).toHaveBeenCalledWith('attachments.saveDraft', { id: 'owner-recover', text: '旧文字', attachmentIds: [], directories: [registered] })
    expect(request.mock.calls.some(([method]) => method === 'attachments.describe' || method === 'attachments.importPath')).toBe(false)
  })
  it('移除目录后的同步日志优先于尚未保存的旧 manifest，不把已删除目录补回', async () => {
    const directory = folder('removed-journal', 'C:/removed')
    localStorage.setItem('cogent.attachment-draft.removed-journal', JSON.stringify({ version: 1, text: '保留正文', items: [] }))
    const fallback = request.getMockImplementation()! as (method: string, params: unknown) => Promise<unknown>
    request.mockImplementation((method: string, params: unknown) => method === 'attachments.draft' ?
      Promise.resolve({ id: 'removed-journal', text: '', attachments: [], directories: [directory], pendingDirectories: [] }) : fallback(method, params))
    await useAttachmentStore.getState().load('removed-journal'); await vi.runAllTimersAsync()
    expect(draft('removed-journal').items).toEqual([])
    expect(draft('removed-journal').text).toBe('保留正文')
    expect(request.mock.calls.some(([method]) => method === 'attachments.directory')).toBe(false)
  })
  it('仅导入不创建聊天，切换后回包只修改原草稿', async () => {
    await useAttachmentStore.getState().load('new-a'); await useAttachmentStore.getState().load('new-b')
    useAttachmentStore.getState().add('new-a', [select('C:/a.txt')]); await vi.runAllTimersAsync()
    expect(draft('new-a').items[0]).toMatchObject({ status: 'ready', ref })
    expect(draft('new-b').items).toEqual([])
    expect(request.mock.calls.some(([method]) => method === 'session.create')).toBe(false)
  })
  it('移除后的迟到导入结果不能复活附件', async () => {
    await useAttachmentStore.getState().load('new-remove')
    let finish!: (value: AttachmentRef) => void
    window.cogent.attachmentFromFile = () => new Promise<NativeAttachmentSelection>((resolve) => { finish = () => resolve(select('C:/a.txt')) })
    useAttachmentStore.getState().add('new-remove', [new File(['abc'], 'a.txt')])
    const key = draft('new-remove').items[0].key; useAttachmentStore.getState().remove('new-remove', key)
    finish(ref); await vi.runAllTimersAsync(); expect(draft('new-remove').items).toEqual([])
  })
  it('旧提交成功不能清新提交/后续编辑；成功只消费自己的附件快照', async () => {
    const store = useAttachmentStore.getState(); await store.load('chat-a'); store.setText('chat-a', '同文')
    const snapshot = draft('chat-a'); const old = store.startSubmission('chat-a'); const current = store.startSubmission('chat-a')
    store.consume('chat-a', snapshot, old); expect(draft('chat-a').text).toBe('同文')
    store.setText('chat-a', '后续输入'); store.consume('chat-a', snapshot, current); expect(draft('chat-a').text).toBe('后续输入')
    const next = draft('chat-a'); store.consume('chat-a', next, store.startSubmission('chat-a')); expect(draft('chat-a').text).toBe('')
  })
  it('核对丢失的回执时清理已发送目录和附件，保留后来编辑的正文及新目录', async () => {
    const id = 'chat-receipt'
    const sent = folder(id, 'C:/sent')
    const added = folder(id, 'C:/added')
    const store = useAttachmentStore.getState()
    useAttachmentStore.setState({ drafts: { [id]: { ...EMPTY_DRAFT, loaded: true, text: '已发送正文', edit: 12, items: [
      { key: 'sent-dir', name: sent.name, size: 0, status: 'ready', directory: sent },
      { key: ref.id, name: ref.name, size: ref.size, status: 'ready', ref }
    ] } } })
    const submission = vi.fn().mockResolvedValue({ status: 'accepted', runId: 'r1', turnId: 'u1', directoryIds: [sent.id] })
    window.cogent = { ...window.cogent, workspaceContext: { submission } } as unknown as typeof window.cogent
    await store.rememberSubmission(id, draft(id), 'receipt', 'u1', [ref.id])
    const checking = store.confirmSubmission(id)
    store.setText(id, '新内容')
    useAttachmentStore.setState({ drafts: { [id]: { ...draft(id),
      items: [...draft(id).items, { key: 'new-dir', name: added.name, size: 0, status: 'ready', directory: added }] } } })
    await expect(checking).resolves.toBe(true)
    expect(submission).toHaveBeenCalledExactlyOnceWith({ sessionId: 'receipt', inputId: 'u1' })
    expect(draft(id)).toMatchObject({ text: '新内容', receipt: undefined, items: [{ directory: added }] })
    expect(request).toHaveBeenCalledWith('attachments.releaseDirectory', { id: sent.id, draftId: id })
    expect(request).not.toHaveBeenCalledWith('attachments.releaseDirectory', { id: added.id, draftId: id })
  })
  it('本地日志配额不足时仍可凭 Host 的持久确认发送', async () => {
    const id = 'receipt-storage'
    const store = useAttachmentStore.getState()
    await store.load(id)
    store.setText(id, '保留这条')
    window.cogent = { ...window.cogent, workspaceContext: {} } as typeof window.cogent
    const storage = vi.spyOn(Storage.prototype, 'setItem').mockImplementationOnce(() => { throw new DOMException('配额已满', 'QuotaExceededError') })
    try {
      await store.rememberSubmission(id, draft(id), 's1', 'u1', [])
      expect(request).toHaveBeenCalledWith('attachments.saveDraft', expect.objectContaining({
        composer: { version: 1, revision: draft(id).edit, entities: [], pictures: [],
          receipt: { sessionId: 's1', inputId: 'u1', edit: draft(id).edit, attachmentIds: [] } }
      }))
      expect(draft(id)).toMatchObject({ text: '保留这条', receipt: { inputId: 'u1' }, error: null })
    } finally { storage.mockRestore() }
  })
  it('浏览器同修订的旧日志缺少回执时，从 Host 草稿恢复待确认身份', async () => {
    const id = 'new-confirmation'
    const receipt = { sessionId: 's1', inputId: 'u1', attachmentIds: [], edit: 12 }
    localStorage.setItem('cogent.attachment-draft.' + id, JSON.stringify({ version: 3, text: '核对这份', entities: [], items: [], edit: 12 }))
    request.mockImplementation((method: string) => Promise.resolve(method === 'attachments.draft'
      ? { id, text: '核对这份', attachments: [], composer: { version: 1, revision: 12, entities: [], receipt } } : { ok: true }))
    await useAttachmentStore.getState().load(id)
    expect(draft(id)).toMatchObject({ text: '核对这份', receipt, loaded: true })
  })
  it('移除配图再重试时，旧复制和旧错误均不能修改新预约', async () => {
    const id = 'chat-picture'
    const key = crypto.randomUUID()
    const refId = crypto.randomUUID()
    const entity = { kind: 'workspace-reference' as const, id: refId, pictureKey: key, reference: {
      refId, capturedAt: 1, label: '文档', excerpt: '正文',
      source: { kind: 'mcp-app' as const, server: 'office', resourceLabel: '文档' }
    } }
    const store = useAttachmentStore.getState()
    await store.load(id)
    store.setContent(id, '\uFFFC', [entity])
    let resolveCopy!: (image: AttachmentRef) => void
    const fallback = request.getMockImplementation()! as (method: string, params: unknown) => Promise<unknown>
    request.mockImplementation((method: string, params: unknown) => method === 'attachments.copyToDraft'
      ? new Promise<AttachmentRef>(resolve => { resolveCopy = resolve }) : fallback(method, params))
    const first = store.reservePicture(id, key, 'selection')!
    const copying = store.copyPicture(id, key, ref.id, 'picture')
    store.clearContent(id)
    store.setContent(id, '\uFFFC', [entity])
    const current = store.reservePicture(id, key, 'panel')
    resolveCopy({ ...ref, mime: 'image/png' })
    await copying
    store.failPicture(id, first, '旧截图失败')
    expect(draft(id).items[0]).toBe(current)
    expect(draft(id).items[0]).toMatchObject({ status: 'queued', picture: 'panel' })
    expect(request).toHaveBeenCalledWith('attachments.release', { id: ref.id })
  })
  it('Host 尚未确认时同步日志可恢复文字与原件引用，日志不序列化 File', async () => {
    const store = useAttachmentStore.getState(); await store.load('recover'); store.setText('recover', '未确认正文')
    expect(localStorage.getItem('cogent.attachment-draft.recover')).toContain('未确认正文')
    useAttachmentStore.setState({ drafts: {} }); await store.load('recover')
    expect(draft('recover').text).toBe('未确认正文'); expect(draft('recover').loaded).toBe(true)
  })
  it('删除会话后，迟到的原件校验不会恢复已绑定草稿或重新写盘', async () => {
    const sessionId = 'delete-during-recovery'
    const id = 'original-new-draft'
    const journal = `cogent.attachment-draft.${id}`
    bindChatDraft(sessionId, id)
    localStorage.setItem(journal, JSON.stringify({ version: 1, text: '已删除正文', items: [{ key: ref.id, name: ref.name, size: ref.size, ref }] }))
    let signalValidationStarted!: () => void
    const validationStarted = new Promise<void>((resolve) => { signalValidationStarted = resolve })
    let finishValidation!: (value: { ref: AttachmentRef; path: string }) => void
    const validation = new Promise<{ ref: AttachmentRef; path: string }>((resolve) => { finishValidation = resolve })
    const fallback = request.getMockImplementation()! as (method: string, params: unknown) => Promise<unknown>
    request.mockImplementation((method: string, params: unknown) => {
      if (method !== 'attachments.exists') return fallback(method, params)
      signalValidationStarted()
      return validation
    })

    const store = useAttachmentStore.getState()
    const recovery = store.load(id)
    await validationStarted
    await store.discardChat(sessionId)
    finishValidation({ ref, path: 'managed-path' })
    await recovery
    await vi.runAllTimersAsync()

    expect(draft(id)).toBeUndefined()
    expect(localStorage.getItem(journal)).toBeNull()
    expect(localStorage.getItem(`cogent.chat-draft.${sessionId}`)).toBeNull()
    expect(request.mock.calls.filter(([method]) => method === 'attachments.saveDraft')).toEqual([
      ['attachments.saveDraft', { id, text: '', attachmentIds: [] }]
    ])
  })
  it('删除本次启动尚未打开的会话时，按 Host 草稿修订清理', async () => {
    const id = 'chat-unopened'
    window.cogent = { ...window.cogent, workspaceContext: {} } as typeof window.cogent
    request.mockImplementation((method: string) => Promise.resolve(method === 'attachments.draft'
      ? { id, text: '已保存的草稿', attachments: [], composer: { version: 1, revision: 23, entities: [] } }
      : { ok: true }))
    await useAttachmentStore.getState().discardChat('unopened')
    expect(request).toHaveBeenCalledWith('attachments.saveDraft',
      { id, text: '', attachmentIds: [], composer: { version: 1, revision: 24, entities: [] } })
    expect(draft(id)).toBeUndefined()
  })
  it('未完成导入重启后显示错误，既有原件缺失也不能变成 ready', async () => {
    localStorage.setItem('cogent.attachment-draft.interrupted', JSON.stringify({ version: 1, text: '原文', items: [{ key: 'pending', name: '导入中.txt', size: 3 }] }))
    await useAttachmentStore.getState().load('interrupted'); expect(draft('interrupted').items[0]).toMatchObject({ status: 'error' })
    request.mockImplementation((method: string) => method === 'attachments.exists' ? Promise.reject(new Error('ENOENT')) :
      Promise.resolve(method === 'attachments.draft' ? { id: 'missing', text: '', attachments: [ref] } : {}))
    await useAttachmentStore.getState().load('missing'); expect(draft('missing').items[0].status).toBe('error'); expect(draft('missing').items[0].error).toContain('不可用')
  })
  it('损坏恢复日志记诊断、清理损坏条目并从引擎记录恢复（不永久卡死）', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      localStorage.setItem('cogent.attachment-draft.bad', '{broken')
      await useAttachmentStore.getState().load('bad')
      expect(draft('bad').loaded).toBe(true)
      expect(draft('bad').error).toContain('日志损坏')
      expect(localStorage.getItem('cogent.attachment-draft.bad')).toBeNull()
      expect(warn).toHaveBeenCalled()
      expect(EMPTY_DRAFT.text).toBe('')
    } finally { warn.mockRestore() }
  })
  it('discardChat 同时清理 hostDraftSessions 标记，且无草稿调用 add/remove/retry 不抛异常', async () => {
    useAttachmentStore.getState().setHostDraftSessions(['gone'])
    expect(useAttachmentStore.getState().hostDraftSessions.gone).toBe(true)
    await useAttachmentStore.getState().discardChat('gone')
    expect(useAttachmentStore.getState().hostDraftSessions.gone).toBeUndefined()
    expect(() => useAttachmentStore.getState().add('missing-draft', [])).not.toThrow()
    expect(() => useAttachmentStore.getState().remove('missing-draft', 'k')).not.toThrow()
    expect(() => useAttachmentStore.getState().retry('missing-draft', 'k')).not.toThrow()
  })
  it('100个普通文件不被20项截断，复制始终最多两项并发', async () => {
    let active = 0; let peak = 0
    sourceMock(async (path) => { active++; peak = Math.max(peak, active); await Promise.resolve(); active--; return reference(path) })
    const store = useAttachmentStore.getState(); await store.load('many')
    store.add('many', Array.from({ length: 100 }, (_, i) => select(`C:/file-${i}.txt`)))
    await vi.runAllTimersAsync()
    expect(draft('many').items).toHaveLength(100)
    expect(draft('many').items.every((item) => item.status === 'ready')).toBe(true)
    expect(peak).toBe(2); expect(draft('many').rejections).toEqual([])
    expect(new Set(draft('many').items.map((item) => item.ref!.id)).size).toBe(100)
  })
  it('21图加普通文件只拒绝第21图，未加入明细保留名称与原因', async () => {
    sourceMock((path) => Promise.resolve(reference(path)))
    const store = useAttachmentStore.getState(); await store.load('images')
    store.add('images', [...Array.from({ length: 21 }, (_, i) => `C:/image-${i}.png`), 'C:/a.txt', 'C:/b.txt'].map(path => select(path)))
    await vi.runAllTimersAsync()
    expect(draft('images').items).toHaveLength(22)
    expect(draft('images').items.every((item) => item.status === 'ready')).toBe(true)
    expect(draft('images').rejections).toEqual([{ name: 'image-20.png', reason: '每条消息最多添加 20 张图片' }])
    store.clearRejections('images'); expect(draft('images').rejections).toEqual([])
  })
  it('未知路径大小先探测，200MiB满额后多出的文件不进入复制', async () => {
    const sizes: Record<string, number> = { 'C:/a.txt': 80 * 1024**2, 'C:/b.txt': 80 * 1024**2, 'C:/c.txt': 40 * 1024**2, 'C:/extra.txt': 1, 'C:/oversize.txt': 100 * 1024**2 + 1 }
    const copied: string[] = []
    sourceMock((path) => { copied.push(path); return Promise.resolve(reference(path, sizes[path])) }, (path) => sizes[path])
    const store = useAttachmentStore.getState(); await store.load('capacity'); store.add('capacity', Object.keys(sizes).map(path => select(path)))
    await vi.runAllTimersAsync()
    expect(copied).toEqual(['C:/a.txt', 'C:/b.txt', 'C:/c.txt'])
    expect(draft('capacity').items.reduce((sum,item) => sum + item.size,0)).toBe(200 * 1024**2)
    expect(draft('capacity').rejections?.map((item) => item.name)).toEqual(['extra.txt', 'oversize.txt'])
    expect(draft('capacity').items.every((item) => item.status === 'ready')).toBe(true)
  })
  it('探测后源文件增长时释放超额副本，不将其变成ready', async () => {
    sourceMock((path) => Promise.resolve(reference(path, 50 * 1024**2)), () => 30 * 1024**2)
    const store = useAttachmentStore.getState(); await store.load('growing')
    const existing = ['a', 'b'].map((key) => ({ key, ref: reference(`C:/${key}.txt`,80 * 1024**2), name: key, size: 80 * 1024**2, status: 'ready' as const }))
    useAttachmentStore.setState({ drafts: { growing: { ...draft('growing'), items: existing } } })
    store.add('growing', [select('C:/grew.txt')]); await vi.runAllTimersAsync()
    expect(draft('growing').items).toEqual(existing)
    expect(draft('growing').rejections?.[0]).toMatchObject({ name: 'grew.txt' })
    expect(request.mock.calls.some(([method]) => method === 'attachments.release')).toBe(true)
  })
  it('排队移除不发请求，在途移除晚返回只释放，其他任务继续排队且不超并发', async () => {
    const pending = new Map<string, (value: AttachmentRef) => void>(); const started: string[] = []
    let active = 0; let peak = 0
    sourceMock((path) => new Promise((resolve) => {
      active++; peak = Math.max(peak,active); started.push(path)
      pending.set(path, (value) => { active--; pending.delete(path); resolve(value) })
    }))
    const store = useAttachmentStore.getState(); await store.load('queue')
    store.add('queue', Array.from({ length: 5 }, (_,i) => select(`C:/${i}.txt`))); await vi.runAllTimersAsync()
    expect(started).toEqual(['C:/0.txt','C:/1.txt'])
    expect(draft('queue').items.map((item) => item.status)).toEqual(['importing','importing','queued','queued','queued'])
    const items = draft('queue').items
    store.remove('queue',items[2].key); store.remove('queue',items[1].key)
    pending.get('C:/0.txt')!(reference('C:/0.txt')); await vi.runAllTimersAsync()
    expect(started).toEqual(['C:/0.txt','C:/1.txt','C:/3.txt'])
    const removed = reference('C:/1.txt'); pending.get('C:/1.txt')!(removed); await vi.runAllTimersAsync()
    expect(request).toHaveBeenCalledWith('attachments.release',{ id: removed.id })
    while (pending.size > 0) {
      const [path, finish] = [...pending][0]; finish(reference(path)); await vi.runAllTimersAsync()
    }
    expect(peak).toBe(2); expect(started).not.toContain('C:/2.txt')
    expect(draft('queue').items.map((item) => item.name)).toEqual(['0.txt','3.txt','4.txt'])
    expect(draft('queue').items.every((item) => item.status === 'ready')).toBe(true)
  })
})
