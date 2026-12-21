/** 核对样式比较、无隐藏截断脱敏、唯一目标重定位、按键通道分流、裸域名解析与键位映射。 */
import { describe, expect, it, vi } from 'vitest'
import { normalizeBrowserOpenUrl } from '../../../../../src/shared/browser'
import { compareStyle, resolveControl, safeLabel, sanitizeText, type Observation, type VisibleControl } from '../../../../../src/electron/main/browser/control/observe'
import { dispatchKeyPress, modifierMask, resolveKey } from '../../../../../src/electron/main/browser/control/keyboard'
import { sameSite } from '../../../../../src/electron/main/browser/control/navigation'
import { BrowserTargets } from '../../../../../src/electron/main/browser/control/targets'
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
    rowKey: overrides.rowKey ?? '',
    fieldType: overrides.fieldType ?? 'button',
    ...(overrides.href && { href: overrides.href })
  }
  return {
    element: { id, tag: anchor.tag, role: anchor.role, name: anchor.name, text: anchor.name, context: anchor.context, key: anchor.key, rowKey: anchor.rowKey, nearby: '', box: { x: 0, y: 0, width: 40, height: 20 }, clips: [], styles: {} },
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
  })

  it('dispatchKeyPress 主框架走 guest.sendInputEvent，跨进程 iframe 走 CDP 子会话', async () => {
    const cdpInput = vi.fn<(world: unknown, method: string, params: object) => Promise<object>>(() => Promise.resolve({}))
    const sendInputEvent = vi.fn<(event: { type: string; keyCode: string }) => void>()
    const inspector = { input: cdpInput } as unknown as GuestInspector
    const guest = { sendInputEvent } as unknown as WebContents

    await dispatchKeyPress(inspector, guest, { id: 'root', contextId: 1 }, 'Enter', undefined, () => {})
    expect(cdpInput).not.toHaveBeenCalled()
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
    for (const invalid of ['javascript:alert(1)', 'file:///etc/passwd', 'data:text/html,hi', 'https://u:p@example.com', '帮我搜武汉', '']) {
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
})
