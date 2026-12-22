/** 真实浏览器装配在插件退役后归还 Session 处理器；原生回调重新进入所属实例。 */
import { EventEmitter } from 'node:events'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Session, WebContents } from 'electron'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  sessions: new Map<string, unknown>(), fromPartition: vi.fn<(partition: string) => unknown>(),
  fromId: vi.fn<(id: number) => unknown>(), question: vi.fn<() => Promise<{ response: number }>>(),
  open: vi.fn<() => Promise<Electron.OpenDialogReturnValue>>(), save: vi.fn<() => Promise<Electron.SaveDialogReturnValue>>(),
  app: { on: vi.fn(), removeListener: vi.fn(), getPath: vi.fn() }
}))
vi.mock('electron', () => ({
  app: mocks.app, session: { fromPartition: mocks.fromPartition }, webContents: { fromId: mocks.fromId },
  BrowserWindow: { fromWebContents: vi.fn() }, dialog: { showMessageBox: mocks.question, showOpenDialog: mocks.open, showSaveDialog: mocks.save },
  shell: {}, clipboard: {}, Menu: {}, protocol: {}
}))
import { BrowserTabRuntime } from '../../../../src/electron/main/browser/runtime'
import { desktopInstance, inDesktopInstance, type DesktopInstance } from '../../../../src/electron/main/application/context'
import { showMessageBox, showOpenDialog, showSaveDialog } from '../../../../src/electron/main/application/dialogs'

class ProfileSession extends EventEmitter {
  handlers = new Map<string, (request: Request) => Promise<Response>>()
  protocol = {
    handle: vi.fn((name: string, handler: (request: Request) => Promise<Response>) => {
      if (this.handlers.has(name)) throw new Error(`Protocol ${name} is already registered`)
      this.handlers.set(name, handler)
    }),
    unhandle: vi.fn((name: string) => { this.handlers.delete(name) })
  }
  webRequest = { onBeforeRequest: vi.fn(), onBeforeRedirect: vi.fn(), onCompleted: vi.fn(), onErrorOccurred: vi.fn() }
  setPermissionRequestHandler = vi.fn()
  setPermissionCheckHandler = vi.fn()
  setDevicePermissionHandler = vi.fn()
  setDisplayMediaRequestHandler = vi.fn()
  clearStorageData = vi.fn().mockResolvedValue(undefined)
  clearCache = vi.fn().mockResolvedValue(undefined)
  clearAuthCache = vi.fn().mockResolvedValue(undefined)
  closeAllConnections = vi.fn().mockResolvedValue(undefined)
}
let contentsId = 0
class Contents extends EventEmitter {
  id = ++contentsId
  mainFrame = {}
  hostWebContents: WebContents | null = null
  session = {} as Session
  url = 'https://example.org'
  destroyed = false
  type = 'window'
  send = vi.fn()
  focus = vi.fn()
  getURL = () => this.url
  getType = () => this.type
  getTitle = () => '网页'
  isDestroyed = () => this.destroyed
  isFocused = () => false
  isLoading = () => false
  getZoomFactor = () => 1
  navigationHistory = { canGoBack: () => false, canGoForward: () => false, getAllEntries: () => [], getActiveIndex: () => -1, length: () => 0 }
  setWindowOpenHandler = vi.fn()
  setAudioMuted = vi.fn()
  close = () => { this.destroyed = true; this.emit('destroyed') }
  loadURL = vi.fn((value: string) => { this.url = value; return Promise.resolve() })
}
const roots: string[] = []
const runtimes: BrowserTabRuntime[] = []
beforeEach(() => {
  vi.clearAllMocks(); mocks.sessions.clear()
  mocks.question.mockResolvedValue({ response: 1 })
  mocks.fromPartition.mockImplementation(partition => {
    let profile = mocks.sessions.get(partition)
    if (!profile) { profile = new ProfileSession(); mocks.sessions.set(partition, profile) }
    return profile
  })
})
afterEach(async () => {
  await Promise.all(runtimes.splice(0).map(runtime => runtime.dispose()))
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})
function fixture(id: string) {
  const root = mkdtempSync(join(tmpdir(), 'cogent-plugin-browser-')); roots.push(root)
  const owner = new Contents() as unknown as WebContents
  const modalInstances: Array<DesktopInstance | undefined> = []
  const abort = new AbortController()
  let modals = 0
  const instance: DesktopInstance = {
    dataRoot: join(root, 'data'), resourcesRoot: root, mainRoot: root, rendererRoot: root,
    desktopUserData: join(root, 'desktop'), partitionPrefix: id, signal: abort.signal,
    contents: new Set([owner]), handlers: new Map(), disposers: [], uiSession: {} as Session,
    getContainer: () => ({ id: 1 }) as ReturnType<DesktopInstance['getContainer']>,
    controlWindow: () => {}, openWindow: async () => {}, focus: async () => {}, trackChild: () => {},
    withModal: async (_contents, operation) => {
      modalInstances.push(desktopInstance()); modals++
      try { return await operation() } finally { modals-- }
    }
  }
  const runtime = inDesktopInstance(instance, () => new BrowserTabRuntime({ getProtectedPorts: () => [] }))
  runtimes.push(runtime)
  return { root, owner, instance, runtime, modalInstances, abort, modalCount: () => modals }
}
function ready(id: string) {
  const value = fixture(id)
  // 这里特意不留 ambient ALS：Session/guest 的原生事件没有 IPC 包裹。
  const reservation = value.runtime.reserve(value.owner, { scopeId: 'draft', tabId: 'web' })
  const profile = mocks.sessions.get(reservation.partition) as ProfileSession
  const guest = new Contents(); guest.type = 'webview'; guest.hostWebContents = value.owner
  guest.session = profile as unknown as Session; guest.url = reservation.bootstrapUrl
  mocks.fromId.mockReturnValue(guest)
  value.runtime.attach(value.owner, reservation.lease, guest.id)
  value.runtime.visibility(value.owner, reservation.lease, true)
  return { ...value, reservation, profile, guest }
}

it('同账号退役后可复用持久 Session，只有一代协议和下载监听；站点持久数据保留', async () => {
  const first = ready('same-account')
  expect(first.reservation.partition).toBe('persist:same-account-browser-v1')
  expect(first.profile.listenerCount('will-download')).toBe(1)
  await first.runtime.dispose()
  expect(first.profile.handlers.size).toBe(0)
  expect(first.profile.listenerCount('will-download')).toBe(0)
  expect(first.profile.webRequest.onBeforeRequest).toHaveBeenLastCalledWith(null)
  for (const handler of [first.profile.setPermissionRequestHandler, first.profile.setPermissionCheckHandler, first.profile.setDevicePermissionHandler, first.profile.setDisplayMediaRequestHandler]) expect(handler).toHaveBeenLastCalledWith(null)
  expect(first.owner.listenerCount('did-start-navigation')).toBe(0)
  expect(first.owner.listenerCount('render-process-gone')).toBe(0)
  expect(first.profile.closeAllConnections).toHaveBeenCalledOnce()
  expect(first.profile.clearStorageData).not.toHaveBeenCalled()
  expect(first.profile.clearAuthCache).not.toHaveBeenCalled()
  expect(first.profile.clearCache).not.toHaveBeenCalled()
  expect(() => first.runtime.reserve(first.owner, { scopeId: 'late', tabId: 'late' })).toThrow('已关闭')
  const next = ready('same-account')
  expect(next.profile).toBe(first.profile)
  expect(next.profile.handlers.size).toBe(2)
  expect(next.profile.listenerCount('will-download')).toBe(1)
  expect(next.reservation.lease).not.toBe(first.reservation.lease)
})

it('两个账号的权限原生回调各自回到实例，模态和持久站点设置不会串根', async () => {
  const a = ready('account-a'), b = ready('account-b')
  type RequestPermission = (guest: WebContents, permission: string, callback: (allowed: boolean) => void, details: { requestingUrl: string }) => void
  for (const item of [a, b]) {
    const request = item.profile.setPermissionRequestHandler.mock.calls[0][0] as RequestPermission
    const response = vi.fn()
    request(item.guest as unknown as WebContents, 'geolocation', response, { requestingUrl: `https://${item.instance.partitionPrefix}.example.org` })
    await vi.waitFor(() => expect(response).toHaveBeenCalledWith(true))
    expect(item.modalInstances).toEqual([item.instance])
    const saved = JSON.parse(readFileSync(join(item.instance.dataRoot, 'browser-settings.json'), 'utf8')) as { permissions: Record<string, string> }
    expect(saved.permissions).toEqual({ [`https://${item.instance.partitionPrefix}.example.org|geolocation`]: 'allow' })
  }
  expect(a.profile).not.toBe(b.profile)
  expect(desktopInstance()).toBeUndefined()
})

it('guest证书回调登记插件模态；退役等待预览来源租约，旧授权不可继续读取', async () => {
  const value = ready('modal-preview')
  const certificate = vi.fn()
  mocks.question.mockResolvedValueOnce({ response: 0 })
  value.guest.emit('certificate-error', { preventDefault: vi.fn() }, 'https://localhost:8080', 'self-signed', { data: 'certificate' }, certificate, true)
  await vi.waitFor(() => expect(certificate).toHaveBeenCalledWith(true))
  expect(value.modalInstances).toEqual([value.instance])
  let release!: () => void
  const source = {
    kind: 'delivery' as const, path: join(value.root, 'report.html'),
    readResource: vi.fn().mockResolvedValue({ bytes: new TextEncoder().encode('preview'), mime: 'text/html' }),
    release: vi.fn(() => new Promise<void>(resolve => { release = resolve }))
  }
  await value.runtime.localPreviewSource(value.owner, value.reservation.lease, source)
  const url = value.guest.url, oldHandler = value.profile.handlers.get('cogent-preview')!
  expect((await oldHandler(new Request(url))).status).toBe(200)
  let finished = false
  const stopping = value.runtime.dispose()
  expect(value.runtime.dispose()).toBe(stopping)
  void stopping.then(() => { finished = true })
  await vi.waitFor(() => expect(source.release).toHaveBeenCalledOnce())
  expect(finished).toBe(false)
  expect((await oldHandler(new Request(url))).status).toBe(403)
  release(); await stopping
  expect(finished).toBe(true)
})

it('打开/保存/确认原生对话框等待期间保留模态，成功与失败均释放且独立版直接委派', async () => {
  const value = fixture('dialogs')
  let finish!: (result: Electron.OpenDialogReturnValue) => void
  mocks.open.mockImplementationOnce(() => new Promise(resolve => { finish = resolve }))
  const options = { properties: ['openDirectory'] } satisfies Electron.OpenDialogOptions
  const opening = inDesktopInstance(value.instance, () => showOpenDialog(options))
  expect(value.modalCount()).toBe(1)
  expect(mocks.open).toHaveBeenCalledExactlyOnceWith(options)
  finish({ canceled: false, filePaths: ['C:/chosen'] })
  await expect(opening).resolves.toEqual({ canceled: false, filePaths: ['C:/chosen'] })
  expect(value.modalCount()).toBe(0)
  const parent = value.instance.getContainer()!
  mocks.save.mockRejectedValueOnce(new Error('save failed'))
  await expect(inDesktopInstance(value.instance, () => showSaveDialog(parent, { title: '保存' }))).rejects.toThrow('save failed')
  expect(mocks.save).toHaveBeenCalledExactlyOnceWith(parent, { title: '保存' })
  expect(value.modalCount()).toBe(0)
  await inDesktopInstance(value.instance, () => showMessageBox(parent, { message: '确认' }))
  expect(value.modalInstances).toEqual([value.instance, value.instance, value.instance])
  expect(value.modalCount()).toBe(0)
  await showMessageBox({ message: 'standalone' })
  expect(value.modalInstances).toHaveLength(3)
})

it.each(['updated', 'done', 'abort'] as const)('下载原生保存框由%s结束模态；传输不继续占用模态', async boundary => {
  const value = ready(`download-${boundary}`)
  const item = Object.assign(new EventEmitter(), {
    getFilename: () => 'report.txt', getTotalBytes: () => 100, getReceivedBytes: () => 20,
    isPaused: () => false, getSavePath: () => 'C:/chosen/report.txt', setSaveDialogOptions: vi.fn(), cancel: vi.fn()
  })
  value.profile.emit('will-download', {}, item, value.guest)
  expect(item.setSaveDialogOptions).toHaveBeenCalledOnce()
  expect(value.modalCount()).toBe(1)
  expect(value.modalInstances).toEqual([value.instance])
  if (boundary === 'abort') value.abort.abort()
  else item.emit(boundary, {}, boundary === 'done' ? 'cancelled' : 'progressing')
  await vi.waitFor(() => expect(value.modalCount()).toBe(0))
  expect(item.listenerCount('updated')).toBe(boundary === 'done' ? 0 : 1)
  expect(item.listenerCount('done')).toBe(boundary === 'done' ? 0 : 1)
  if (boundary !== 'done') {
    expect(value.runtime.listDownloads(value.owner, value.reservation.lease)[0].state).toBe('progressing')
    item.emit('done', {}, 'completed')
    expect(value.modalCount()).toBe(0)
  }
})
