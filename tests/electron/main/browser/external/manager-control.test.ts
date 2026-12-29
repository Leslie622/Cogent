/** P6 外部浏览器管理器、存储隔离、控制薄壳与协议校验单测。 */
import { mkdtempSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import WebSocket from 'ws'
import { explainBrowserCommandError, isBrowserReply } from '../../../../../src/protocol'
import { EXTENSION_BRIDGE_PATH, EXTENSION_ID, EXTENSION_PROTOCOL_VERSION } from '../../../../../src/electron/main/browser/external/extension-constants'
import { ExternalBrowserControlSession } from '../../../../../src/electron/main/browser/external/control'
import { ExternalBrowserManager, sanitizeExternalUrl } from '../../../../../src/electron/main/browser/external/manager'
import { ExternalBrowserStore } from '../../../../../src/electron/main/browser/external/store'

vi.mock('electron', () => ({
  nativeImage: {
    createFromBuffer: () => ({
      isEmpty: () => false,
      getSize: () => ({ width: 2, height: 2 }),
      toPNG: () => Buffer.from('png'),
      toBitmap: () => Buffer.alloc(16, 255)
    })
  }
}))

const tempDirs: string[] = []
const managers: ExternalBrowserManager[] = []
const sockets: WebSocket[] = []

afterEach(async () => {
  for (const ws of sockets.splice(0)) {
    if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) ws.close()
  }
  for (const mgr of managers.splice(0)) await mgr.dispose()
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function rawToJson(data: WebSocket.RawData): Record<string, unknown> {
  const buf = Buffer.isBuffer(data) ? data : Array.isArray(data) ? Buffer.concat(data) : Buffer.from(data)
  return JSON.parse(buf.toString('utf8')) as Record<string, unknown>
}

interface FakeExtTab {
  id: number
  windowId: number
  url: string
  title: string
  active: boolean
  status: string
  groupId: number
  incognito: boolean
}

async function attachFakeExtension(
  manager: ExternalBrowserManager,
  installId: string,
  browser: 'chrome' | 'edge',
  initialTabs: FakeExtTab[],
  options: {
    onCdp?: (method: string, params: Record<string, unknown>) => unknown
    onCreateWindow?: (params: Record<string, unknown>) => { windowId: number; tabs: FakeExtTab[] }
  } = {}
) {
  const port = await manager.ensureBridgeStarted()
  const ws = new WebSocket(`ws://127.0.0.1:${port}${EXTENSION_BRIDGE_PATH}`, {
    headers: { Origin: `chrome-extension://${EXTENSION_ID}` }
  })
  sockets.push(ws)
  const detachedTabs: number[] = []
  const closedTabs: number[] = []
  const revealedTabs: number[] = []
  const attachedTabs: number[] = []
  const groupCalls: unknown[] = []
  const tabs = [...initialTabs]

  await new Promise<void>((resolve, reject) => {
    ws.once('open', () => resolve())
    ws.once('error', reject)
  })
  const existingToken = manager.store.getToken(installId)

  ws.on('message', raw => {
    const msg = rawToJson(raw) as { type: string; id?: number; method?: string; params?: Record<string, unknown> }
    if (msg.type !== 'rpc') return
    if (msg.method === 'tabs.list') {
      ws.send(JSON.stringify({ type: 'response', id: msg.id, result: tabs }))
    } else if (msg.method === 'windows.create') {
      const created = options.onCreateWindow?.(msg.params ?? {}) ?? {
        windowId: 90,
        tabs: [{ id: 901, windowId: 90, url: typeof msg.params?.url === 'string' ? msg.params.url : '', title: '新任务页', active: true, status: 'complete', groupId: -1, incognito: false }]
      }
      tabs.push(...created.tabs)
      ws.send(JSON.stringify({ type: 'response', id: msg.id, result: { windowId: created.windowId, createdFocused: false, lastFocusedWindowId: 1, tabs: created.tabs } }))
    } else if (msg.method === 'tabs.group') {
      groupCalls.push(msg.params)
      ws.send(JSON.stringify({ type: 'response', id: msg.id, result: { groupId: 7 } }))
    } else if (msg.method === 'tabs.close') {
      if (typeof msg.params?.tabId === 'number') {
        closedTabs.push(msg.params.tabId)
        const idx = tabs.findIndex(t => t.id === msg.params?.tabId)
        if (idx >= 0) tabs.splice(idx, 1)
      }
      ws.send(JSON.stringify({ type: 'response', id: msg.id, result: { closed: true } }))
    } else if (msg.method === 'tabs.reveal') {
      const tabId = typeof msg.params?.tabId === 'number' ? msg.params.tabId : -1
      revealedTabs.push(tabId)
      const hit = tabs.find(t => t.id === tabId)
      if (hit) {
        for (const t of tabs) if (t.windowId === hit.windowId) t.active = t.id === tabId
      }
      ws.send(JSON.stringify({ type: 'response', id: msg.id, result: hit }))
    } else if (msg.method === 'debugger.attach') {
      if (typeof msg.params?.tabId === 'number') attachedTabs.push(msg.params.tabId)
      ws.send(JSON.stringify({ type: 'response', id: msg.id, result: { attached: true } }))
    } else if (msg.method === 'debugger.detach') {
      if (typeof msg.params?.tabId === 'number') detachedTabs.push(msg.params.tabId)
      ws.send(JSON.stringify({ type: 'response', id: msg.id, result: { detached: true } }))
    } else if (msg.method === 'debugger.send') {
      const cdpMethod = typeof msg.params?.cdpMethod === 'string' ? msg.params.cdpMethod : ''
      const cdpParams = (msg.params?.cdpParams ?? {}) as Record<string, unknown>
      const result = options.onCdp?.(cdpMethod, cdpParams) ?? {}
      ws.send(JSON.stringify({ type: 'response', id: msg.id, result }))
    } else if (msg.method === 'bridge.disconnect') {
      ws.send(JSON.stringify({ type: 'response', id: msg.id, result: { ok: true } }))
      ws.close(1000, 'Disconnect')
    }
  })

  const welcome = new Promise<void>((resolve, reject) => {
    const onMsg = (data: WebSocket.RawData) => {
      if (rawToJson(data).type === 'welcome') {
        ws.off('close', onClose)
        ws.off('message', onMsg)
        resolve()
      }
    }
    const onClose = (code: number) => {
      ws.off('message', onMsg)
      reject(new Error(`closed:${code}`))
    }
    ws.on('message', onMsg)
    ws.once('close', onClose)
  })
  ws.send(JSON.stringify({
    type: 'hello',
    protocolVersion: EXTENSION_PROTOCOL_VERSION,
    extId: EXTENSION_ID,
    installId,
    runtimeInstanceId: `rt-${installId}`,
    browserHint: browser,
    ...(existingToken !== undefined && { reconnectToken: existingToken }),
    attachedTabs: []
  }))
  await welcome
  await manager.refreshAll()
  return { ws, detachedTabs, closedTabs, revealedTabs, attachedTabs, groupCalls, tabs }
}

function makeManager(portBase: number) {
  const dir = mkdtempSync(join(tmpdir(), 'cogent-ext-mgr-'))
  tempDirs.push(dir)
  const manager = new ExternalBrowserManager({ root: dir, portStart: portBase, portEnd: portBase + 5 })
  managers.push(manager)
  return { dir, manager }
}

describe('协议校验与 URL 脱敏', () => {
  it('open.{browser,environment,profile} 与 click/close 参数校验准确', () => {
    expect(explainBrowserCommandError({ kind: 'act', target: 'new', action: 'open', browser: 'chrome' })).toBeNull()
    expect(explainBrowserCommandError({ kind: 'act', target: 'new', action: 'open', browser: 'edge', url: 'about:blank' })).toBeNull()
    expect(explainBrowserCommandError({ kind: 'act', target: 'new', action: 'open', url: 'https://example.com', browser: 'edge', environment: 'isolated', profile: 'qa' })).toBeNull()
    expect(explainBrowserCommandError({ kind: 'act', target: 'new', action: 'open', url: 'https://example.com', environment: 'isolated' })).toContain('chrome')
    expect(explainBrowserCommandError({ kind: 'act', target: 'new', action: 'open', url: 'https://example.com', browser: 'builtin', profile: 'work' })).toContain('内置浏览器')
    expect(explainBrowserCommandError({ kind: 'act', target: 'page:abcdef123456', action: 'click', observation: 'obs1', control: 1, timeoutMs: 8000 })).toBe('click 不支持字段：timeoutMs')
    expect(explainBrowserCommandError({ kind: 'act', target: 'page:abcdef123456', action: 'close' })).toBeNull()
    expect(explainBrowserCommandError({ kind: 'act', target: 'page:abcdef123456', action: 'close', observation: 'obs1' })).toBe('close 不支持字段：observation')
  })

  it('sanitizeExternalUrl 保留普通业务路径并仅脱敏查询凭据与高熵路径段', () => {
    expect(sanitizeExternalUrl('https://dd.dreamdt.cn:8898/pack/detail/10002?token=abc&tab=info'))
      .toBe('https://dd.dreamdt.cn:8898/pack/detail/10002?tab=info')
    expect(sanitizeExternalUrl('https://app.example.com/reset/0123456789abcdef0123456789abcdef/confirm'))
      .toBe('https://app.example.com/reset/[id]/confirm')
    expect(sanitizeExternalUrl('https://app.example.com/share/AbCdEfGhIjKlMnOpQrSt123456/view'))
      .toBe('https://app.example.com/share/[token]/view')
  })
})

describe('ExternalBrowserStore & ExternalBrowserManager', () => {
  it('按目录隔离持久化并拒绝对已选离线资料静默回退到其他资料', async () => {
    const { dir, manager } = makeManager(19720)
    const store = new ExternalBrowserStore(dir)
    store.setToken('install-a', 'secret-token-a')
    expect(statSync(join(dir, 'external-browser.json')).size).toBeGreaterThan(0)
    const reloaded = new ExternalBrowserStore(dir)
    expect(reloaded.getToken('install-a')).toBe('secret-token-a')

    await attachFakeExtension(manager, 'prof-1', 'edge', [
      { id: 1, windowId: 10, url: 'https://dd.dreamdt.cn:8898/list', title: '打包列表', active: true, status: 'complete', groupId: -1, incognito: false }
    ])
    // 撤销 token 时同步清除指向该僵尸 ID 的 selectedProfileByBrand
    manager.store.setToken('prof-revoked', 'tok-revoked')
    manager.store.ensureProfile('prof-revoked', 'edge')
    manager.store.selectProfile('edge', 'prof-revoked')
    manager.store.deleteToken('prof-revoked')
    expect(manager.store.selectedProfile('edge')).toBeUndefined()

    // 重新加载时若持久化文件残留无 token 的僵尸选中项，也应自动清理
    const zombieStore = new ExternalBrowserStore(dir)
    zombieStore.setToken('prof-valid', 'tok-valid')
    zombieStore.ensureProfile('prof-zombie', 'edge')
    zombieStore.selectProfile('edge', 'prof-zombie')
    const healed = new ExternalBrowserStore(dir)
    expect(healed.selectedProfile('edge')).toBeUndefined()

    manager.store.selectProfile('edge', 'prof-offline')
    expect(() => manager.resolveExtensionProfile('edge')).toThrow('不会静默改用其他资料')

    manager.store.selectProfile('edge', undefined)
    await attachFakeExtension(manager, 'prof-2', 'edge', [])
    expect(() => manager.resolveExtensionProfile('edge')).toThrow('多个已连接')
    manager.store.setAlias('prof-2', '个人')
    expect(manager.resolveExtensionProfile('edge', '个人')).toBe('prof-2')
  })

  it('recordExternalOpenIntent 对新开与跳转标签置 openedAfterClick 并排在列表最前', async () => {
    const { manager } = makeManager(19730)
    const ext = await attachFakeExtension(manager, 'prof-intent', 'edge', [
      { id: 10, windowId: 1, url: 'https://dd.dreamdt.cn:8898/old', title: '旧页', active: true, status: 'complete', groupId: -1, incognito: false }
    ])
    manager.recordExternalOpenIntent('https://dd.dreamdt.cn:8898/pack/detail/10002')
    const newTab: FakeExtTab = { id: 11, windowId: 1, url: 'https://dd.dreamdt.cn:8898/pack/detail/10002', title: '新打包详情', active: true, status: 'complete', groupId: -1, incognito: false }
    ext.tabs.push(newTab)
    ext.ws.send(JSON.stringify({
      type: 'event',
      event: 'tabCreated',
      tab: newTab
    }))
    await new Promise(resolve => setTimeout(resolve, 30))
    const snap = await manager.snapshot()
    expect(snap.status).toBe('ok')
    if (snap.status === 'ok') {
      expect(snap.tabs[0].url).toBe('https://dd.dreamdt.cn:8898/pack/detail/10002')
      expect(snap.tabs[0].openedAfterClick).toBe(true)
      expect(snap.tabs[1].openedAfterClick).toBeUndefined()
    }
  })

  it('openInExtension 创建后台窗口并归入 Cogent 标签组，且写锁跨会话互斥', async () => {
    const { manager } = makeManager(19740)
    let capturedWindowParams: Record<string, unknown> = {}
    const ext = await attachFakeExtension(manager, 'prof-open', 'chrome', [], {
      onCreateWindow: params => {
        capturedWindowParams = params
        return {
          windowId: 55,
          tabs: [{ id: 501, windowId: 55, url: String(params.url), title: '打开页', active: true, status: 'complete', groupId: -1, incognito: false }]
        }
      }
    })
    const entry = await manager.openInExtension('chrome', 'https://example.com/task')
    expect(capturedWindowParams.focused).toBe(false)
    expect(ext.groupCalls).toEqual([{ tabIds: [501], title: 'Cogent', color: 'blue' }])
    expect(manager.acquireWrite(entry.physicalKey, 'writer-a')).toBeUndefined()
    expect(manager.acquireWrite(entry.physicalKey, 'writer-b')).toContain('另一个任务')
    manager.releaseWrite('writer-a')
    expect(manager.acquireWrite(entry.physicalKey, 'writer-b')).toBeUndefined()
  })
})

describe('ExternalBrowserControlSession', () => {
  it('日常扩展资料禁用 evaluate；取消调试后本回合不重连；关闭会话时 detach', async () => {
    const { manager } = makeManager(19750)
    const ext = await attachFakeExtension(manager, 'prof-ctrl', 'edge', [
      { id: 7, windowId: 2, url: 'https://dd.dreamdt.cn:8898/pack/10002', title: '申请详情', active: true, status: 'complete', groupId: -1, incognito: false }
    ], {
      onCdp: method => {
        if (method === 'Page.getFrameTree') return { frameTree: { frame: { id: 'f-root' } } }
        if (method === 'Page.createIsolatedWorld') return { executionContextId: 3 }
        return {}
      }
    })
    const snap = await manager.snapshot()
    const target = snap.status === 'ok' ? snap.tabs[0].target! : ''
    const controller = new AbortController()
    const session = new ExternalBrowserControlSession({
      manager,
      isEnabled: () => ({ allowed: true }),
      defaultOpenBrowser: () => 'edge',
      signal: controller.signal,
      generation: 1
    })

    // 1. evaluate 被拒绝
    const evalPrep = await session.request({
      bindingId: 'b1', requestId: 'r1', sessionId: 's1', runId: 'run1', deadline: Date.now() + 10000,
      operation: { type: 'prepare', command: { kind: 'evaluate', target, expression: 'document.title' } }
    })
    expect(evalPrep.state).toBe('blocked')
    if (evalPrep.state === 'blocked') expect(evalPrep.reason).toContain('禁用 browser_evaluate')

    // 2. 不支持的动作显式 blocked
    const uploadPrep = await session.request({
      bindingId: 'b1', requestId: 'r2', sessionId: 's1', runId: 'run1', deadline: Date.now() + 10000,
      operation: { type: 'prepare', command: { kind: 'act', target, action: 'upload', observation: 'obs1', control: 1 } }
    })
    expect(uploadPrep.state).toBe('blocked')

    // 3. open 回执符合 isBrowserReply
    const openPrep = await session.request({
      bindingId: 'b1', requestId: 'r3', sessionId: 's1', runId: 'run1', deadline: Date.now() + 10000,
      operation: { type: 'prepare', command: { kind: 'act', target: 'new', action: 'open', url: 'https://example.com', browser: 'edge' } }
    })
    expect(openPrep.state).toBe('prepared')
    if (openPrep.state === 'prepared') {
      const openExec = await session.request({
        bindingId: 'b1', requestId: 'r4', sessionId: 's1', runId: 'run1', deadline: Date.now() + 10000,
        operation: { type: 'execute', permit: openPrep.permit }
      })
      expect(openExec.state).toBe('done')
      expect(isBrowserReply(openExec)).toBe(true)
    }

    // 4. 用户取消黄条后同回合拒绝重连
    ext.ws.send(JSON.stringify({ type: 'event', event: 'debuggerDetach', tabId: 7, reason: 'canceled_by_user' }))
    await new Promise(resolve => setTimeout(resolve, 30))
    const afterCancel = await session.request({
      bindingId: 'b1', requestId: 'r5', sessionId: 's1', runId: 'run1', deadline: Date.now() + 10000,
      operation: { type: 'prepare', command: { kind: 'observe', target } }
    })
    expect(afterCancel.state).toBe('blocked')
    if (afterCancel.state === 'blocked') expect(afterCancel.reason).toContain('不再自动重新连接')

    session.close()
  })

  it('存在挂起 dialog 时阻断其他操作，action: dialog 可接受弹窗', async () => {
    const { manager } = makeManager(19760)
    const handledDialogs: Record<string, unknown>[] = []
    const ext = await attachFakeExtension(manager, 'prof-dlg', 'edge', [
      { id: 9, windowId: 3, url: 'https://dd.dreamdt.cn:8898/form', title: '表单页', active: true, status: 'complete', groupId: -1, incognito: false }
    ], {
      onCdp: (method, params) => {
        if (method === 'Page.getFrameTree') return { frameTree: { frame: { id: 'f-root' } } }
        if (method === 'Page.createIsolatedWorld') return { executionContextId: 4 }
        if (method === 'Page.handleJavaScriptDialog') {
          handledDialogs.push(params)
          return {}
        }
        return {}
      }
    })
    const snap = await manager.snapshot()
    const target = snap.status === 'ok' ? snap.tabs[0].target! : ''
    const session = new ExternalBrowserControlSession({
      manager,
      isEnabled: () => ({ allowed: true }),
      defaultOpenBrowser: () => 'edge',
      signal: new AbortController().signal,
      generation: 1
    })

    // 先触发 attach（用 reload）并推送弹窗事件
    const reloadPrep = await session.request({
      bindingId: 'b1', requestId: 'r0', sessionId: 's1', runId: 'run1', deadline: Date.now() + 10000,
      operation: { type: 'prepare', command: { kind: 'act', target, action: 'reload', returnObservation: 'none' } }
    })
    if (reloadPrep.state === 'prepared') {
      await session.request({
        bindingId: 'b1', requestId: 'r1', sessionId: 's1', runId: 'run1', deadline: Date.now() + 10000,
        operation: { type: 'execute', permit: reloadPrep.permit }
      })
    }
    ext.ws.send(JSON.stringify({
      type: 'event', event: 'cdp', tabId: 9, method: 'Page.javascriptDialogOpening',
      params: { type: 'confirm', message: '确认提交？' }
    }))
    await new Promise(resolve => setTimeout(resolve, 30))

    // reload 被挂起弹窗阻断
    const blockedPrep = await session.request({
      bindingId: 'b1', requestId: 'r2', sessionId: 's1', runId: 'run1', deadline: Date.now() + 10000,
      operation: { type: 'prepare', command: { kind: 'act', target, action: 'reload', returnObservation: 'none' } }
    })
    if (blockedPrep.state === 'prepared') {
      const blockedExec = await session.request({
        bindingId: 'b1', requestId: 'r3', sessionId: 's1', runId: 'run1', deadline: Date.now() + 10000,
        operation: { type: 'execute', permit: blockedPrep.permit }
      })
      expect(blockedExec.state).toBe('blocked')
      if (blockedExec.state === 'blocked') expect(blockedExec.reason).toContain('confirm 弹窗')
    }

    // 处理弹窗
    const dlgPrep = await session.request({
      bindingId: 'b1', requestId: 'r4', sessionId: 's1', runId: 'run1', deadline: Date.now() + 10000,
      operation: { type: 'prepare', command: { kind: 'act', target, action: 'dialog', decision: 'accept' } }
    })
    if (dlgPrep.state === 'prepared') {
      const dlgExec = await session.request({
        bindingId: 'b1', requestId: 'r5', sessionId: 's1', runId: 'run1', deadline: Date.now() + 10000,
        operation: { type: 'execute', permit: dlgPrep.permit }
      })
      expect(dlgExec.state).toBe('done')
    }
    expect(handledDialogs).toEqual([{ accept: true }])

    // 关闭会话自动 detach
    session.close()
    await new Promise(resolve => setTimeout(resolve, 30))
    expect(ext.detachedTabs).toContain(9)
  })

  it('扩展页首次写入前检测 value/checked/selectedValue 漂移并拒写（unsent），options 变更不误报', async () => {
    const { manager } = makeManager(19770)
    let inputVal = '原草稿'
    let selectOptions = ['待办', '已完成']
    const selectedValue = 'todo'
    const ext = await attachFakeExtension(manager, 'prof-drift', 'edge', [
      { id: 12, windowId: 4, url: 'https://dd.dreamdt.cn:8898/edit', title: '编辑页', active: true, status: 'complete', groupId: -1, incognito: false }
    ], {
      onCdp: (method, params) => {
        if (method === 'Page.getFrameTree') return { frameTree: { frame: { id: 'f-root' } } }
        if (method === 'Page.createIsolatedWorld') return { executionContextId: 5 }
        if (method === 'Runtime.evaluate') {
          const expr = typeof params.expression === 'string' ? params.expression : ''
          if (expr.includes('["controls"]')) {
            return {
              result: {
                value: {
                  complete: true,
                  truncated: false,
                  elements: [
                    {
                      id: 1, tag: 'input', role: 'textbox', name: '备注', text: '', context: '', key: 'id=note', rowKey: '', nearby: '',
                      box: { x: 10, y: 10, width: 200, height: 32 }, clips: [], styles: {},
                      field: { type: 'text', focused: false, value: inputVal, checked: false }
                    },
                    {
                      id: 2, tag: 'select', role: 'select', name: '状态', text: '', context: '', key: 'id=status', rowKey: '', nearby: '',
                      box: { x: 10, y: 60, width: 200, height: 32 }, clips: [], styles: {},
                      field: { type: 'select', focused: false, value: '待办', selectedValue, checked: false, options: selectOptions }
                    }
                  ]
                }
              }
            }
          }
          if (expr.includes('["field"]') && expr.includes('[1]')) {
            return { result: { value: { type: 'text', focused: false, value: inputVal, checked: false } } }
          }
          if (expr.includes('["field"]') && expr.includes('[2]')) {
            return { result: { value: { type: 'select', focused: false, value: '待办', selectedValue, checked: false, options: selectOptions } } }
          }
          if (expr.includes('["frames"]')) return { result: { value: [] } }
          if (expr.includes('["address"]')) return { result: { value: { url: 'https://dd.dreamdt.cn:8898/edit', timeOrigin: 1 } } }
          if (expr.includes('["visibleContent"]')) return { result: { value: '编辑页 备注 状态' } }
          if (expr.includes('["visibleText"]')) return { result: { value: { text: '编辑页', totalLength: 3, offset: 0, truncated: false } } }
          if (expr.includes('["viewport"]')) return { result: { value: { width: 1280, height: 800, offsetX: 0, offsetY: 0, visibleWidth: 1280, visibleHeight: 800, surfaceWidth: 1280, surfaceHeight: 800, scrollX: 0, scrollY: 0, locked: false } } }
          if (expr.includes('["pageMeta"]')) return { result: { value: { title: '编辑页', url: 'https://dd.dreamdt.cn:8898/edit', readyState: 'complete', scrollX: 0, scrollY: 0, scrollWidth: 1280, scrollHeight: 800 } } }
          if (expr.includes('["headings"]')) return { result: { value: ['编辑页'] } }
          if (expr.includes('["dirty"]')) return { result: { value: false } }
          return { result: { value: true } }
        }
        return {}
      }
    })
    void ext
    const snap = await manager.snapshot()
    const target = snap.status === 'ok' ? snap.tabs[0].target! : ''
    const session = new ExternalBrowserControlSession({
      manager,
      isEnabled: () => ({ allowed: true }),
      defaultOpenBrowser: () => 'edge',
      signal: new AbortController().signal,
      generation: 1
    })
    const obsPrep = await session.request({
      bindingId: 'b1', requestId: 'd1', sessionId: 's1', runId: 'run1', deadline: Date.now() + 10000,
      operation: { type: 'prepare', command: { kind: 'observe', target } }
    })
    expect(obsPrep.state).toBe('prepared')
    if (obsPrep.state !== 'prepared') return
    const obsExec = await session.request({
      bindingId: 'b1', requestId: 'd2', sessionId: 's1', runId: 'run1', deadline: Date.now() + 10000,
      operation: { type: 'execute', permit: obsPrep.permit }
    })
    expect(obsExec.state).toBe('done')
    const obsId = obsExec.state === 'done' ? (JSON.parse(obsExec.data) as { observation: string }).observation : ''

    // 用户改写了文本框 value：写前检查阻断并标 unsent: true
    inputVal = '用户手改值'
    const fillPrep = await session.request({
      bindingId: 'b1', requestId: 'd3', sessionId: 's1', runId: 'run1', deadline: Date.now() + 10000,
      operation: { type: 'prepare', command: { kind: 'act', target, action: 'fill', observation: obsId, control: 1, value: 'AI覆盖值' } }
    })
    expect(fillPrep.state).toBe('prepared')
    if (fillPrep.state === 'prepared') {
      const fillExec = await session.request({
        bindingId: 'b1', requestId: 'd4', sessionId: 's1', runId: 'run1', deadline: Date.now() + 10000,
        operation: { type: 'execute', permit: fillPrep.permit }
      })
      expect(fillExec.state).toBe('blocked')
      if (fillExec.state === 'blocked') {
        expect(fillExec.unsent).toBe(true)
        expect(fillExec.reason).toContain('已被修改')
      }
    }

    // 下拉框 options 异步刷新但 selectedValue 未变：不会被写前检查误拦（继续进入后续执行）
    selectOptions = ['待办', '已完成', '已撤回']
    const selPrep = await session.request({
      bindingId: 'b1', requestId: 'd5', sessionId: 's1', runId: 'run1', deadline: Date.now() + 10000,
      operation: { type: 'prepare', command: { kind: 'act', target, action: 'select', observation: obsId, control: 2, value: '已完成' } }
    })
    expect(selPrep.state).toBe('prepared')
    if (selPrep.state === 'prepared') {
      const selExec = await session.request({
        bindingId: 'b1', requestId: 'd6', sessionId: 's1', runId: 'run1', deadline: Date.now() + 10000,
        operation: { type: 'execute', permit: selPrep.permit }
      })
      if (selExec.state === 'blocked') {
        expect(selExec.reason).not.toContain('已被修改')
      }
    }
    session.close()
  })

  it('action: close 经扩展 tabs.close 直接关页且不提前 attach；press 缺 observation 报错清晰', async () => {
    const { manager } = makeManager(19780)
    const ext = await attachFakeExtension(manager, 'prof-close', 'edge', [
      { id: 21, windowId: 5, url: 'https://dd.dreamdt.cn:8898/pack/10002', title: '待关页', active: true, status: 'complete', groupId: -1, incognito: false }
    ], {
      onCdp: method => {
        if (method === 'Page.getFrameTree') return { frameTree: { frame: { id: 'f-root' } } }
        if (method === 'Page.createIsolatedWorld') return { executionContextId: 6 }
        return {}
      }
    })
    const snap = await manager.snapshot()
    const target = snap.status === 'ok' ? snap.tabs[0].target! : ''
    const session = new ExternalBrowserControlSession({
      manager,
      isEnabled: () => ({ allowed: true }),
      defaultOpenBrowser: () => 'edge',
      signal: new AbortController().signal,
      generation: 1
    })

    // press 漏传 observation 应提示需要 observation 而非已失效
    const pressPrep = await session.request({
      bindingId: 'b1', requestId: 'p1', sessionId: 's1', runId: 'run1', deadline: Date.now() + 10000,
      operation: { type: 'prepare', command: { kind: 'act', target, action: 'press', key: 'Enter' } }
    })
    if (pressPrep.state === 'prepared') {
      const pressExec = await session.request({
        bindingId: 'b1', requestId: 'p2', sessionId: 's1', runId: 'run1', deadline: Date.now() + 10000,
        operation: { type: 'execute', permit: pressPrep.permit }
      })
      expect(pressExec.state).toBe('blocked')
      if (pressExec.state === 'blocked') expect(pressExec.reason).toContain('需要传入 observation')
    }

    // close 显式关闭外部借用标签，并返回 closed: true
    const closePrep = await session.request({
      bindingId: 'b1', requestId: 'c1', sessionId: 's1', runId: 'run1', deadline: Date.now() + 10000,
      operation: { type: 'prepare', command: { kind: 'act', target, action: 'close' } }
    })
    expect(closePrep.state).toBe('prepared')
    if (closePrep.state === 'prepared') {
      const closeExec = await session.request({
        bindingId: 'b1', requestId: 'c2', sessionId: 's1', runId: 'run1', deadline: Date.now() + 10000,
        operation: { type: 'execute', permit: closePrep.permit }
      })
      expect(closeExec.state).toBe('done')
      expect(isBrowserReply(closeExec)).toBe(true)
      if (closeExec.state === 'done') expect(JSON.parse(closeExec.data)).toMatchObject({ closed: true, page: target })
    }
    expect(ext.closedTabs).toEqual([21])
    expect(manager.resolve(target)).toBeUndefined()
    session.close()
  })

  it('action: display 经扩展 tabs.reveal 真实切前台并更新活动态，默认不触发 attach', async () => {
    const { manager } = makeManager(19790)
    const ext = await attachFakeExtension(manager, 'prof-display', 'edge', [
      { id: 31, windowId: 8, url: 'https://modeldial.example/sub', title: '原前台', active: true, status: 'complete', groupId: -1, incognito: false },
      { id: 32, windowId: 8, url: 'https://api.0x567.example/usage', title: '0x567 用量', active: false, status: 'complete', groupId: -1, incognito: false }
    ])
    const before = await manager.snapshot()
    const target = before.status === 'ok' ? before.tabs.find(t => t.url?.includes('0x567'))!.target! : ''
    const session = new ExternalBrowserControlSession({
      manager,
      isEnabled: () => ({ allowed: true }),
      defaultOpenBrowser: () => 'edge',
      signal: new AbortController().signal,
      generation: 1
    })

    const prep = await session.request({
      bindingId: 'b1', requestId: 'disp1', sessionId: 's1', runId: 'run1', deadline: Date.now() + 10000,
      operation: { type: 'prepare', command: { kind: 'act', target, action: 'display' } }
    })
    expect(prep.state).toBe('prepared')
    if (prep.state === 'prepared') {
      const exec = await session.request({
        bindingId: 'b1', requestId: 'disp2', sessionId: 's1', runId: 'run1', deadline: Date.now() + 10000,
        operation: { type: 'execute', permit: prep.permit }
      })
      expect(exec.state).toBe('done')
      expect(isBrowserReply(exec)).toBe(true)
      if (exec.state === 'done') {
        expect(JSON.parse(exec.data)).toMatchObject({
          displayed: true,
          page: target,
          presentation: { state: 'visible', visibleTarget: target }
        })
      }
    }
    expect(ext.revealedTabs).toEqual([32])
    expect(ext.attachedTabs).toEqual([])
    const after = await manager.snapshot()
    expect(after.status).toBe('ok')
    if (after.status === 'ok') {
      expect(after.tabs.find(t => t.url?.includes('0x567'))?.active).toBe(true)
      expect(after.tabs.find(t => t.url?.includes('modeldial'))?.active).toBe(false)
    }
    session.close()
  })

  it('open 省略 url 或传 about:blank 时可正常新开空白外部窗并归组', async () => {
    const { manager } = makeManager(19800)
    const ext = await attachFakeExtension(manager, 'prof-blank', 'chrome', [])
    const session = new ExternalBrowserControlSession({
      manager,
      isEnabled: () => ({ allowed: true }),
      defaultOpenBrowser: () => 'chrome',
      signal: new AbortController().signal,
      generation: 1
    })
    const prep = await session.request({
      bindingId: 'b1', requestId: 'bl1', sessionId: 's1', runId: 'run1', deadline: Date.now() + 10000,
      operation: { type: 'prepare', command: { kind: 'act', target: 'new', action: 'open', browser: 'chrome' } }
    })
    expect(prep.state).toBe('prepared')
    if (prep.state === 'prepared') {
      const exec = await session.request({
        bindingId: 'b1', requestId: 'bl2', sessionId: 's1', runId: 'run1', deadline: Date.now() + 10000,
        operation: { type: 'execute', permit: prep.permit }
      })
      expect(exec.state).toBe('done')
      expect(isBrowserReply(exec)).toBe(true)
      if (exec.state === 'done') {
        expect(JSON.parse(exec.data)).toMatchObject({ source: 'external', opened: true, browser: 'chrome', url: 'about:blank' })
      }
    }
    expect(ext.groupCalls).toHaveLength(1)
    session.close()
  })

  it('单标签 detach 不误断同资料下其他已附着标签，且重叠 execute 请求被显式拒绝', async () => {
    const { manager } = makeManager(19810)
    let releaseReload!: () => void
    const ext = await attachFakeExtension(manager, 'prof-multi', 'edge', [
      { id: 41, windowId: 9, url: 'https://a.example/1', title: 'A', active: true, status: 'complete', groupId: -1, incognito: false },
      { id: 42, windowId: 9, url: 'https://b.example/2', title: 'B', active: false, status: 'complete', groupId: -1, incognito: false }
    ], {
      onCdp: method => {
        if (method === 'Page.getFrameTree') return { frameTree: { frame: { id: 'f-root' } } }
        if (method === 'Page.createIsolatedWorld') return { executionContextId: 9 }
        return {}
      }
    })
    const snap = await manager.snapshot()
    if (snap.status !== 'ok') throw new Error('expected ok')
    const targetA = snap.tabs.find(t => t.url === 'https://a.example/1')!.target!
    const targetB = snap.tabs.find(t => t.url === 'https://b.example/2')!.target!
    const session = new ExternalBrowserControlSession({
      manager,
      isEnabled: () => ({ allowed: true }),
      defaultOpenBrowser: () => 'edge',
      signal: new AbortController().signal,
      generation: 1
    })

    // 附着 A 与 B
    for (const target of [targetA, targetB]) {
      const prep = await session.request({
        bindingId: 'b1', requestId: `p-${target}`, sessionId: 's1', runId: 'run1', deadline: Date.now() + 10000,
        operation: { type: 'prepare', command: { kind: 'act', target, action: 'reload', returnObservation: 'none' } }
      })
      if (prep.state === 'prepared') {
        await session.request({
          bindingId: 'b1', requestId: `e-${target}`, sessionId: 's1', runId: 'run1', deadline: Date.now() + 10000,
          operation: { type: 'execute', permit: prep.permit }
        })
      }
    }
    // 仅 detach 标签 41，不应清除标签 42 的弹窗监听/附着状态
    ext.ws.send(JSON.stringify({ type: 'event', event: 'debuggerDetach', tabId: 41, reason: 'target_closed' }))
    await new Promise(resolve => setTimeout(resolve, 20))
    ext.ws.send(JSON.stringify({
      type: 'event', event: 'cdp', tabId: 42, method: 'Page.javascriptDialogOpening',
      params: { type: 'alert', message: '保留监听' }
    }))
    await new Promise(resolve => setTimeout(resolve, 20))

    const checkB = await session.request({
      bindingId: 'b1', requestId: 'chk-b-p', sessionId: 's1', runId: 'run1', deadline: Date.now() + 10000,
      operation: { type: 'prepare', command: { kind: 'act', target: targetB, action: 'reload', returnObservation: 'none' } }
    })
    if (checkB.state === 'prepared') {
      const res = await session.request({
        bindingId: 'b1', requestId: 'chk-b-e', sessionId: 's1', runId: 'run1', deadline: Date.now() + 10000,
        operation: { type: 'execute', permit: checkB.permit }
      })
      expect(res.state).toBe('blocked')
      if (res.state === 'blocked') expect(res.reason).toContain('alert 弹窗')
    }

    // 重叠 execute 拒绝
    vi.spyOn(manager, 'displayPage').mockImplementationOnce(() => new Promise<void>(resolve => { releaseReload = resolve }))
    const ovPrep = await session.request({
      bindingId: 'b1', requestId: 'ov-p', sessionId: 's1', runId: 'run1', deadline: Date.now() + 10000,
      operation: { type: 'prepare', command: { kind: 'act', target: targetA, action: 'display' } }
    })
    expect(ovPrep.state).toBe('prepared')
    if (ovPrep.state === 'prepared') {
      const first = session.request({
        bindingId: 'b1', requestId: 'ov-e1', sessionId: 's1', runId: 'run1', deadline: Date.now() + 10000,
        operation: { type: 'execute', permit: ovPrep.permit }
      })
      const second = await session.request({
        bindingId: 'b1', requestId: 'ov-e2', sessionId: 's1', runId: 'run1', deadline: Date.now() + 10000,
        operation: { type: 'execute', permit: ovPrep.permit }
      })
      expect(second.state).toBe('blocked')
      if (second.state === 'blocked') expect(second.reason).toContain('正在执行其他操作')
      releaseReload()
      await first
    }
    session.close()
  })
})
