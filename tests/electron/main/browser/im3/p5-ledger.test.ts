/** P5.2 + 终态 A 单元验证：IM3 薄壳复用共享内核后的 ActionLedger 防重提、display blocked、clickable 兜底与隐藏容器诊断。 */
import { EventEmitter } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { WebContents } from 'electron'
import { BROWSER_FEATURES, isBrowserReply } from '../../../../../src/protocol'
import { ActionLedger } from '../../../../../src/host/runtime/browser-control/ledger'
import { BrowserRun } from '../../../../../src/host/runtime/browser-control/run'

const mocks = vi.hoisted(() => ({
  controlsShouldThrow: false,
  throwOnControlsAfterClick: false,
  controlsCalls: 0,
  dispatchedClicks: 0,
  insertedTexts: [] as string[],
  hiddenViewport: false,
  elements: [{
    id: 1,
    tag: 'button',
    role: 'button',
    name: '保存',
    text: '保存',
    context: '',
    key: 'id=save',
    nearby: '',
    box: { x: 10, y: 10, width: 60, height: 30 },
    clips: [],
    styles: {},
    field: { type: 'button', value: '', checked: false, focused: false }
  }] as Array<Record<string, unknown>>
}))

vi.mock('electron', () => ({
  app: { on: vi.fn(), removeListener: vi.fn(), getPath: () => process.cwd() },
  BrowserWindow: { fromWebContents: () => null },
  webContents: { getAllWebContents: () => [] }
}))

vi.mock('../../../../../src/electron/main/browser/inspection/inspector', () => ({
  GuestInspector: class {
    id = 'insp-1'
    generation = 1
    signal = new AbortController().signal
    constructor() {}
    start() { return Promise.resolve({ id: 'w1', contextId: 1 }) }
    mainWorld() { return Promise.resolve({ id: 'w1', contextId: 1 }) }
    close() {}
    markInput() {}
    input(_world: unknown, cmd: string, params: { type?: string }) {
      if (cmd === 'Input.dispatchMouseEvent' && params.type === 'mousePressed') {
        mocks.dispatchedClicks++
        if (mocks.throwOnControlsAfterClick) {
          mocks.throwOnControlsAfterClick = false
          mocks.controlsShouldThrow = true
        }
      }
      return Promise.resolve({})
    }
    query(_world: unknown, cmd: string) {
      if (cmd === 'viewport') {
        const size = mocks.hiddenViewport ? 0 : 800
        return Promise.resolve({ width: size, height: size, offsetX: 0, offsetY: 0, visibleWidth: size, visibleHeight: size, surfaceWidth: size, surfaceHeight: size, scrollX: 0, scrollY: 0, locked: false })
      }
      if (cmd === 'address') return Promise.resolve({ url: 'http://127.0.0.1:9081/reimburse?id=BX-42&access_token=SECRET_1', timeOrigin: 1 })
      if (cmd === 'headings') return Promise.resolve(['BX-42'])
      if (cmd === 'visibleContent') return Promise.resolve('BX-42')
      if (cmd === 'pageMeta') return Promise.resolve({ url: 'http://127.0.0.1:9081/reimburse?id=BX-42&access_token=SECRET_1', title: 'BX-42', readyState: 'complete', scrollX: 0, scrollY: 0, scrollWidth: 800, scrollHeight: 600 })
      if (cmd === 'visibleText') return Promise.resolve({ text: 'BX-42 金额 860', totalLength: 11, offset: 0, truncated: false })
      if (cmd === 'frames') return Promise.resolve([])
      if (cmd === 'controls') {
        mocks.controlsCalls++
        if (mocks.controlsShouldThrow) return Promise.reject(new Error('renderer disconnected'))
        return Promise.resolve({ elements: mocks.elements, complete: true, truncated: false })
      }
      if (cmd === 'contains') return Promise.resolve(true)
      if (cmd === 'hit') return Promise.resolve({ element: mocks.elements[0], depth: 1, level: 0 })
      if (cmd === 'inspect') return Promise.resolve(mocks.elements[0])
      if (cmd === 'reveal') return Promise.resolve(true)
      if (cmd === 'focusControl') return Promise.resolve(true)
      if (cmd === 'isFocused') return Promise.resolve(true)
      if (cmd === 'field') return Promise.resolve(mocks.elements[0].field ?? null)
      return Promise.resolve(null)
    }
  }
}))

import { Im3BrowserControlSession } from '../../../../../src/electron/main/browser/im3/control'
import type { Im3PageEntry, Im3PageRegistry } from '../../../../../src/electron/main/browser/im3/discovery'

const tempDirs: string[] = []
afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
  mocks.controlsShouldThrow = false
  mocks.throwOnControlsAfterClick = false
  mocks.controlsCalls = 0
  mocks.dispatchedClicks = 0
  mocks.insertedTexts = []
  mocks.hiddenViewport = false
  mocks.elements = [{
    id: 1, tag: 'button', role: 'button', name: '保存', text: '保存', context: '', key: 'id=save', nearby: '',
    box: { x: 10, y: 10, width: 60, height: 30 }, clips: [], styles: {},
    field: { type: 'button', value: '', checked: false, focused: false }
  }]
})

function makeSetup(root: string, sessionId: string) {
  const wc = Object.assign(new EventEmitter(), {
    id: 5,
    getURL: () => 'http://127.0.0.1:9081/reimburse?id=BX-42&access_token=SECRET_1',
    getTitle: () => '报销单 BX-42',
    isDestroyed: () => false,
    insertText: vi.fn((text: string) => {
      mocks.insertedTexts.push(text)
      const f = mocks.elements[0]?.field as { value?: string } | undefined
      if (f) f.value = text
      return Promise.resolve()
    }),
    debugger: {
      isAttached: () => false,
      sendCommand: vi.fn((cmd: string, params: { type?: string }) => {
        if (cmd === 'Input.dispatchMouseEvent' && params.type === 'mousePressed') mocks.dispatchedClicks++
        return Promise.resolve({})
      })
    }
  }) as unknown as WebContents
  const entry: Im3PageEntry = {
    page: 'page:0123456789ab',
    wc,
    id: 'im3-5',
    wcId: 5,
    container: 'main',
    document: 1,
    lastActiveAt: Date.now(),
    hasNativeBridge: true
  }
  const writeBlockReason = vi.fn<() => Promise<string | undefined>>(() => Promise.resolve(undefined))
  const externalListeners = new Set<(event: { url: string; sourceWcId: number | null; kind: string; timestamp: number }) => void>()
  const createdListeners = new Set<(entry: Im3PageEntry) => void>()
  const registry = {
    resolve: vi.fn(() => Promise.resolve(entry)),
    presentation: vi.fn(() => Promise.resolve({ state: 'visible' as const, visibleTarget: entry.page })),
    present: vi.fn(() => Promise.resolve({ displayed: true })),
    writeBlockReason,
    acquireWrite: vi.fn(() => undefined),
    releaseWrite: vi.fn(),
    notifyFrameHint: vi.fn(),
    onExternalOpen: vi.fn((fn: (event: { url: string; sourceWcId: number | null; kind: string; timestamp: number }) => void) => {
      externalListeners.add(fn)
      return () => { externalListeners.delete(fn) }
    }),
    onPageCreated: vi.fn((fn: (created: Im3PageEntry) => void) => {
      createdListeners.add(fn)
      return () => { createdListeners.delete(fn) }
    })
  } as unknown as Im3PageRegistry
  const emitExternalOpen = (event: { url: string; sourceWcId: number | null; kind: string; timestamp: number }) => {
    for (const fn of [...externalListeners]) fn(event)
  }
  const emitPageCreated = (created: Im3PageEntry) => {
    for (const fn of [...createdListeners]) fn(created)
  }

  const ac = new AbortController()
  const session = new Im3BrowserControlSession({
    registry,
    isEnabled: () => ({ allowed: true }),
    signal: ac.signal,
    generation: 1
  })
  const ledger = new ActionLedger(root, sessionId)
  const run = new BrowserRun(
    async (_runId, op) => {
      const reply = await session.request({
        requestId: 'req-' + Math.random().toString(36).slice(2, 10),
        bindingId: 'b1',
        sessionId,
        runId: 'run-1',
        deadline: Date.now() + 30000,
        operation: op
      })
      // 与真实 BrowserBridge 保持一致，强制过协议回执校验，防止 presentation 等不变量违规。
      expect(isBrowserReply(reply)).toBe(true)
      return reply
    },
    () => {},
    ledger,
    [...BROWSER_FEATURES]
  )
  return { run, session, ledger, entry, ac, writeBlockReason, emitExternalOpen, emitPageCreated }
}

async function callTool(run: BrowserRun, callId: string, name: 'browser_observe' | 'browser_act', args: Record<string, unknown>) {
  const verdict = await run.authorize('run-1', name, callId, args, () => 'auto', undefined, () => Promise.resolve({ block: false }))
  if (verdict.block) return { blocked: true, reason: verdict.reason }
  const out = await run.execute(name, callId, args, 'auto')
  return { blocked: false, out }
}

function extractObsId(run: BrowserRun, callId: string, toolName: 'browser_observe' | 'browser_act', observationId: string): string {
  const projected = run.project([{
    role: 'toolResult', toolCallId: callId, toolName, timestamp: 1, isError: false,
    content: [{ type: 'text', text: 'ok' }], details: { observationId }
  }])
  return JSON.stringify(projected[1])
}

describe('P5.2 + 终态 A 共享内核验证', () => {
  it('保存回读失败返回 pending 且保留账本，重连后观察提示待确认并阻止盲目重试点击', async () => {
    const root = mkdtempSync(join(tmpdir(), 'cogent-p5-ledger-'))
    tempDirs.push(root)
    const s1 = makeSetup(root, 'sess-recover')

    const obs1 = await callTool(s1.run, 'c1', 'browser_observe', { target: 'page:0123456789ab' })
    expect(obs1.blocked).toBe(false)
    const obs1Id = (obs1.out!.details as { observationId: string }).observationId
    const obs1Text = extractObsId(s1.run, 'c1', 'browser_observe', obs1Id)
    expect(obs1Text).not.toContain('SECRET_1')
    expect(obs1Text).toContain('\\"source\\":\\"im3\\"')
    const observation = /\\"observation\\":\\"([^\\"]+)\\"/.exec(obs1Text)![1]

    // 点击已派发后确定性触发回读断开 -> 返回 pending 并保留未确认账本
    const origQuery = mocks.controlsCalls
    mocks.throwOnControlsAfterClick = true
    const click1 = await callTool(s1.run, 'c2', 'browser_act', {
      action: 'click', target: 'page:0123456789ab', observation, control: 1
    })
    expect(mocks.controlsCalls).toBeGreaterThan(origQuery)
    expect(click1.blocked).toBe(false)
    expect(click1.out!.isError).toBe(true)
    expect(mocks.dispatchedClicks).toBe(1)
    s1.session.close()
    s1.ac.abort()

    mocks.controlsShouldThrow = false
    const s2 = makeSetup(root, 'sess-recover')
    const obs2 = await callTool(s2.run, 'c3', 'browser_observe', { target: 'page:0123456789ab' })
    expect(obs2.blocked).toBe(false)
    const obs2Id = (obs2.out!.details as { observationId: string }).observationId
    const obs2Text = extractObsId(s2.run, 'c3', 'browser_observe', obs2Id)
    expect(obs2Text).toContain('pendingUnconfirmedAction')
    const observation2 = /\\"observation\\":\\"([^\\"]+)\\"/.exec(obs2Text)![1]

    const click2 = await callTool(s2.run, 'c4', 'browser_act', {
      action: 'click', target: 'page:0123456789ab', observation: observation2, control: 1
    })
    expect(click2.blocked).toBe(true)
    expect(click2.reason).toContain('未核实的提交')
    expect(mocks.dispatchedClicks).toBe(1)
    s2.session.close()
    s2.ac.abort()
  })

  it('正常回读确认的点击会结束账本记录，不阻碍后续连续操作', async () => {
    const root = mkdtempSync(join(tmpdir(), 'cogent-p5-ledger-ok-'))
    tempDirs.push(root)
    const s = makeSetup(root, 'sess-seq')

    const obs1 = await callTool(s.run, 'c1', 'browser_observe', { target: 'page:0123456789ab' })
    const obs1Id = (obs1.out!.details as { observationId: string }).observationId
    const observation1 = /\\"observation\\":\\"([^\\"]+)\\"/.exec(extractObsId(s.run, 'c1', 'browser_observe', obs1Id))![1]

    const click1 = await callTool(s.run, 'c2', 'browser_act', {
      action: 'click', target: 'page:0123456789ab', observation: observation1, control: 1
    })
    expect(click1.blocked).toBe(false)
    expect(click1.out!.isError).toBe(false)
    const click1Id = (click1.out!.details as { observationId: string }).observationId
    const observation2 = /\\"observation\\":\\"([^\\"]+)\\"/.exec(extractObsId(s.run, 'c2', 'browser_act', click1Id))![1]

    const click2 = await callTool(s.run, 'c3', 'browser_act', {
      action: 'click', target: 'page:0123456789ab', observation: observation2, control: 1
    })
    expect(click2.blocked).toBe(false)
    expect(click2.out!.isError).toBe(false)
    expect(mocks.dispatchedClicks).toBe(2)
    s.session.close()
    s.ac.abort()
  })

  it('display 未执行前置时返回 blocked + unsent，不再误报待确认', async () => {
    const root = mkdtempSync(join(tmpdir(), 'cogent-p5-display-blocked-'))
    tempDirs.push(root)
    const s = makeSetup(root, 'sess-display')
    const reason = '目标页面当前不在主窗活动标签中；为避免销毁未缓存标签，未自动点击侧栏菜单，请先在 IM3 切到该页'
    const presentSpy = vi.spyOn((s.session as unknown as { deps: { registry: Im3PageRegistry } }).deps.registry, 'present')
      .mockResolvedValueOnce({ displayed: false, reason })
    const reply = await s.session.request({
      requestId: 'req-prep', bindingId: 'b1', sessionId: 'sess-display', runId: 'run-1', deadline: Date.now() + 30000,
      operation: { type: 'prepare', command: { kind: 'act', action: 'display', target: 'page:0123456789ab' } }
    })
    expect(reply.state).toBe('prepared')
    const execReply = await s.session.request({
      requestId: 'req-exec', bindingId: 'b1', sessionId: 'sess-display', runId: 'run-1', deadline: Date.now() + 30000,
      operation: { type: 'execute', permit: (reply as { permit: string }).permit }
    })
    expect(presentSpy).toHaveBeenCalledTimes(1)
    expect(execReply).toEqual({ state: 'blocked', reason, unsent: true })
    s.session.close()
    s.ac.abort()
  })

  it('无 ARIA 可点击兜底控件走共享 ControlAnchor 定位并透出 clickable: true', async () => {
    const root = mkdtempSync(join(tmpdir(), 'cogent-p5-clickable-sel-'))
    tempDirs.push(root)
    mocks.elements = [{
      id: 2, tag: 'li', role: 'li', name: '消息', text: '消息', context: '', key: 'id=im_app_message',
      domPath: 'li#im_app_message', clickable: true, nearby: '',
      box: { x: 10, y: 10, width: 60, height: 30 }, clips: [], styles: {}, field: null
    }]
    const s = makeSetup(root, 'sess-sel')
    const obs = await callTool(s.run, 'c1', 'browser_observe', { target: 'page:0123456789ab' })
    const obsId = (obs.out!.details as { observationId: string }).observationId
    const obsText = extractObsId(s.run, 'c1', 'browser_observe', obsId)
    expect(obsText).toContain('\\"clickable\\":true')
    const observation = /\\"observation\\":\\"([^\\"]+)\\"/.exec(obsText)![1]

    const click = await callTool(s.run, 'c2', 'browser_act', {
      action: 'click', target: 'page:0123456789ab', observation, control: 1
    })
    expect(click.blocked).toBe(false)
    expect(click.out!.isError).toBe(false)
    expect(mocks.dispatchedClicks).toBe(1)
    s.session.close()
    s.ac.abort()
  })

  it('0×0 隐藏折叠容器在只读观察下返回 hiddenContainer 诊断而非报错', async () => {
    const root = mkdtempSync(join(tmpdir(), 'cogent-p5-hidden-vp-'))
    tempDirs.push(root)
    mocks.hiddenViewport = true
    const s = makeSetup(root, 'sess-hidden')
    const obs = await callTool(s.run, 'c1', 'browser_observe', { target: 'page:0123456789ab' })
    expect(obs.blocked).toBe(false)
    expect(obs.out!.isError).toBe(false)
    const obsId = (obs.out!.details as { observationId: string }).observationId
    const obsText = extractObsId(s.run, 'c1', 'browser_observe', obsId)
    expect(obsText).toContain('\\"hiddenContainer\\":true')
    expect(obsText).not.toContain('全屏')
    s.session.close()
    s.ac.abort()
  })

  it('fill 对可见未遮挡输入框先派发真实点击激活（兼容 click 打开的搜索下拉），再聚焦并填入文本', async () => {
    const root = mkdtempSync(join(tmpdir(), 'cogent-p5-fill-click-'))
    tempDirs.push(root)
    mocks.elements = [{
      id: 1, tag: 'input', role: 'textbox', name: '请输入搜索关键字', text: '', context: '', key: 'id=search',
      nearby: '', box: { x: 20, y: 20, width: 180, height: 32 }, clips: [], styles: {},
      field: { type: 'text', value: '', checked: false, focused: false }
    }]
    const s = makeSetup(root, 'sess-fill-click')
    const obs = await callTool(s.run, 'c1', 'browser_observe', { target: 'page:0123456789ab' })
    const obsId = (obs.out!.details as { observationId: string }).observationId
    const observation = /\\"observation\\":\\"([^\\"]+)\\"/.exec(extractObsId(s.run, 'c1', 'browser_observe', obsId))![1]

    const fill = await callTool(s.run, 'c2', 'browser_act', {
      action: 'fill', target: 'page:0123456789ab', observation, control: 1, value: '吴鸿卓'
    })
    expect(fill.blocked).toBe(false)
    expect(fill.out!.isError).toBe(false)
    expect(mocks.dispatchedClicks).toBe(1)
    expect(mocks.insertedTexts).toEqual(['吴鸿卓'])
    s.session.close()
    s.ac.abort()
  })

  it('IM3 写操作被中途取消时返回中文中断原因，不透出原始英文 AbortError', async () => {
    const root = mkdtempSync(join(tmpdir(), 'cogent-p5-abort-'))
    tempDirs.push(root)
    const s = makeSetup(root, 'sess-abort')
    const obs = await callTool(s.run, 'c1', 'browser_observe', { target: 'page:0123456789ab' })
    const obsId = (obs.out!.details as { observationId: string }).observationId
    const observation = /\\"observation\\":\\"([^\\"]+)\\"/.exec(extractObsId(s.run, 'c1', 'browser_observe', obsId))![1]

    const prep = await s.session.request({
      requestId: 'req-p', bindingId: 'b1', sessionId: 'sess-abort', runId: 'run-1', deadline: Date.now() + 30000,
      operation: { type: 'prepare', command: { kind: 'act', action: 'click', target: 'page:0123456789ab', observation, control: 1 } }
    })
    expect(prep.state).toBe('prepared')
    const execPromise = s.session.request({
      requestId: 'req-e', bindingId: 'b1', sessionId: 'sess-abort', runId: 'run-1', deadline: Date.now() + 30000,
      operation: { type: 'execute', permit: (prep as { permit: string }).permit }
    })
    // 动作派发后进入 delay(250, { signal })，立即触发取消以命中 Node AbortError 路径
    await new Promise(r => setTimeout(r, 30))
    s.session.cancel('req-e')
    const execReply = await execPromise
    expect(execReply.state).toBe('blocked')
    if (execReply.state === 'blocked') {
      expect(execReply.reason).toBe('IM3 页面操作已取消')
      expect(execReply.reason).not.toContain('aborted')
    }
    s.session.close()
    s.ac.abort()
  })

  it('插件遮挡态 writeBlockReason 命中时以 unsent 阻断写操作且不误锁 ActionLedger', async () => {
    const root = mkdtempSync(join(tmpdir(), 'cogent-p5-hidden-write-'))
    tempDirs.push(root)
    const s = makeSetup(root, 'sess-hidden-write')
    const obs = await callTool(s.run, 'c1', 'browser_observe', { target: 'page:0123456789ab' })
    const obsId = (obs.out!.details as { observationId: string }).observationId
    const observation = /\\"observation\\":\\"([^\\"]+)\\"/.exec(extractObsId(s.run, 'c1', 'browser_observe', obsId))![1]

    s.writeBlockReason.mockResolvedValueOnce(
      '目标 IM3 页面当前被插件面板遮挡（visibility: hidden），无法接收点击/输入；请先调用 browser_act({ action: "display", target }) 露出该页后再操作'
    )
    const blockedClick = await callTool(s.run, 'c2', 'browser_act', {
      action: 'click', target: 'page:0123456789ab', observation, control: 1
    })
    expect(blockedClick.blocked).toBe(false)
    expect(blockedClick.out!.isError).toBe(true)
    expect(JSON.stringify(blockedClick.out!.content)).toContain('display')
    expect(mocks.dispatchedClicks).toBe(0)

    // 未误锁账本：解除遮挡后直接再次点击应正常派发
    const okClick = await callTool(s.run, 'c3', 'browser_act', {
      action: 'click', target: 'page:0123456789ab', observation, control: 1
    })
    expect(okClick.blocked).toBe(false)
    expect(okClick.out!.isError).toBe(false)
    expect(mocks.dispatchedClicks).toBe(1)
    s.session.close()
    s.ac.abort()
  })

  it('点击唤起系统外部浏览器时回执携带脱敏 externalOpened、结束账本防重提，并忽略无关页面事件', async () => {
    const root = mkdtempSync(join(tmpdir(), 'cogent-p5-ext-'))
    tempDirs.push(root)
    const s = makeSetup(root, 'sess-ext')
    const obs = await callTool(s.run, 'c1', 'browser_observe', { target: 'page:0123456789ab' })
    const obsId = (obs.out!.details as { observationId: string }).observationId
    const observation = /\\"observation\\":\\"([^\\"]+)\\"/.exec(extractObsId(s.run, 'c1', 'browser_observe', obsId))![1]

    const clickPromise = callTool(s.run, 'c2', 'browser_act', {
      action: 'click', target: 'page:0123456789ab', observation, control: 1
    })
    await new Promise(r => setTimeout(r, 20))
    // 无关 sourceWcId 应被过滤
    s.emitExternalOpen({ url: 'https://other.example.com/ignored', sourceWcId: 999, kind: 'window-open', timestamp: Date.now() })
    // 命中本页 sourceWcId，含敏感参数须清洗
    s.emitExternalOpen({ url: 'https://dd.dreamdt.cn:8898/pack/index.html?id=1&access_token=SECRET_EXT#/examination', sourceWcId: 5, kind: 'window-open', timestamp: Date.now() })

    const click = await clickPromise
    expect(click.blocked).toBe(false)
    expect(click.out!.isError).toBe(false)
    const clickId = (click.out!.details as { observationId: string }).observationId
    const projected = extractObsId(s.run, 'c2', 'browser_act', clickId)
    expect(projected).toContain('externalOpened')
    expect(projected).toContain('dd.dreamdt.cn:8898')
    expect(projected).not.toContain('SECRET_EXT')
    expect(projected).not.toContain('other.example.com')
    expect(projected).toContain('切勿重复点击')
    expect(s.ledger.pending('im3-')).toBeUndefined()
    s.session.close()
    s.ac.abort()
  })

  it('点击已唤起外部浏览器即使回读失败仍返回 done 与 externalOpened，且支持上报 im3OpenedPages', async () => {
    const root = mkdtempSync(join(tmpdir(), 'cogent-p5-ext-rb-'))
    tempDirs.push(root)
    const s = makeSetup(root, 'sess-ext-rb')
    const obs = await callTool(s.run, 'c1', 'browser_observe', { target: 'page:0123456789ab' })
    const obsId = (obs.out!.details as { observationId: string }).observationId
    const observation = /\\"observation\\":\\"([^\\"]+)\\"/.exec(extractObsId(s.run, 'c1', 'browser_observe', obsId))![1]

    mocks.throwOnControlsAfterClick = true
    const clickPromise = callTool(s.run, 'c2', 'browser_act', {
      action: 'click', target: 'page:0123456789ab', observation, control: 1
    })
    await new Promise(r => setTimeout(r, 20))
    s.emitExternalOpen({ url: 'https://dd.dreamdt.cn:8898/pack?ticket=TOK_9', sourceWcId: null, kind: 'protocol', timestamp: Date.now() })
    const childWc = {
      getURL: () => 'http://127.0.0.1:9081/detail?access_token=CHILD_TOK&id=99',
      getTitle: () => '详情弹窗',
      isDestroyed: () => false
    } as unknown as WebContents
    s.emitPageCreated({
      page: 'page:abcdefabcdef',
      wc: childWc,
      id: 'im3-42',
      wcId: 42,
      container: 'dialog',
      document: 1,
      lastActiveAt: Date.now(),
      hasNativeBridge: true
    })

    const click = await clickPromise
    expect(click.blocked).toBe(false)
    expect(click.out!.isError).toBe(false)
    const clickId = (click.out!.details as { observationId: string }).observationId
    const projected = extractObsId(s.run, 'c2', 'browser_act', clickId)
    expect(projected).toContain('externalOpened')
    expect(projected).toContain('im3OpenedPages')
    expect(projected).toContain('page:abcdefabcdef')
    expect(projected).not.toContain('TOK_9')
    expect(projected).not.toContain('CHILD_TOK')
    s.session.close()
    s.ac.abort()
  })
})
