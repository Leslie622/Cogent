/** 两个桌面实例共用同名渠道时，私有 invoke 与全局同步 prompt 都只由各自 owner 处理。 */
import { EventEmitter } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { IpcMainInvokeEvent, Session, WebContents } from 'electron'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { BrowserEvent, BrowserReservation } from '../../../../src/shared/browser'
import type { BrowserIpcDeps } from '../../../../src/electron/main/ipc/browser'

type Handler = (event: IpcMainInvokeEvent, ...args: unknown[]) => Promise<unknown>
const mocks = vi.hoisted(() => ({
  sessions: new Map<string, unknown>(), fromPartition: vi.fn<(partition: string) => unknown>(),
  fromId: vi.fn<(id: number) => unknown>(),
  ipcMain: { on: vi.fn(), removeListener: vi.fn(), handle: vi.fn() },
  app: { on: vi.fn(), removeListener: vi.fn(), getPath: vi.fn() }
}))
vi.mock('electron', () => ({
  app: mocks.app, ipcMain: mocks.ipcMain, session: { fromPartition: mocks.fromPartition },
  webContents: { fromId: mocks.fromId }, BrowserWindow: { fromWebContents: vi.fn() }, dialog: {},
  shell: {}, clipboard: {}, Menu: {}, protocol: {}
}))
import { desktopInstance, inDesktopInstance, type DesktopInstance } from '../../../../src/electron/main/application/context'
import { registerBrowserIpc } from '../../../../src/electron/main/ipc/browser'
import { guardSubframeNavigation, handleTrusted, registerTrustedContents } from '../../../../src/electron/main/ipc/trusted'

let nextId = 0
class Contents extends EventEmitter {
  id = ++nextId
  url = 'https://plugin.test/index.html'
  mainFrame = { url: this.url, isDestroyed: () => false }
  privateHandlers = new Map<string, Handler>()
  ipc = {
    handle: (channel: string, handler: Handler) => {
      if (this.privateHandlers.has(channel)) throw new Error(`duplicate handler ${channel}`)
      this.privateHandlers.set(channel, handler)
    },
    removeHandler: (channel: string) => { this.privateHandlers.delete(channel) }
  }
  hostWebContents: WebContents | null = null
  session = {} as Session
  type = 'window'
  destroyed = false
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
}
const instances: DesktopInstance[] = []
const roots: string[] = []
beforeEach(() => {
  vi.clearAllMocks(); mocks.sessions.clear()
  mocks.fromPartition.mockImplementation(partition => {
    let profile = mocks.sessions.get(partition)
    if (!profile) {
      profile = Object.assign(new EventEmitter(), {
        protocol: { handle: vi.fn(), unhandle: vi.fn() }, webRequest: { onBeforeRequest: vi.fn(), onBeforeRedirect: vi.fn(), onCompleted: vi.fn(), onErrorOccurred: vi.fn() },
        setPermissionRequestHandler: vi.fn(), setPermissionCheckHandler: vi.fn(),
        setDevicePermissionHandler: vi.fn(), setDisplayMediaRequestHandler: vi.fn(),
        closeAllConnections: vi.fn().mockResolvedValue(undefined)
      })
      mocks.sessions.set(partition, profile)
    }
    return profile
  })
})
afterEach(async () => {
  for (const instance of instances.splice(0)) for (const release of instance.disposers.reverse()) await release()
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})
function fixture(id: string) {
  const root = mkdtempSync(join(tmpdir(), 'cogent-plugin-ipc-')); roots.push(root)
  const contents = new Contents(), owner = contents as unknown as WebContents
  const instance: DesktopInstance = {
    dataRoot: join(root, 'data'), resourcesRoot: root, mainRoot: root, rendererRoot: root,
    desktopUserData: root, partitionPrefix: id, signal: new AbortController().signal,
    contents: new Set(), handlers: new Map(), disposers: [], uiSession: {} as Session,
    getContainer: () => null, controlWindow: () => {}, openWindow: async () => {}, focus: async () => {},
    trackChild: () => {}, withModal: (_contents, operation) => operation()
  }
  instances.push(instance)
  inDesktopInstance(instance, () => {
    registerTrustedContents(owner, 'main', contents.url)
    registerBrowserIpc({ host: { getHttpPort: () => 19000 }, getWindow: () => ({ webContents: owner }) } as BrowserIpcDeps)
  })
  const event = { sender: owner, senderFrame: contents.mainFrame } as unknown as IpcMainInvokeEvent
  const invoke = (channel: string, ...args: unknown[]) => contents.privateHandlers.get(channel)!(event, ...args)
  const browser = (method: string, params: unknown) => invoke('cogent:browser:request', { method, params })
  return { contents, owner, instance, invoke, browser }
}
async function ready(id: string) {
  const value = fixture(id)
  const reservation = await value.browser('reserve', { scopeId: 'draft', tabId: 'web' }) as BrowserReservation
  const guest = new Contents(); guest.type = 'webview'; guest.hostWebContents = value.owner
  guest.session = mocks.sessions.get(reservation.partition) as Session; guest.url = reservation.bootstrapUrl
  mocks.fromId.mockReturnValue(guest)
  await value.browser('attach', { lease: reservation.lease, webContentsId: guest.id })
  await value.browser('visibility', { lease: reservation.lease, active: true })
  return { ...value, reservation, guest }
}
function listeners() {
  return mocks.ipcMain.on.mock.calls.filter(([channel]) => channel === 'cogent:browser:prompt').map(([, listener]) => listener as (event: Electron.IpcMainEvent, raw: unknown) => void)
}
function syncEvent(contents: Contents) {
  const writes: unknown[] = []
  const event = { sender: contents, senderFrame: contents.mainFrame } as unknown as Electron.IpcMainEvent
  Object.defineProperty(event, 'returnValue', { set: value => { writes.push(value) } })
  return { event, writes }
}

it('两个实例注册同名特权invoke不进入全局ipc，销毁一个实例不撤销另一个', async () => {
  const a = fixture('a'), b = fixture('b'), channel = 'cogent:test:same-channel'
  for (const value of [a, b]) inDesktopInstance(value.instance, () => handleTrusted(channel, () => desktopInstance()?.partitionPrefix))
  expect(mocks.ipcMain.handle).not.toHaveBeenCalled()
  await expect(a.invoke(channel)).resolves.toBe('a')
  await expect(b.invoke(channel)).resolves.toBe('b')
  for (const release of a.instance.disposers.splice(0).reverse()) await release()
  expect(a.contents.privateHandlers.size).toBe(0)
  await expect(b.invoke(channel)).resolves.toBe('b')
  expect(desktopInstance()).toBeUndefined()
})

it('两个插件实例使用同一展示协议时分别约束自己的子 frame 导航', () => {
  const first = fixture('a'), second = fixture('b')
  const register = (value: typeof first) => inDesktopInstance(value.instance, () => guardSubframeNavigation(navigation =>
    navigation.url === `cogent-sandbox://${value.instance.partitionPrefix}.html-render/page.html`))
  const stopFirst = register(first)
  register(second)
  const navigate = (value: typeof first, host: string, type = 'will-frame-navigate') => {
    const preventDefault = vi.fn()
    value.contents.emit(type, { url: `cogent-sandbox://${host}.html-render/page.html`, isMainFrame: false, preventDefault })
    return preventDefault
  }
  expect(navigate(first, 'a')).not.toHaveBeenCalled()
  expect(navigate(second, 'b')).not.toHaveBeenCalled()
  expect(navigate(first, 'b')).toHaveBeenCalledOnce()
  expect(navigate(second, 'a', 'will-redirect')).toHaveBeenCalledOnce()
  stopFirst()
  expect(navigate(second, 'a')).toHaveBeenCalledOnce()
})

it('全局prompt仅所属实例可答复；监听顺序和畸形载荷不让外来实例提前写returnValue', async () => {
  const a = await ready('prompt-a'), b = await ready('prompt-b')
  const callbacks = listeners()
  expect(callbacks).toHaveLength(2)
  for (const [value, order] of [[a, callbacks], [b, [...callbacks].reverse()]] as const) {
    const { event, writes } = syncEvent(value.guest)
    const payload = { kind: 'prompt', message: value.instance.partitionPrefix, defaultValue: '' }
    for (const listener of order) listener(event, payload)
    expect(writes).toEqual([])
    const prompt = value.contents.send.mock.calls.map(([, message]) => message as BrowserEvent).find(message => message.type === 'prompt')
    expect(prompt?.type).toBe('prompt')
    if (prompt?.type !== 'prompt') throw new Error('missing prompt')
    await value.browser('promptReply', { lease: value.reservation.lease, requestId: prompt.requestId, value: `reply-${value.instance.partitionPrefix}` })
    expect(writes).toEqual([`reply-${value.instance.partitionPrefix}`])
    const malformed = syncEvent(value.guest)
    for (const listener of callbacks) listener(malformed.event, { message: 123 })
    expect(malformed.writes).toEqual([null])
  }
  const unknown = syncEvent(new Contents())
  for (const listener of callbacks) listener(unknown.event, { message: 123 })
  expect(unknown.writes).toEqual([])
})

it('网页原生popup的prompt归父标签实例，外来监听不会覆盖答复', async () => {
  await ready('popup-foreign')
  const owner = await ready('popup-owner'), contents = new Contents()
  let destroyed = false
  const popup = Object.assign(new EventEmitter(), {
    webContents: contents, isDestroyed: () => destroyed,
    destroy: () => { destroyed = true; popup.emit('closed') }
  })
  owner.guest.emit('did-create-window', popup)
  const { event, writes } = syncEvent(contents)
  for (const listener of listeners()) listener(event, { kind: 'confirm', message: 'popup', defaultValue: '' })
  expect(writes).toEqual([])
  const prompt = owner.contents.send.mock.calls.map(([, message]) => message as BrowserEvent).find(message => message.type === 'prompt')
  if (prompt?.type !== 'prompt') throw new Error('missing popup prompt')
  await owner.browser('promptReply', { lease: owner.reservation.lease, requestId: prompt.requestId, value: 'yes' })
  expect(writes).toEqual(['yes'])
})

it('重复开关副窗立即释放页面和清理闭包，不累积到账号退出', () => {
  const { instance, owner } = fixture('children')
  const count = instance.disposers.length
  for (let i = 0; i < 40; i++) {
    const child = new Contents()
    inDesktopInstance(instance, () => registerTrustedContents(child as unknown as WebContents, 'console', child.url))
    expect(instance.contents.size).toBe(2)
    child.close()
    expect([...instance.contents]).toEqual([owner])
    expect(instance.disposers.length).toBe(count)
  }
})
