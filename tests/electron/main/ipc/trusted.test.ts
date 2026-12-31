/** 直接驱动统一入口：登记不等于永久信任，页面/顶层 frame/角色/代次均须匹配。 */
import { EventEmitter } from 'node:events'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { IpcMainInvokeEvent, WebContents } from 'electron'
import { registerCredentialsIpc } from '../../../../src/electron/main/ipc/credentials'
import { IPC } from '../../../../src/shared/ipc'
const { handlers } = vi.hoisted(() => ({ handlers: new Map<string, (...args: unknown[]) => Promise<unknown>>() }))
vi.mock('electron', () => ({ ipcMain: { handle: (channel: string, handler: (...args: unknown[]) => Promise<unknown>) => handlers.set(channel, handler) } }))
import { captureCaller, checkCurrentCaller, guardSubframeNavigation, handleTrusted, isAppDocument, registerTrustedContents } from '../../../../src/electron/main/ipc/trusted'

const url = 'https://cogent.test/index.html'
function page(role: 'main' | 'console' | 'guest' = 'main') {
  let current = url
  const frame = { url, isDestroyed: () => false }
  const emitter = Object.assign(new EventEmitter(), { getURL: () => current, mainFrame: frame, isDestroyed: () => false })
  const contents = emitter as unknown as WebContents
  registerTrustedContents(contents, role, url)
  const event = { sender: contents, senderFrame: frame } as unknown as IpcMainInvokeEvent
  return { emitter, contents, frame, event, navigate: (target: string) => { current = target; frame.url = target } }
}
beforeEach(() => { handlers.clear(); vi.stubEnv('ELECTRON_RENDERER_URL', url) })
afterEach(() => vi.unstubAllEnvs())

it('拒绝未登记页面、iframe 与主窗口导航后的外来文档', async () => {
  const action = vi.fn(() => 'secret')
  handleTrusted(IPC.credentialsGet, action)
  const invoke = handlers.get(IPC.credentialsGet)!
  const main = page()
  await expect(invoke(main.event)).resolves.toBe('secret')
  await expect(invoke({ sender: {}, senderFrame: {} })).rejects.toThrow('未获授权')
  await expect(invoke({ sender: main.contents, senderFrame: {} })).rejects.toThrow('未获授权')
  main.navigate('https://foreign.test/')
  await expect(invoke(main.event)).rejects.toThrow('未获授权')
  expect(action).toHaveBeenCalledOnce()
})

it('控制台可读观测，不能读取密钥或修改会话', async () => {
  const consolePage = page('console')
  handleTrusted(IPC.credentialsGet, vi.fn())
  handleTrusted(IPC.engineRequest, (_event, payload: { method: string }) => payload.method)
  await expect(handlers.get(IPC.credentialsGet)!(consolePage.event)).rejects.toThrow('未获授权')
  await expect(handlers.get(IPC.engineRequest)!(consolePage.event, { method: 'inspect.entries' })).resolves.toBe('inspect.entries')
  await expect(handlers.get(IPC.engineRequest)!(consolePage.event, { method: 'session.delete' })).rejects.toThrow('无权')
})

it('托管搜索授权只允许主窗写，校验版本并仅将保存结果交给 Host', async () => {
  const setHostedSearch = vi.fn().mockReturnValue({ apiKey: 'test-key', hostedSearch: 'deepseek-official' })
  const applyCredential = vi.fn().mockResolvedValue(undefined)
  registerCredentialsIpc({ applyCredential } as never, { setHostedSearch } as never)
  const invoke = handlers.get(IPC.credentialsHostedSearch)!
  const input = { providerId: 'custom/p', revision: 'rev-1', enabled: true }
  await expect(invoke(page('guest').event, input)).rejects.toThrow('未获授权')
  await expect(invoke(page('console').event, input)).rejects.toThrow('未获授权')
  await expect(invoke(page().event, { ...input, enabled: 'true' })).rejects.toThrow('托管搜索授权')
  expect(setHostedSearch).not.toHaveBeenCalled()
  await expect(invoke(page().event, input)).resolves.toEqual({ ok: true })
  expect(setHostedSearch).toHaveBeenCalledExactlyOnceWith('custom/p', 'rev-1', true)
  expect(applyCredential).toHaveBeenCalledExactlyOnceWith('custom/p', 'test-key', 'deepseek-official')
})

it('同 URL 重载使在途请求和异步写入失效', async () => {
  const main = page()
  let release!: () => void
  const wait = new Promise<void>(resolve => { release = resolve })
  const write = vi.fn()
  handleTrusted(IPC.settingsSave, async () => { await wait; checkCurrentCaller(); write() })
  const pending = handlers.get(IPC.settingsSave)!(main.event)
  const assertion = expect(pending).rejects.toThrow('文档已失效')
  main.emitter.emit('did-start-navigation', {}, url, false, true)
  release()
  await assertion
  expect(write).not.toHaveBeenCalled()
  expect(() => captureCaller(main.event, ['main'])).not.toThrow()
})

it('不允许外来导航与重定向，demo 精确匹配具体页面', () => {
  const main = page()
  const preventDefault = vi.fn()
  main.emitter.emit('will-frame-navigate', { url: 'https://foreign.test/', isMainFrame: true, preventDefault })
  main.emitter.emit('will-redirect', { preventDefault, url: 'https://foreign.test/', isMainFrame: true })
  expect(preventDefault).toHaveBeenCalledTimes(2)
  expect(isAppDocument('https://cogent.test/demo.html', 'demo.html')).toBe(true)
  for (const target of ['https://cogent.test/sub/demo.html', 'https://foreign.test/demo.html', 'file:///tmp/demo.html', 'https://cogent.test/demo.html?other'])
    expect(isAppDocument(target, 'demo.html')).toBe(false)
})

it('子 frame 的导航与重定向按 scheme 交给受控展示协议的 owner；正在展示它的 frame 要去别处也由它决定', () => {
  const main = page()
  const decisions: Array<{ url: string; frameUrl?: string }> = []
  const removeGuard = guardSubframeNavigation((navigation, contents) => {
    if (![navigation.url, navigation.frameUrl].some(value => value?.startsWith('cogent-guarded:'))) return undefined
    expect(contents).toBe(main.contents)
    decisions.push(navigation)
    return navigation.url.startsWith('cogent-guarded://ok/')
  })
  const preventDefault = vi.fn()
  const subframe = (url: string, frame: { url: string } | null, isMainFrame = false) => main.emitter.emit('will-frame-navigate', { url, isMainFrame, frame, preventDefault })
  // 未登记的 scheme 维持现状：守卫不被请教，也不拦
  subframe('https://other.test/frame.html', { url: 'https://cogent.test/' })
  expect(preventDefault).not.toHaveBeenCalled()
  expect(decisions).toEqual([])
  // 目标是受控协议：首次装载时 frame 还没有地址
  subframe('cogent-guarded://ok/a/page.html', { url: '' })
  expect(preventDefault).not.toHaveBeenCalled()
  expect(decisions.at(-1)).toEqual({ url: 'cogent-guarded://ok/a/page.html', frameUrl: '' })
  subframe('cogent-guarded://no/a/page.html', { url: 'cogent-guarded://ok/a/page.html' })
  expect(preventDefault).toHaveBeenCalledOnce()
  expect(decisions.at(-1)).toEqual({ url: 'cogent-guarded://no/a/page.html', frameUrl: 'cogent-guarded://ok/a/page.html' })
  // 受控协议里的 frame 要去别的 scheme：目标 scheme 没有守卫，仍按发起 frame 的 scheme 找它的 owner
  subframe('https://evil.test/', { url: 'cogent-guarded://ok/a/page.html' })
  expect(preventDefault).toHaveBeenCalledTimes(2)
  expect(decisions.at(-1)).toEqual({ url: 'https://evil.test/', frameUrl: 'cogent-guarded://ok/a/page.html' })
  // 拿不到 frame 事实时照常判定
  subframe('cogent-guarded://no/a/page.html', null)
  expect(preventDefault).toHaveBeenCalledTimes(3)
  expect(decisions.at(-1)).toEqual({ url: 'cogent-guarded://no/a/page.html', frameUrl: undefined })
  main.emitter.emit('will-redirect', { preventDefault, url: 'cogent-guarded://no/a/page.html', isMainFrame: false })
  expect(preventDefault).toHaveBeenCalledTimes(4)
  main.emitter.emit('will-redirect', { preventDefault, url: 'https://other.test/', frame: { url: 'cogent-guarded://ok/a/page.html' }, isMainFrame: false })
  expect(preventDefault).toHaveBeenCalledTimes(5)
  expect(decisions.at(-1)).toEqual({ url: 'https://other.test/', frameUrl: 'cogent-guarded://ok/a/page.html' })
  // 主 frame 仍只按受信文档判定，不请教子 frame 的守卫
  subframe('cogent-guarded://ok/a/page.html', { url }, true)
  expect(preventDefault).toHaveBeenCalledTimes(6)
  expect(decisions).toHaveLength(6)
  removeGuard()
})
