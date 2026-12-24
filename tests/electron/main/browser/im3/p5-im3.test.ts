/** P5.1 核心单元验证：URL 敏感参数清洗、双开关持久化、source:'im3' 协议与无头桥接、IM3 发现/隔离/互斥。 */
import { EventEmitter } from 'node:events'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { AgentMessage } from '@earendil-works/pi-agent-core'
import type { WebContents } from 'electron'
import { isIm3MainShellUrl, stripUrlCredentials, stripUrlSensitiveQuery } from '../../../../../src/shared/browser'
import { summarizeStepOutcome } from '../../../../../src/electron/main/browser/control/batch'
import { parseWorkspaceStatus, isWorkspaceStatusRequest, type WorkspaceStatusPage, type WorkspaceStatusRequest } from '../../../../../src/protocol'
import { WorkspaceStatusBridge } from '../../../../../src/host/runtime/workspace-context/status'
import { filterIm3GuideSkills, formatSkillsSection } from '../../../../../src/host/runtime/skills/prompt'
import { createSkillsRpc } from '../../../../../src/host/rpc/skills'
import type { SkillStore } from '../../../../../src/host/runtime/skills/store'
import { BrowserSettings } from '../../../../../src/electron/main/browser/settings'

const electronMock = vi.hoisted(() => {
  const listeners = new Map<string, Set<(...args: unknown[]) => void>>()
  const app = {
    getPath: () => process.cwd(),
    on: (name: string, fn: (...args: unknown[]) => void) => {
      if (!listeners.has(name)) listeners.set(name, new Set())
      listeners.get(name)!.add(fn)
    },
    removeListener: (name: string, fn: (...args: unknown[]) => void) => {
      listeners.get(name)?.delete(fn)
    },
    removeAllListeners: (name: string) => {
      listeners.delete(name)
    },
    emit: (name: string, ...args: unknown[]) => {
      for (const fn of [...(listeners.get(name) ?? [])]) fn(...args)
    }
  }
  const allWebContents: Array<unknown> = []
  const windowByWc = new Map<unknown, unknown>()
  return {
    app,
    allWebContents,
    windowByWc,
    BrowserWindow: {
      fromWebContents: (wc: unknown) => windowByWc.get(wc) ?? null
    },
    webContents: {
      getAllWebContents: () => [...allWebContents]
    }
  }
})

vi.mock('electron', () => ({
  app: electronMock.app,
  BrowserWindow: electronMock.BrowserWindow,
  webContents: electronMock.webContents
}))

import { Im3PageRegistry } from '../../../../../src/electron/main/browser/im3/discovery'

const tempDirs: string[] = []
afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
  electronMock.allWebContents.length = 0
  electronMock.windowByWc.clear()
  electronMock.app.removeAllListeners('web-contents-created')
})

function makeFakeWc(id: number, url: string, options: {
  title?: string
  type?: string
  host?: WebContents
  loading?: boolean
} = {}): WebContents & EventEmitter {
  let currentUrl = url
  const wc = Object.assign(new EventEmitter(), {
    id,
    getURL: () => currentUrl,
    setURL: (next: string) => { currentUrl = next },
    getTitle: () => options.title ?? `Title-${id}`,
    getType: () => options.type ?? 'webview',
    hostWebContents: options.host ?? null,
    isDestroyed: () => false,
    isLoadingMainFrame: () => options.loading ?? false,
    executeJavaScript: vi.fn(() => Promise.resolve({ pluginSelected: false, ids: [] }))
  })
  return wc as unknown as WebContents & EventEmitter
}

describe('P5.1 URL 敏感参数清洗与双开关持久化', () => {
  it('stripUrlSensitiveQuery 剥离账密、敏感 query 与 hash 参数，保留正常业务参数', () => {
    expect(stripUrlCredentials('https://u:p@example.com/a?access_token=abc')).toBe('https://example.com/a?access_token=abc')
    expect(stripUrlSensitiveQuery('http://127.0.0.1:9081/index?access_token=SECRET_1&id=BX-42&Token=XYZ')).toBe('http://127.0.0.1:9081/index?id=BX-42')
    expect(stripUrlSensitiveQuery('https://u:p@oa.test/form?ticket=t1&code=c2&page=3#access_token=frag&tab=1')).toBe('https://oa.test/form?page=3#tab=1')
    expect(stripUrlSensitiveQuery('not-a-url?access_token=HIDDEN&ok=1')).toBe('not-a-url?access_token=[已隐藏]&ok=1')
  })

  it('BrowserSettings 兼容旧配置文件，总开关默认开、IM3 子开关默认关，并通知订阅者', () => {
    const dir = mkdtempSync(join(tmpdir(), 'cogent-p5-settings-'))
    tempDirs.push(dir)
    writeFileSync(join(dir, 'browser-settings.json'), JSON.stringify({ version: 1, permissions: {}, search: 'google' }))
    const settings = new BrowserSettings(dir)
    expect(settings.search()).toBe('google')
    expect(settings.aiControl()).toBe(true)
    expect(settings.im3Browser()).toBe(false)
    expect(settings.im3PreviewButton()).toBe(false)

    const events: string[] = []
    const unsub = settings.subscribe(() => events.push(`${settings.aiControl()}:${settings.im3Browser()}:${settings.im3PreviewButton()}`))
    expect(settings.im3Browser(true)).toBe(true)
    // 常驻入口默认关：开启 IM3 业务页不自动打开顶部预览入口
    expect(settings.im3PreviewButton()).toBe(false)
    // 顶部预览按钮可独立开启与关闭，不影响 IM3 业务页能力
    expect(settings.im3PreviewButton(true)).toBe(true)
    expect(settings.im3PreviewButton(false)).toBe(false)
    expect(settings.im3Browser()).toBe(true)
    expect(settings.aiControl(false)).toBe(false)
    expect(events).toEqual(['true:true:false', 'true:true:true', 'true:true:false', 'false:true:false'])
    unsub()

    const reloaded = new BrowserSettings(dir)
    expect(reloaded.aiControl()).toBe(false)
    expect(reloaded.im3Browser()).toBe(true)
    expect(reloaded.im3PreviewButton()).toBe(false)

    // 从关再开 IM3 业务页时常驻入口仍保持关闭
    reloaded.im3Browser(false)
    reloaded.im3Browser(true)
    expect(reloaded.im3PreviewButton()).toBe(false)
  })
})

describe('P5.1 workspace_status source: "im3" 协议与无头桥接', () => {
  it('parseWorkspaceStatus 与 isWorkspaceStatusRequest 校验 source: "im3" 字段', () => {
    expect(isWorkspaceStatusRequest({ requestId: 'r1', bindingId: 'b1', sessionId: 's1', offset: 0, source: 'im3' })).toBe(true)
    expect(isWorkspaceStatusRequest({ requestId: 'r1', bindingId: 'b1', sessionId: 's1', offset: 0, source: 'other' })).toBe(false)

    const im3Page: WorkspaceStatusPage = {
      status: 'ok',
      source: 'im3',
      observedAt: 1,
      revision: 2,
      panel: 'visible',
      selectedTabId: 'im3-5',
      visibleTabId: 'im3-5',
      visibleTarget: 'page:0123456789ab',
      total: 1,
      omitted: 0,
      tabs: [{
        id: 'im3-5',
        kind: 'browser',
        title: '报销单 BX-42',
        target: 'page:0123456789ab',
        url: 'http://127.0.0.1:9081/reimburse?id=BX-42',
        active: true,
        lastActiveAt: 123,
        container: 'main'
      }]
    }
    expect(parseWorkspaceStatus(im3Page, undefined, false)).toBeUndefined()
    expect(parseWorkspaceStatus(im3Page, undefined, true)).toEqual(im3Page)
    expect(parseWorkspaceStatus({
      ...im3Page,
      tabs: [{ ...im3Page.tabs[0], container: 'invalid' as never }]
    }, undefined, true)).toBeUndefined()
  })

  it('无头 binding（workspace summary 为 disabled）仍允许 source: "im3" 查询并投影结果', async () => {
    const notify = vi.fn()
    const bridge = new WorkspaceStatusBridge(notify)
    bridge.setIm3BrowserAvailable(true)
    const run = bridge.bind('session-im3', { bindingId: 'b-im3', snapshot: { status: 'disabled' } })

    expect(await run.query('q-ws', undefined, undefined, 'workspace')).toBe('disabled')
    const queryPromise = run.query('q-im3', undefined, undefined, 'im3')
    const req = notify.mock.calls[0][1] as WorkspaceStatusRequest
    expect(req.source).toBe('im3')

    const im3Page: WorkspaceStatusPage = {
      status: 'ok', source: 'im3', observedAt: 1, revision: 1, panel: 'background',
      selectedTabId: 'im3-8', visibleTabId: null, visibleTarget: null, total: 1, omitted: 0,
      tabs: [{ id: 'im3-8', kind: 'browser', title: 'BX-42', target: 'page:abcdef012345', url: 'http://127.0.0.1/reimburse', active: true, lastActiveAt: 10, container: 'main' }]
    }
    bridge.accept({ requestId: req.requestId, value: im3Page })
    expect(await queryPromise).toBe('ok')

    const toolResult: AgentMessage = {
      role: 'toolResult', toolCallId: 'q-im3', toolName: 'workspace_status', timestamp: 1, isError: false,
      content: [{ type: 'text', text: 'ok' }], details: { observationId: 'q-im3', source: 'im3' }
    }
    const projected = run.project([toolResult])
    expect(projected).toHaveLength(2)
    expect(JSON.stringify(projected[1])).toContain('BX-42')
    expect(JSON.stringify(projected[1])).toContain('page:abcdef012345')
    bridge.dispose()
  })
})

describe('P5.1 Im3PageRegistry 发现、排除、切号隔离与写互斥', () => {
  it('收紧过滤清单：隐藏内部壳页，保留 IM3 主窗与全部 http(s) 业务页（含开发机 /message.html），并剥离 access_token', async () => {
    const shell = makeFakeWc(3, 'file:///D:/im3/app/main/index.html', { type: 'window' })
    const overlay = makeFakeWc(7, 'file:///D:/im3/app/main/shell-overlay.html', { type: 'window' })
    const tabsHost = makeFakeWc(13, 'file:///D:/im3/app/main/tabs-window.html', { type: 'window' })
    const screenshot = makeFakeWc(1, 'file:///D:/im3/node_modules/react-screenshots/dist/electron.html', { type: 'browserView' })
    const msgShell = makeFakeWc(4, 'file:///D:/im3/app/main/message.html', { type: 'window' })
    const loginWin = makeFakeWc(2, 'file:///D:/im3/app/login/index.html', { type: 'window' })
    const pluginView = makeFakeWc(20, 'file:///D:/im3/plugins/cogent/out/renderer/index.html', { type: 'browserView' })
    const blank = makeFakeWc(21, 'about:blank', { type: 'webview' })
    const devMsg = makeFakeWc(6, 'http://192.168.1.79:3000/message.html', { title: '消息开发页', host: shell })
    const msgWv = makeFakeWc(5, 'http://127.0.0.1:9081/index?access_token=SECRET_XYZ&foo=1', { title: '消息', host: shell })
    const panelWv = makeFakeWc(12, 'http://127.0.0.1:9081/panel-page', { title: '抽屉', host: overlay })
    const tabsChild = makeFakeWc(14, 'http://127.0.0.1:9081/tabs-page', { title: '独立标签', host: tabsHost })
    const dialogWin = makeFakeWc(15, 'http://127.0.0.1:9081/dialog-page', { title: '弹窗单', type: 'window' })
    electronMock.allWebContents.push(shell, overlay, tabsHost, screenshot, msgShell, loginWin, pluginView, blank, devMsg, msgWv, panelWv, tabsChild, dialogWin)
    electronMock.windowByWc.set(shell, { isDestroyed: () => false, isVisible: () => true, isMinimized: () => false })
    electronMock.windowByWc.set(dialogWin, { isDestroyed: () => false, isVisible: () => true, isMinimized: () => false })
    shell.executeJavaScript = vi.fn(() => Promise.resolve({ pluginSelected: false, ids: [5] }))

    const ac = new AbortController()
    const registry = new Im3PageRegistry({
      accountScope: `scope-a-${Date.now()}`,
      signal: ac.signal,
      isExcluded: wc => wc === pluginView
    })
    const snap = await registry.snapshot()
    const preview = await registry.listForPreview()
    expect(snap.status).toBe('ok')
    if (snap.status === 'ok') {
      expect(snap.tabs).toHaveLength(6)
      expect(preview.map(p => p.entry.id).sort()).toEqual(snap.tabs.map(t => t.id).sort())
      expect(JSON.stringify(snap)).not.toContain('SECRET_XYZ')
      expect(snap.selectedTabId).toBe('im3-5')
      const byId = new Map(snap.tabs.map(t => [t.id, t]))
      // snapshot / resolve('visible') / 后台页 presentation() 均指向前台业务 <webview>；
      // 可见壳窗自身的 presentation() 须满足协议不变量（state === 'visible' => visibleTarget === page）。
      const shellEntry = await registry.resolve(byId.get('im3-3')!.target!)
      const msgEntry = await registry.resolve(byId.get('im3-5')!.target!)
      const bgEntry = await registry.resolve(byId.get('im3-6')!.target!)
      expect((await registry.resolve('visible'))?.id).toBe('im3-5')
      expect(snap.visibleTarget).toBe(msgEntry!.page)
      expect(await registry.presentation(shellEntry!)).toEqual({ state: 'visible', visibleTarget: shellEntry!.page })
      expect(await registry.presentation(msgEntry!)).toEqual({ state: 'visible', visibleTarget: msgEntry!.page })
      expect(await registry.presentation(bgEntry!)).toEqual({ state: 'background', visibleTarget: msgEntry!.page })
      // 隐藏内部壳页与登录/空白/插件自身
      for (const hiddenId of ['im3-1', 'im3-2', 'im3-4', 'im3-7', 'im3-13', 'im3-20', 'im3-21']) {
        expect(byId.get(hiddenId)).toBeUndefined()
      }
      // 保留主窗 + 各类 http(s) 业务页
      expect(byId.get('im3-3')?.container).toBe('main')
      expect(byId.get('im3-5')?.container).toBe('main')
      expect(byId.get('im3-5')?.url).toBe('http://127.0.0.1:9081/index?foo=1')
      expect(byId.get('im3-6')?.container).toBe('main')
      expect(byId.get('im3-12')?.container).toBe('popup')
      expect(byId.get('im3-14')?.container).toBe('tabs-window')
      expect(byId.get('im3-15')?.container).toBe('dialog')

      // acquireWrite(owner, page) 标亮预览列表 busy 状态
      const targetPage = byId.get('im3-5')!.target!
      expect(registry.acquireWrite('writer-1', targetPage)).toBeUndefined()
      const busyList = await registry.listForPreview()
      expect(busyList.find(p => p.entry.page === targetPage)?.busy).toBe(true)
      expect(busyList.find(p => p.entry.id === 'im3-3')?.busy).toBe(false)
      registry.releaseWrite('writer-1')

      // writeBlockReason：pluginSelected 遮挡态下拦住活动业务 webview（提示 display）、放行主窗侧栏，并拦住非活动标签
      shell.executeJavaScript = vi.fn(() => Promise.resolve({ pluginSelected: true, ids: [5] }))
      expect(await registry.writeBlockReason(shellEntry!)).toBeUndefined()
      expect(await registry.writeBlockReason(msgEntry!)).toContain('display')
      expect(await registry.writeBlockReason(bgEntry!)).toContain('非活动')
      shell.executeJavaScript = vi.fn(() => Promise.resolve({ pluginSelected: false, ids: [5] }))
      expect(await registry.writeBlockReason(msgEntry!)).toBeUndefined()
    }
    ac.abort()
  })

  it('原地切号复用主窗时，主窗共享可见但新账号绝不收编旧账号遗留的业务 guest', async () => {
    const shell = makeFakeWc(3, 'file:///D:/im3/app/main/index.html', { type: 'window' })
    const oldGuest = makeFakeWc(5, 'http://127.0.0.1:9081/old-reimburse', { title: '账号A报销单', host: shell })
    const newGuest = makeFakeWc(25, 'http://127.0.0.1:9081/new-reimburse', { title: '账号B报销单', host: shell })
    electronMock.allWebContents.push(shell, oldGuest)

    const acA = new AbortController()
    const regA = new Im3PageRegistry({ accountScope: 'acct-A-test', signal: acA.signal })
    const snapA = await regA.snapshot()
    expect(snapA.status === 'ok' && snapA.tabs.map(t => t.id).sort()).toEqual(['im3-3', 'im3-5'])
    acA.abort()

    const acB = new AbortController()
    const regB = new Im3PageRegistry({ accountScope: 'acct-B-test', signal: acB.signal })
    electronMock.allWebContents.push(newGuest)
    electronMock.app.emit('web-contents-created', {}, newGuest)
    const snapB = await regB.snapshot()
    expect(snapB.status === 'ok' && snapB.tabs.map(t => t.id).sort()).toEqual(['im3-25', 'im3-3'])
    acB.abort()
  })

  it('轻量写动作互斥只拦并发写入，不影响只读查询', () => {
    const ac = new AbortController()
    const registry = new Im3PageRegistry({ accountScope: 'acct-mutex-test', signal: ac.signal })
    expect(registry.acquireWrite('w1')).toBeUndefined()
    expect(registry.acquireWrite('w2')).toContain('另一个任务正在操作 IM3 页面')
    expect(registry.acquireWrite('w1')).toBeUndefined()
    registry.releaseWrite('w1')
    expect(registry.acquireWrite('w2')).toBeUndefined()
    ac.abort()
  })
})

describe('P5.4 im3-guide 技能开关联动与 0 token 门禁', () => {
  it('开关关闭时清单完全不包含 im3-guide（0 token），开启后正常暴露', () => {
    const skills = [
      { name: 'im3-guide', description: 'IM3 主窗口与业务页操作指南', disableModelInvocation: false },
      { name: 'other-skill', description: '其他技能', disableModelInvocation: false }
    ]
    const offSection = formatSkillsSection(filterIm3GuideSkills(skills, false))
    expect(offSection).not.toContain('im3-guide')
    expect(offSection).toContain('other-skill')

    const onSection = formatSkillsSection(filterIm3GuideSkills(skills, true))
    expect(onSection).toContain('im3-guide')

    // 仅含 im3-guide 时关态直接返回 null（整段撤下 = 0 token）
    expect(formatSkillsSection(filterIm3GuideSkills([skills[0]], false))).toBeNull()
  })

  it('skills.list RPC 在开关关闭时过滤 im3-guide，开启后正常返回', () => {
    let enabled = false
    const fakeStore = {
      list: () => ({
        skills: [
          { name: 'im3-guide', description: 'IM3 指南', scope: 'bundled', path: '/a', baseDir: '/a', manualOnly: false, enabled: true, userDisabled: false },
          { name: 'other-skill', description: '其他技能', scope: 'bundled', path: '/b', baseDir: '/b', manualOnly: false, enabled: true, userDisabled: false }
        ],
        errors: []
      })
    } as unknown as SkillStore
    const rpc = createSkillsRpc({ skillStore: fakeStore, isIm3GuideEnabled: () => enabled })
    const listHandler = rpc.handlers.get('skills.list')!
    expect((listHandler({}) as { skills: Array<{ name: string }> }).skills.map((s) => s.name)).toEqual(['other-skill'])

    enabled = true
    expect((listHandler({}) as { skills: Array<{ name: string }> }).skills.map((s) => s.name)).toEqual(['im3-guide', 'other-skill'])

    // 未注入回调时默认关态（非 IM3 插件态不暴露）
    const defaultOffRpc = createSkillsRpc({ skillStore: fakeStore })
    expect((defaultOffRpc.handlers.get('skills.list')!({}) as { skills: Array<{ name: string }> }).skills.map((s) => s.name)).toEqual(['other-skill'])
  })

  it('WorkspaceStatusBridge 仅在 available && enabled 时激活 IM3 提示词与技能位', () => {
    const bridge = new WorkspaceStatusBridge(vi.fn())
    expect(bridge.isIm3GuideEnabled()).toBe(false)

    bridge.setIm3BrowserAvailable(true)
    expect(bridge.isIm3GuideEnabled()).toBe(false)

    const userMsg: AgentMessage = { role: 'user', content: '你好', timestamp: 1 }
    const runOff = bridge.bind('s-off', { bindingId: 'b-off', snapshot: { status: 'disabled' } })
    expect(runOff.project([userMsg])).toEqual([userMsg])

    bridge.setIm3BrowserEnabled(true)
    expect(bridge.isIm3GuideEnabled()).toBe(true)
    const projectedOn = runOff.project([userMsg])
    expect(projectedOn).toHaveLength(2)
    expect((projectedOn[1] as { content: string }).content).toContain('source: "im3"')

    bridge.setIm3BrowserEnabled(false)
    expect(bridge.isIm3GuideEnabled()).toBe(false)
    expect(runOff.project([userMsg])).toEqual([userMsg])
    bridge.dispose()
  })
})

describe('P5 收口共享契约回归：isIm3MainShellUrl 与 summarizeStepOutcome', () => {
  it('isIm3MainShellUrl 同时兼容正反斜杠与大小写，不误判普通业务页', () => {
    expect(isIm3MainShellUrl('file:///D:/im3/app/main/index.html')).toBe(true)
    expect(isIm3MainShellUrl('file:///D:\\IM3\\App\\Main\\Index.html?foo=1')).toBe(true)
    expect(isIm3MainShellUrl('http://127.0.0.1:9081/index')).toBe(false)
    expect(isIm3MainShellUrl('file:///D:/im3/app/main/message.html')).toBe(false)
  })

  it('summarizeStepOutcome 统一汇总 sent / unknown / unsent、incomplete 与 URL 脱敏', () => {
    const unsent = summarizeStepOutcome({
      progress: [{ step: 1, op: 'fill', status: '未执行', detail: '缺少有效观察编号' }],
      stoppedAt: 1,
      reason: '缺少有效观察编号',
      navigated: false
    }, { sourcePage: 'page:1234567890ab' })
    expect(unsent.dispatch).toBe('unsent')
    expect(unsent.incomplete).toBe(true)
    expect(unsent.meta).toMatchObject({ sourcePage: 'page:1234567890ab', dispatch: 'unsent', stoppedAt: 1 })

    const unknown = summarizeStepOutcome({
      progress: [{ step: 1, op: 'click', status: '结果未知', detail: '操作已中断' }],
      stoppedAt: 1,
      reason: '操作已中断',
      navigated: false
    }, { sourcePage: 'page:1234567890ab' })
    expect(unknown.dispatch).toBe('unknown')
    expect(unknown.incomplete).toBe(true)

    const sent = summarizeStepOutcome({
      progress: [{ step: 1, op: 'click', status: '已派发' }],
      navigated: true
    }, { sourcePage: 'page:1234567890ab', navigatedUrl: 'http://127.0.0.1:9081/reimburse?id=BX-1&access_token=SECRET' })
    expect(sent.dispatch).toBe('sent')
    expect(sent.incomplete).toBe(false)
    expect(sent.meta.url).toBe('http://127.0.0.1:9081/reimburse?id=BX-1')
  })

  it('Im3PageRegistry 转发 observeExternalOpen、仅在初始化后触发 onPageCreated，并在 dispose 时退订', () => {
    const existing = makeFakeWc(10, 'http://127.0.0.1:9081/existing', { title: '既有页' })
    electronMock.allWebContents.push(existing)
    let emitExternal: ((event: { url: string; sourceWcId: number | null; kind: string; timestamp: number }) => void) | undefined
    const stopObserve = vi.fn()
    const ac = new AbortController()
    const registry = new Im3PageRegistry({
      accountScope: `scope-events-${Date.now()}`,
      signal: ac.signal,
      observeExternalOpen: (listener) => {
        emitExternal = listener
        return stopObserve
      }
    })

    const created: string[] = []
    const externals: string[] = []
    const stopCreated = registry.onPageCreated(entry => created.push(entry.id))
    const stopExternal = registry.onExternalOpen(ev => externals.push(`${ev.kind}:${ev.sourceWcId}:${ev.url}`))

    // 初始化前已存在的页面不应触发 onPageCreated
    expect(created).toEqual([])
    const added = makeFakeWc(11, 'http://127.0.0.1:9081/dialog-new', { title: '新弹窗', type: 'window' })
    electronMock.allWebContents.push(added)
    electronMock.app.emit('web-contents-created', {}, added)
    expect(created).toEqual(['im3-11'])

    emitExternal?.({ url: 'https://dd.dreamdt.cn:8898/pack', sourceWcId: 10, kind: 'window-open', timestamp: 1 })
    expect(externals).toEqual(['window-open:10:https://dd.dreamdt.cn:8898/pack'])

    stopCreated()
    stopExternal()
    ac.abort()
    expect(stopObserve).toHaveBeenCalledTimes(1)
  })
})
