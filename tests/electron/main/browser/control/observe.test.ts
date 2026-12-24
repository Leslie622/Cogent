/** 核对样式比较、无隐藏截断脱敏、唯一目标重定位、按键通道分流、裸域名解析与键位映射。 */
import { describe, expect, it, vi } from 'vitest'
import { normalizeBrowserOpenUrl, stripUrlCredentials } from '../../../../../src/shared/browser'
import { buildObservationData, compareStyle, inspectPage, observe, resolveControl, safeLabel, sanitizeText, type Observation, type VisibleControl } from '../../../../../src/electron/main/browser/control/observe'
import { fromBrowserTab } from '../../../../../src/electron/main/browser/control/page-adapter'
import { describeInput, supportsFormStep } from '../../../../../src/electron/main/browser/control/input'
import { dispatchKeyPress, modifierMask, resolveKey } from '../../../../../src/electron/main/browser/control/keyboard'
import { sameSite } from '../../../../../src/electron/main/browser/control/navigation'
import { BrowserTargets, type Target } from '../../../../../src/electron/main/browser/control/targets'
import { markSecretField, isSecretField } from '../../../../../src/electron/main/browser/state'
import { FrameLayout } from '../../../../../src/electron/main/browser/inspection/frames'
import type { GuestInspector } from '../../../../../src/electron/main/browser/inspection/inspector'
import type { BrowserTabRuntime } from '../../../../../src/electron/main/browser/runtime'
import type { WebContents } from 'electron'

function fakeControl(id: number, overrides: Partial<VisibleControl['anchor']> & { worldId?: string } = {}): VisibleControl {
  const anchor = {
    framePath: overrides.framePath ?? [],
    tag: overrides.tag ?? 'button',
    role: overrides.role ?? 'button',
    name: overrides.name ?? '确定',
    context: overrides.context ?? 'form',
    key: overrides.key ?? '',
    ...(overrides.formKey && { formKey: overrides.formKey }),
    ...(overrides.domPath && { domPath: overrides.domPath }),
    rowKey: overrides.rowKey ?? '',
    fieldType: overrides.fieldType ?? 'button',
    ...(overrides.href && { href: overrides.href })
  }
  return {
    element: { id, tag: anchor.tag, role: anchor.role, name: anchor.name, text: anchor.name, context: anchor.context, key: anchor.key, ...(anchor.formKey && { formKey: anchor.formKey }), ...(anchor.domPath && { domPath: anchor.domPath }), rowKey: anchor.rowKey, nearby: '', box: { x: 0, y: 0, width: 40, height: 20 }, clips: [], styles: {} },
    space: { world: { id: overrides.worldId ?? 'root', contextId: 1 }, view: {} as never, toRoot: p => p, fromRoot: p => p, visible: [] },
    anchor,
    identity: `id-${id}`,
    identifiable: true,
    frameSite: 'https://example.test',
    field: { type: anchor.fieldType, value: '', checked: false, focused: false },
    before: `b-${id}`
  }
}

describe('浏览器控制观察、网址解析与键位', () => {
  it('样式比较与脱敏拦截凭据，sanitizeText 不再隐式截断长正文', () => {
    expect(compareStyle('rgb(37, 99, 235)', '#2563EB')).toBe(true)
    expect(compareStyle('rgb(26, 175, 71)', '#2563eb')).toBe(false)
    expect(safeLabel('password: secret123')).not.toContain('secret123')
    expect(safeLabel('Bearer abcdef12345')).not.toContain('abcdef12345')
    expect(safeLabel('https://example.test/a?token=xyz')).not.toContain('xyz')
    expect(safeLabel('C:\\Users\\alice\\key.pem')).not.toContain('alice')
    expect(safeLabel('武汉搜索结果 ?q=武汉')).toContain('武汉')
    expect(safeLabel('请参考密码说明文档')).toContain('请参考密码说明文档')
    const longText = '正文段'.repeat(300) + 'TAIL_MARKER'
    expect(longText.length).toBeGreaterThan(900)
    const sanitized = sanitizeText(longText, 1800)
    expect(sanitized).toContain('TAIL_MARKER')
    expect(sanitized.length).toBe(longText.length)
    expect(sameSite('http://127.0.0.1:8080/a', 'http://127.0.0.1:8080/b')).toBe(true)
    expect(sameSite('http://127.0.0.1:8080/a', 'http://localhost:8080/a')).toBe(false)
    expect(sameSite('http://127.0.0.1:8080/a', 'http://user@127.0.0.1:8080/a')).toBe(false)
  })

  it('resolveControl 在插入/调序后命中原目标，歧义或消失时绝不按旧下标兜底', () => {
    const orig = fakeControl(10, { name: '提交', key: 'id=submit' })
    const obs: Observation = {
      id: 'obs-1', page: 'page:a', scope: 'lease:1', lease: 'lease', document: 1, identity: 'id', offset: 0,
      controls: [{
        nodeId: 10, worldId: 'root', inspectorId: 'insp-1', anchor: orig.anchor,
        identity: orig.identity, label: '提交', before: 'b-10', frameSite: orig.frameSite
      }]
    }
    const inserted = fakeControl(99, { name: '新插入按钮', key: 'id=extra' })
    const recreated = fakeControl(20, { name: '提交', key: 'id=submit' })
    // 跨检查器连接且原按钮前插入新按钮，仍必须命中“提交”。
    expect(resolveControl([inserted, recreated], obs, 1, 'insp-2').element.id).toBe(20)
    // 原按钮消失，不得错点第 1 个新按钮。
    expect(() => resolveControl([inserted], obs, 1, 'insp-2')).toThrow(/消失|变化/)
    // 同名无唯一 key 的两个候选，必须报错而不是盲选首个。
    const unnamedObs: Observation = {
      ...obs,
      controls: [{
        ...obs.controls[0],
        anchor: { ...orig.anchor, key: '', name: '操作', context: '' }
      }]
    }
    const dupA = fakeControl(1, { name: '操作', context: '' })
    const dupB = fakeControl(2, { name: '操作', context: '' })
    expect(() => resolveControl([dupA, dupB], unnamedObs, 1, 'insp-2')).toThrow(/多个候选/)
    // 同名同 name=email 的两个输入框（登录 vs 注册）：按 formKey / domPath 精确区分。
    const loginEmail = fakeControl(11, { tag: 'input', role: 'textbox', fieldType: 'email', name: 'Email Address', key: 'name=email', formKey: '/login', domPath: 'div:nth-of-type(1)>form:nth-of-type(1)>input:nth-of-type(1)', context: '' })
    const signupEmail = fakeControl(17, { tag: 'input', role: 'textbox', fieldType: 'email', name: 'Email Address', key: 'name=email', formKey: '/signup', domPath: 'div:nth-of-type(2)>form:nth-of-type(1)>input:nth-of-type(1)', context: '' })
    const signupObs: Observation = {
      ...obs,
      controls: [{
        nodeId: 17, worldId: 'root', inspectorId: 'insp-1', anchor: signupEmail.anchor,
        identity: signupEmail.identity, label: 'Email Address', before: 'b-17', frameSite: signupEmail.frameSite
      }]
    }
    expect(resolveControl([loginEmail, signupEmail], signupObs, 1, 'insp-2').element.id).toBe(17)
    // 即便无 formKey，只要同页结构 domPath 唯一且未被改动，也可消歧。
    const loginNoForm = fakeControl(11, { tag: 'input', role: 'textbox', fieldType: 'email', name: 'Email Address', key: 'name=email', domPath: 'div:nth-of-type(1)>input:nth-of-type(1)', context: '' })
    const signupNoForm = fakeControl(17, { tag: 'input', role: 'textbox', fieldType: 'email', name: 'Email Address', key: 'name=email', domPath: 'div:nth-of-type(2)>input:nth-of-type(1)', context: '' })
    const noFormObs: Observation = {
      ...obs,
      controls: [{
        nodeId: 17, worldId: 'root', inspectorId: 'insp-1', anchor: signupNoForm.anchor,
        identity: signupNoForm.identity, label: 'Email Address', before: 'b-17', frameSite: signupNoForm.frameSite
      }]
    }
    expect(resolveControl([loginNoForm, signupNoForm], noFormObs, 1, 'insp-2').element.id).toBe(17)
  })

  it('dispatchKeyPress 主框架走 guest.sendInputEvent，跨进程 iframe 走 CDP 子会话', async () => {
    const cdpInput = vi.fn<(world: unknown, method: string, params: object) => Promise<object>>(() => Promise.resolve({}))
    const markInput = vi.fn()
    const sendInputEvent = vi.fn<(event: { type: string; keyCode: string }) => void>()
    const inspector = { input: cdpInput, markInput } as unknown as GuestInspector
    const guest = { sendInputEvent } as unknown as WebContents

    await dispatchKeyPress(inspector, guest, { id: 'root', contextId: 1 }, 'Enter', undefined, () => {})
    expect(cdpInput).not.toHaveBeenCalled()
    expect(markInput).toHaveBeenCalledTimes(3)
    expect(sendInputEvent.mock.calls.map(c => c[0].type)).toEqual(['keyDown', 'char', 'keyUp'])
    expect(sendInputEvent.mock.calls[1][0].keyCode).toBe('\r')

    cdpInput.mockClear(); sendInputEvent.mockClear()
    await dispatchKeyPress(inspector, guest, { id: 'child', session: 'sess-1', contextId: 2 }, 'Enter', undefined, () => {})
    expect(sendInputEvent).not.toHaveBeenCalled()
    expect(cdpInput).toHaveBeenCalledTimes(2)
    expect(cdpInput.mock.calls[0][1]).toBe('Input.dispatchKeyEvent')
  })

  it('normalizeBrowserOpenUrl 补全裸域名与 loopback，拒绝非 web 协议、账密和纯句子', () => {
    expect(normalizeBrowserOpenUrl('www.bing.com')).toBe('https://www.bing.com/')
    expect(normalizeBrowserOpenUrl('bing.com/news')).toBe('https://bing.com/news')
    expect(normalizeBrowserOpenUrl('localhost:5173/app')).toBe('http://localhost:5173/app')
    expect(normalizeBrowserOpenUrl('127.0.0.1:3000')).toBe('http://127.0.0.1:3000/')
    expect(normalizeBrowserOpenUrl('https://www.baidu.com')).toBe('https://www.baidu.com/')
    expect(normalizeBrowserOpenUrl('https://u:p@example.com')).toBe('https://u:p@example.com/')
    expect(stripUrlCredentials('https://u:p@example.com/a?x=1')).toBe('https://example.com/a?x=1')
    for (const invalid of ['javascript:alert(1)', 'file:///etc/passwd', 'data:text/html,hi', 'foo.bar@evil.com', 'foo.bar:pass@evil.com', '帮我搜武汉', '']) {
      expect(() => normalizeBrowserOpenUrl(invalid)).toThrow()
    }
  })

  it('BrowserTargets 从消息中提取裸域名而不误抓文件名和小数', () => {
    const runtime = { controlUrl: (url: string) => /^https?:\/\//i.test(url), controlTab: () => undefined } as unknown as BrowserTabRuntime
    const targets = new BrowserTargets(runtime, {} as WebContents, {
      sessionId: 's', inputId: 'i', text: '打开 www.bing.com 和 localhost:3000，忽略 foo.ts 和 3.14'
    })
    expect(targets.link('link:1')).toBe('https://www.bing.com/')
    expect(targets.link('link:2')).toBe('http://localhost:3000/')
    expect(() => targets.link('link:3')).toThrow()
    expect(targets.resolveUrl('www.baidu.com')).toBe('https://www.baidu.com/')
  })

  it('键盘映射与修饰键掩码正确', () => {
    expect(resolveKey('Enter')).toMatchObject({ key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 })
    expect(resolveKey('return').key).toBe('Enter')
    expect(resolveKey('esc').key).toBe('Escape')
    expect(resolveKey('down').key).toBe('ArrowDown')
    expect(resolveKey('a')).toMatchObject({ key: 'a', code: 'KeyA', windowsVirtualKeyCode: 65 })
    expect(modifierMask(['Control', 'Shift'])).toBe(10)
    expect(modifierMask(['Alt'])).toBe(1)
  })

  it('密码框允许写入，摘要与观察快照不回传明文', async () => {
    const pw = fakeControl(1, { tag: 'input', role: 'textbox', name: 'Password', fieldType: 'password' })
    pw.field = { type: 'password', value: 's3cr3t-pass', checked: false, focused: false }
    const pwEmpty = fakeControl(2, { tag: 'input', role: 'textbox', name: 'Confirm', fieldType: 'password' })
    pwEmpty.field = { type: 'password', value: '', checked: false, focused: false }
    const user = fakeControl(3, { tag: 'input', role: 'textbox', name: 'Username', fieldType: 'text' })
    user.field = { type: 'text', value: 'alice', checked: false, focused: false }

    expect(supportsFormStep(pw, { op: 'fill', control: 1, value: 'new-pass' })).toBe(true)

    const target = {
      page: 'page:login',
      site: 'https://example.test',
      explicit: true,
      tab: { state: { lease: 'lease-1' }, document: 1 }
    } as unknown as Target
    const obs: Observation = {
      id: 'obs-login', page: 'page:login', scope: 'lease-1:1', lease: 'lease-1', document: 1, identity: 'id', offset: 0,
      controls: [
        { nodeId: 1, worldId: 'root', inspectorId: 'insp', anchor: pw.anchor, identity: '1', label: 'Password', before: 'b1', frameSite: 'https://example.test' },
        { nodeId: 2, worldId: 'root', inspectorId: 'insp', anchor: pwEmpty.anchor, identity: '2', label: 'Confirm', before: 'b2', frameSite: 'https://example.test' },
        { nodeId: 3, worldId: 'root', inspectorId: 'insp', anchor: user.anchor, identity: '3', label: 'Username', before: 'b3', frameSite: 'https://example.test' }
      ]
    }
    expect(describeInput(obs, { kind: 'act', target: 'page:login', action: 'fill', observation: 'obs-login', control: 1, value: 's3cr3t-pass' }, fromBrowserTab(target, {} as BrowserTabRuntime))).toBe(' · 1 Password → ••••••')
    expect(describeInput(obs, { kind: 'act', target: 'page:login', action: 'fill', observation: 'obs-login', control: 3, value: 'alice' }, fromBrowserTab(target, {} as BrowserTabRuntime))).toBe(' · 3 Username → alice')

    const layout = {
      inspector: {
        query: vi.fn((_world: unknown, cmd: string) => {
          if (cmd === 'pageMeta') return Promise.resolve({ title: 'Sign in', url: 'https://alice:s3cr3t-url@example.test/login', readyState: 'complete', scrollX: 0, scrollY: 0, scrollWidth: 800, scrollHeight: 600 })
          if (cmd === 'visibleText') return Promise.resolve({ text: 'Sign in', totalLength: 7, offset: 0, truncated: false })
          return Promise.resolve(null)
        })
      }
    } as unknown as FrameLayout
    const runtime = { activePrompt: () => undefined, controlUrl: () => true } as unknown as BrowserTabRuntime
    const { data } = await buildObservationData(layout, fromBrowserTab(target, runtime), 'insp', {
      mode: 'summary',
      inspected: { root: pw.space, controls: [pw, pwEmpty, user], truncated: false, identity: 'id' }
    }, () => {}, () => {})
    expect(data).not.toContain('s3cr3t-pass')
    expect(data).not.toContain('s3cr3t-url')
    const parsed = JSON.parse(data) as { url: string; items: Array<Record<string, unknown>> }
    expect(parsed.url).toBe('https://example.test/login')
    expect(parsed.items[0]).toMatchObject({ type: 'password', hasValue: true })
    expect(parsed.items[0]).not.toHaveProperty('value')
    expect(parsed.items[1]).toMatchObject({ type: 'password' })
    expect(parsed.items[1]).not.toHaveProperty('value')
    expect(parsed.items[1]).not.toHaveProperty('hasValue')
    expect(parsed.items[2]).toMatchObject({ type: 'text', value: 'alice' })
  })

  it('secretRef 与 field.sensitive（如 OTP）填入的普通文本控件脱敏回读', async () => {
    const user = fakeControl(3, { tag: 'input', role: 'textbox', name: 'Username', fieldType: 'text' })
    user.field = { type: 'text', value: 'alice', checked: false, focused: false }
    const otp = fakeControl(4, { tag: 'input', role: 'textbox', name: 'OTP', fieldType: 'text' })
    otp.field = { type: 'text', value: '123456', checked: false, focused: false, sensitive: true }
    const target = {
      page: 'page:login', site: 'https://example.test', explicit: true,
      tab: { state: { lease: 'lease-1' }, document: 1 }
    } as unknown as Target
    const obs: Observation = {
      id: 'obs-login', page: 'page:login', scope: 'lease-1:1', lease: 'lease-1', document: 1, identity: 'id', offset: 0,
      controls: [{ nodeId: 3, worldId: 'root', inspectorId: 'insp', anchor: user.anchor, identity: user.identity, label: 'Username', before: 'b3', frameSite: 'https://example.test' }]
    }
    markSecretField(target.tab, user.identity)
    expect(isSecretField(target.tab, user.identity)).toBe(true)
    expect(describeInput(obs, { kind: 'act', target: 'page:login', action: 'fill', observation: 'obs-login', control: 1, value: 'alice', secret: true }, fromBrowserTab(target, {} as BrowserTabRuntime))).toBe(' · 1 Username → ••••••')
    const layout = {
      inspector: {
        query: vi.fn((_world: unknown, cmd: string) => {
          if (cmd === 'pageMeta') return Promise.resolve({ title: 'Sign in', url: 'https://example.test/login', readyState: 'complete', scrollX: 0, scrollY: 0, scrollWidth: 800, scrollHeight: 600 })
          if (cmd === 'visibleText') return Promise.resolve({ text: 'Sign in', totalLength: 7, offset: 0, truncated: false })
          return Promise.resolve(null)
        })
      }
    } as unknown as FrameLayout
    const runtime = { activePrompt: () => undefined, controlUrl: () => true } as unknown as BrowserTabRuntime
    const { data } = await buildObservationData(layout, fromBrowserTab(target, runtime), 'insp', {
      mode: 'summary',
      inspected: { root: user.space, controls: [user, otp], truncated: false, identity: 'id' }
    }, () => {}, () => {})
    const parsed = JSON.parse(data) as { items: Array<Record<string, unknown>> }
    expect(parsed.items[0]).toMatchObject({ type: 'text', hasValue: true })
    expect(parsed.items[0]).not.toHaveProperty('value')
    expect(parsed.items[1]).toMatchObject({ type: 'text', hasValue: true })
    expect(parsed.items[1]).not.toHaveProperty('value')
    expect(data).not.toContain('alice')
    expect(data).not.toContain('123456')
    target.tab.document = 2
    expect(isSecretField(target.tab, user.identity)).toBe(false)
  })

  it('disabled/readOnly 控件保留状态并拒写，超过 100 项的 select 支持按 label 或 value 写入', async () => {
    const email = fakeControl(1, { tag: 'input', role: 'textbox', name: 'Email', fieldType: 'text' })
    email.field = { type: 'text', value: 'prefilled@example.com', checked: false, focused: false, disabled: true }
    const ro = fakeControl(2, { tag: 'input', role: 'textbox', name: 'ReadOnly', fieldType: 'text' })
    ro.field = { type: 'text', value: 'locked', checked: false, focused: false, readOnly: true }
    const years = fakeControl(3, { tag: 'select', role: 'select', name: 'Year', fieldType: 'select' })
    const yearOpts = ['Year', ...Array.from({ length: 122 }, (_, i) => String(2021 - i))]
    years.field = { type: 'select', value: 'Year', selectedValue: '', checked: false, focused: false, optionCount: 123, options: yearOpts }

    expect(supportsFormStep(email, { op: 'fill', control: 1, value: 'x' })).toBe(false)
    expect(supportsFormStep(ro, { op: 'fill', control: 2, value: 'x' })).toBe(false)
    expect(supportsFormStep(years, { op: 'select', control: 3, value: '1990' })).toBe(true)

    const target = {
      page: 'page:signup', site: 'https://example.test', explicit: true,
      tab: { state: { lease: 'lease-1' }, document: 1 }
    } as unknown as Target
    const layout = {
      inspector: {
        query: vi.fn((_world: unknown, cmd: string) => {
          if (cmd === 'pageMeta') return Promise.resolve({ title: 'Signup', url: 'https://example.test/signup', readyState: 'complete', scrollX: 0, scrollY: 0, scrollWidth: 800, scrollHeight: 2000 })
          if (cmd === 'visibleText') return Promise.resolve({ text: 'Signup', totalLength: 6, offset: 0, truncated: false })
          return Promise.resolve(null)
        })
      }
    } as unknown as FrameLayout
    const runtime = { activePrompt: () => undefined, controlUrl: () => true } as unknown as BrowserTabRuntime
    const { data } = await buildObservationData(layout, fromBrowserTab(target, runtime), 'insp', {
      mode: 'summary',
      inspected: { root: email.space, controls: [email, ro, years], truncated: false, identity: 'id' }
    }, () => {}, () => {})
    const parsed = JSON.parse(data) as { items: Array<Record<string, unknown>> }
    expect(parsed.items[0]).toMatchObject({ type: 'text', disabled: true, value: 'prefilled@example.com' })
    expect(parsed.items[1]).toMatchObject({ type: 'text', readOnly: true, value: 'locked' })
    expect(parsed.items[2].options).toContain('1990')
    expect((parsed.items[2].options as string[]).length).toBe(123)
  })

  it('整页截图遮盖计算失败时跳过出图与落盘，保留文字观察', async () => {
    const btn = fakeControl(1, { name: '登录' })
    btn.space.view = { width: 800, height: 600, surfaceWidth: 800, surfaceHeight: 600, offsetX: 0, offsetY: 0, visibleWidth: 800, visibleHeight: 600, locked: false } as never
    const saveScreenshotPng = vi.fn(() => Promise.resolve({ id: 's', path: 'x.png', width: 800, height: 600 }))
    const target = {
      page: 'page:login', site: 'https://example.test', explicit: true,
      tab: { state: { lease: 'lease-1', referenceView: 'view-1' }, document: 1, guest: {} }
    } as unknown as Target
    const layout = {
      root: () => Promise.resolve(btn.space),
      masks: vi.fn(() => Promise.reject(new Error('无法完整核实截图中的受保护区域'))),
      inspector: {
        id: 'insp',
        signal: new AbortController().signal,
        query: vi.fn((_world: unknown, cmd: string) => {
          if (cmd === 'address') return Promise.resolve({ url: 'https://example.test/login', timeOrigin: 1 })
          if (cmd === 'pageMeta') return Promise.resolve({ title: 'Login', url: 'https://example.test/login', readyState: 'complete', scrollX: 0, scrollY: 0, scrollWidth: 800, scrollHeight: 600 })
          if (cmd === 'visibleText') return Promise.resolve({ text: 'Sign in form', totalLength: 12, offset: 0, truncated: false })
          if (cmd === 'controls') return Promise.resolve({ elements: [], complete: true, truncated: false })
          if (cmd === 'frames') return Promise.resolve([])
          if (cmd === 'document') return Promise.resolve('doc-1')
          return Promise.resolve(null)
        })
      }
    } as unknown as FrameLayout
    const runtime = { activePrompt: () => undefined, controlUrl: () => true, saveScreenshotPng } as unknown as BrowserTabRuntime
    const reply = await observe(layout, fromBrowserTab(target, runtime), { kind: 'observe', target: 'page:login', picture: true, savePicture: true }, undefined, 'insp', () => {}, () => {})
    expect(reply.state).toBe('done')
    if (reply.state === 'done') {
      expect(reply.image).toBeUndefined()
      expect(saveScreenshotPng).not.toHaveBeenCalled()
      const parsed = JSON.parse(reply.data) as { pictureStatus?: string; visibleText?: string }
      expect(parsed.pictureStatus).toContain('无法完整核实')
      expect(parsed.visibleText).toBe('Sign in form')
    }
  })

  it('FrameLayout.masks 子帧扫描失败时退回按宿主框遮盖，根帧失败则抛错', async () => {
    const view = { width: 800, height: 600, surfaceWidth: 800, surfaceHeight: 600, offsetX: 0, offsetY: 0, visibleWidth: 800, visibleHeight: 600, locked: false }
    const childWorld = { id: 'child', contextId: 2, session: 's1' }
    const rootWorld = { id: 'root', contextId: 1 }
    const inspector = {
      query: vi.fn((world: { id: string }, cmd: string) => {
        if (cmd === 'viewport') return Promise.resolve(view)
        if (cmd === 'sensitive' && world.id === 'root') return Promise.resolve({ masks: [], frames: [{ id: 7, box: { x: 10, y: 20, width: 200, height: 100 } }], possibleShadowHosts: [], complete: true })
        if (cmd === 'sensitive' && world.id === 'child') return Promise.resolve({ masks: [], frames: [], possibleShadowHosts: [], complete: false })
        if (cmd === 'inspect') return Promise.resolve({ id: 7, box: { x: 10, y: 20, width: 200, height: 100 }, clips: [] })
        return Promise.resolve(null)
      }),
      child: vi.fn(() => Promise.resolve({ world: childWorld, border: [0, 0, 200, 0, 200, 100, 0, 100], content: [0, 0, 200, 0, 200, 100, 0, 100] })),
      hasClosedShadow: vi.fn(() => Promise.resolve(false))
    } as unknown as GuestInspector
    const layout = new FrameLayout(inspector, rootWorld)
    const root = await layout.root()
    const masks = await layout.masks(root, { x: 0, y: 0, width: 800, height: 600 })
    expect(masks.length).toBe(1)
    expect(masks[0][0]).toEqual({ x: 10, y: 20 })

    ;(inspector.query as ReturnType<typeof vi.fn>).mockResolvedValueOnce({ masks: [], frames: [], possibleShadowHosts: [], complete: false })
    await expect(layout.masks(root, { x: 0, y: 0, width: 800, height: 600 })).rejects.toThrow('无法完整核实')
  })

  it('inspectPage 消除 N+1 往返，summary 长正文保留头尾摘录', async () => {
    const view = { width: 800, height: 600, surfaceWidth: 800, surfaceHeight: 600, offsetX: 0, offsetY: 0, visibleWidth: 800, visibleHeight: 600, locked: false }
    const rootSpace = { world: { id: 'root', contextId: 1 }, view, toRoot: (p: unknown) => p, fromRoot: (p: unknown) => p, visible: [] }
    const elements = Array.from({ length: 10 }, (_, i) => ({
      id: i + 1, tag: 'button', role: 'button', name: `Btn-${i}`, text: `Btn-${i}`, context: '', key: `id=b${i}`, nearby: '',
      box: { x: 10, y: i * 30, width: 60, height: 24 }, clips: [], styles: {},
      field: { type: 'button', value: '', checked: false, focused: false }
    }))
    const query = vi.fn((_world: unknown, cmd: string) => {
      if (cmd === 'address') return Promise.resolve({ url: 'https://example.test/list', timeOrigin: 1 })
      if (cmd === 'headings') return Promise.resolve(['List'])
      if (cmd === 'visibleContent') return Promise.resolve('List')
      if (cmd === 'controls') return Promise.resolve({ elements, complete: true, truncated: false })
      if (cmd === 'frames') return Promise.resolve([])
      if (cmd === 'pageMeta') return Promise.resolve({ title: 'Chat', url: 'https://example.test/list', readyState: 'complete', scrollX: 0, scrollY: 0, scrollWidth: 800, scrollHeight: 2000 })
      if (cmd === 'visibleText') {
        return Promise.resolve({
          text: 'HEAD_START_' + '甲'.repeat(2189),
          tail: '乙'.repeat(580) + '_TAIL_MSG_2238',
          totalLength: 3600, offset: 0, nextOffset: 2200, truncated: true
        })
      }
      return Promise.resolve(null)
    })
    const layout = { root: () => Promise.resolve(rootSpace), inspector: { id: 'insp', query } } as unknown as FrameLayout
    const target = {
      page: 'page:chat', site: 'https://example.test', explicit: true,
      tab: { state: { lease: 'lease-1', referenceView: 'view-1' }, document: 1, guest: {} }
    } as unknown as Target
    const runtime = { activePrompt: () => undefined, controlUrl: () => true } as unknown as BrowserTabRuntime
    const page = fromBrowserTab(target, runtime)

    const inspected = await inspectPage(layout, page, () => {})
    expect(inspected.controls).toHaveLength(10)
    const calls = query.mock.calls.map(c => c[1])
    // 10 个控件：零逐控件 field 查询，帧级 address/visibleContent 各仅 1 次
    expect(calls.filter(c => c === 'field')).toHaveLength(0)
    expect(calls.filter(c => c === 'address')).toHaveLength(2) // identity.page + loadFrameMeta
    expect(calls.filter(c => c === 'visibleContent')).toHaveLength(1)

    const { data } = await buildObservationData(layout, page, 'insp', { mode: 'summary', inspected }, () => {}, () => {})
    const parsed = JSON.parse(data) as { visibleText: string; textTruncated: boolean }
    expect(parsed.textTruncated).toBe(true)
    expect(parsed.visibleText).toContain('HEAD_START_')
    expect(parsed.visibleText).toContain('已省略中间部分')
    expect(parsed.visibleText).toContain('_TAIL_MSG_2238')
  })

  it('inspectPage 将跨帧原生控件排在主帧 clickable 兜底之前，防止子帧编辑器被 summary 80 项截断', async () => {
    const view = { width: 800, height: 600, surfaceWidth: 800, surfaceHeight: 600, offsetX: 0, offsetY: 0, visibleWidth: 800, visibleHeight: 600, locked: false }
    const ownerEl = { id: 99, tag: 'iframe', role: 'iframe', name: '聊天输入框', text: '', context: '', key: 'id=LAY_layedit_2', nearby: '', box: { x: 10, y: 100, width: 500, height: 100 }, clips: [], styles: {} }
    const rootSpace = { world: { id: 'root', contextId: 1 }, view, toRoot: (p: unknown) => p, fromRoot: (p: unknown) => p, visible: [{ x: 0, y: 0 }, { x: 800, y: 0 }, { x: 800, y: 600 }, { x: 0, y: 600 }] }
    const childSpace = { world: { id: 'child', contextId: 2 }, ancestor: { space: rootSpace, owner: ownerEl }, view, toRoot: (p: unknown) => p, fromRoot: (p: unknown) => p, visible: [{ x: 10, y: 100 }, { x: 510, y: 100 }, { x: 510, y: 200 }, { x: 10, y: 200 }] }
    const mainNative = Array.from({ length: 45 }, (_, i) => ({
      id: i + 1, tag: 'button', role: 'button', name: `Btn-${i}`, text: `Btn-${i}`, context: '', key: `id=b${i}`, nearby: '',
      box: { x: 10, y: 10, width: 60, height: 24 }, clips: [], styles: {},
      field: { type: 'button', value: '', checked: false, focused: false }
    }))
    const mainClickable = Array.from({ length: 40 }, (_, i) => ({
      id: 100 + i, tag: 'div', role: 'div', name: `Card-${i}`, text: `Card-${i}`, context: '', key: `id=c${i}`, nearby: '',
      clickable: true, box: { x: 10, y: 10, width: 60, height: 24 }, clips: [], styles: {}, field: null
    }))
    const childEditor = [{
      id: 201, tag: 'body', role: 'textbox', name: '', text: '', context: '', key: 'id=editor', nearby: '',
      box: { x: 0, y: 0, width: 480, height: 80 }, clips: [], styles: {},
      field: { type: 'editable', value: '', checked: false, focused: false }
    }]
    const query = vi.fn((world: { id: string }, cmd: string) => {
      if (cmd === 'address') return Promise.resolve({ url: 'https://example.test/chat', timeOrigin: 1 })
      if (cmd === 'headings') return Promise.resolve(['Chat'])
      if (cmd === 'visibleContent') return Promise.resolve('Chat')
      if (cmd === 'controls') return Promise.resolve({ elements: world.id === 'root' ? [...mainNative, ...mainClickable] : childEditor, complete: true, truncated: false })
      if (cmd === 'frames') return Promise.resolve(world.id === 'root' ? [{ id: 99, box: { x: 10, y: 100, width: 500, height: 100 } }] : [])
      if (cmd === 'inspect') return Promise.resolve({ id: 99, tag: 'iframe', role: 'iframe', name: '聊天输入框', key: 'id=LAY_layedit_2', box: { x: 10, y: 100, width: 500, height: 100 }, clips: [], styles: {} })
      if (cmd === 'pageMeta') return Promise.resolve({ title: 'Chat', url: 'https://example.test/chat', readyState: 'complete', scrollX: 0, scrollY: 0, scrollWidth: 800, scrollHeight: 600 })
      if (cmd === 'visibleText') return Promise.resolve({ text: 'Chat', totalLength: 4, offset: 0, truncated: false })
      return Promise.resolve(null)
    })
    const layout = {
      root: () => Promise.resolve(rootSpace),
      child: () => Promise.resolve(childSpace),
      inspector: { id: 'insp', query }
    } as unknown as FrameLayout
    const target = {
      page: 'page:chat', site: 'https://example.test', explicit: true,
      tab: { state: { lease: 'lease-1', referenceView: 'view-1' }, document: 1, guest: {} }
    } as unknown as Target
    const runtime = { activePrompt: () => undefined, controlUrl: () => true } as unknown as BrowserTabRuntime
    const page = fromBrowserTab(target, runtime)

    const inspected = await inspectPage(layout, page, () => {})
    const { data } = await buildObservationData(layout, page, 'insp', { mode: 'summary', inspected }, () => {}, () => {})
    const parsed = JSON.parse(data) as { items: Array<{ control: number; label: string; type?: string }> }
    const editor = parsed.items.find(item => item.type === 'editable')
    expect(editor).toBeDefined()
    expect(editor!.control).toBe(46)
    expect(editor!.label).toBe('聊天输入框')
  })

  it('inspectPage 即使 iframe 在当前视口外（box 位于 y=5191）仍会递归展开子帧控件', async () => {
    const view = { width: 800, height: 600, surfaceWidth: 800, surfaceHeight: 600, offsetX: 0, offsetY: 0, visibleWidth: 800, visibleHeight: 600, locked: false }
    const ownerEl = { id: 99, tag: 'iframe', role: 'iframe', name: '聊天输入框', text: '', context: '', key: 'id=LAY_layedit_2', nearby: '', box: { x: 10, y: 5191, width: 480, height: 90 }, clips: [], styles: {} }
    const rootSpace = { world: { id: 'root', contextId: 1 }, view, toRoot: (p: unknown) => p, fromRoot: (p: unknown) => p, visible: [{ x: 0, y: 0 }, { x: 800, y: 0 }, { x: 800, y: 600 }, { x: 0, y: 600 }] }
    const childSpace = { world: { id: 'child', contextId: 2 }, ancestor: { space: rootSpace, owner: ownerEl }, view, toRoot: (p: unknown) => p, fromRoot: (p: unknown) => p, visible: [] }
    const childEditor = [{
      id: 201, tag: 'body', role: 'textbox', name: '', text: '', context: '', key: 'id=editor', nearby: '',
      box: { x: 0, y: 0, width: 480, height: 80 }, clips: [], styles: {},
      field: { type: 'editable', value: '', checked: false, focused: false }
    }]
    const query = vi.fn((world: { id: string }, cmd: string) => {
      if (cmd === 'address') return Promise.resolve({ url: 'https://example.test/chat', timeOrigin: 1 })
      if (cmd === 'headings') return Promise.resolve(['Chat'])
      if (cmd === 'visibleContent') return Promise.resolve('Chat')
      if (cmd === 'controls') return Promise.resolve({ elements: world.id === 'root' ? [] : childEditor, complete: true, truncated: false })
      if (cmd === 'frames') return Promise.resolve(world.id === 'root' ? [{ id: 99, box: { x: 10, y: 5191, width: 480, height: 90 } }] : [])
      return Promise.resolve(null)
    })
    const layout = {
      root: () => Promise.resolve(rootSpace),
      child: () => Promise.resolve(childSpace),
      inspector: { id: 'insp', query }
    } as unknown as FrameLayout
    const target = {
      page: 'page:chat', site: 'https://example.test', explicit: true,
      tab: { state: { lease: 'lease-1', referenceView: 'view-1' }, document: 1, guest: {} }
    } as unknown as Target
    const page = fromBrowserTab(target, { activePrompt: () => undefined, controlUrl: () => true } as unknown as BrowserTabRuntime)
    const inspected = await inspectPage(layout, page, () => {})
    expect(inspected.controls).toHaveLength(1)
    expect(inspected.controls[0].element.name).toBe('聊天输入框')
  })
})
