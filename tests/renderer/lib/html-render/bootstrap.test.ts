/**
 * 页面 bootstrap 的主题桥在页面里真的跑起来（对话内 HTML 可视化）。页面根的明暗按装载分两种：展示实例写 light dark，
 * 取用明暗随嵌入它的 iframe 元素；预览与导出写死主题的那一个。两组各按自己的地址装载一次脚本。
 * 字符串断言之外补这一层：脚本在真壳里才会走到的分支（ResizeObserver、展示标记）jsdom 默认走不到，变量名被占掉这类问题
 * 只有真跑起来才看得见。jsdom 没有画布，也没有真实的父窗口：父窗口与 ResizeObserver 由用例给出。
 * 带桥的那份脚本只跑一遍（再跑一遍会重复登记监听），放在后一组：各用例先把页面带到已知的主题，断言都相对自己开始时的状态。
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { HTML_RENDER_BOOTSTRAP_SCRIPT, HTML_RENDER_CLEAR_BACKGROUND_FRAGMENT, HTML_RENDER_THEME_ELEMENT_ID, HTML_RENDER_THEME_EVENT } from '@shared/html-render/bootstrap'
import { HTML_RENDER_BASE_CSS, HTML_RENDER_CLEAR_BASE_CSS, HTML_RENDER_DEFAULT_THEMES, htmlRenderDefaultThemeDocument, htmlRenderThemeFragment } from '@shared/html-render/theme'

type Appearance = 'light' | 'dark'

const parent = { postMessage: vi.fn() }
const changed = vi.fn()
const themeStyle = (): string => document.getElementById(HTML_RENDER_THEME_ELEMENT_ID)!.textContent
const theme = (appearance: Appearance, variables: unknown = { '--background': 'rgb(10, 11, 12)' }): unknown =>
  ({ jsonrpc: '2.0', method: 'cogent/theme', params: { appearance, variables } })
const bridge = (): { appearance: string } => (window as unknown as { cogentTheme: { appearance: string } }).cogentTheme
/** 装载一张页面：注入时的样式表与正文，地址上是指定的主题与标记 */
function loadPage(appearance: Appearance, markers: string): void {
  document.head.innerHTML = `<style id="${HTML_RENDER_THEME_ELEMENT_ID}">${htmlRenderDefaultThemeDocument()}</style>`
  document.body.innerHTML = '<p>正文</p>'
  window.location.hash = htmlRenderThemeFragment(HTML_RENDER_DEFAULT_THEMES[appearance]).slice(1) + markers
  window.eval(HTML_RENDER_BOOTSTRAP_SCRIPT)
}
/** 宿主（父窗口）发来一条消息 */
function hostSends(data: unknown, source: unknown = parent): void {
  const event = new MessageEvent('message', { data })
  Object.defineProperty(event, 'source', { value: source })
  window.dispatchEvent(event)
}
/** 把页面带到指定的明暗 */
function bring(appearance: Appearance): void {
  hostSends(theme(appearance, { '--background': 'rgb(9, 9, 9)' }))
  expect(themeStyle()).toContain('--background:rgb(9, 9, 9);')
}

afterAll(() => {
  window.removeEventListener(HTML_RENDER_THEME_EVENT, changed)
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  history.replaceState(null, '', location.pathname + location.search)
  document.head.innerHTML = ''
  document.body.innerHTML = ''
})

describe('页面侧：预览与导出（顶层装载）', () => {
  beforeEach(() => {
    // jsdom 没有画布
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null)
  })
  afterEach(() => {
    history.replaceState(null, '', location.pathname + location.search)
    vi.restoreAllMocks()
  })

  it.each([['深色', 'dark'], ['浅色', 'light']] as const)('%s：页面根铺底色，明暗写死为主题的那一个，不随别的元素取用', (_label, appearance) => {
    const posted = vi.spyOn(window, 'postMessage')
    loadPage(appearance, '')
    expect(themeStyle()).toContain(`:root{color-scheme:${appearance};`)
    expect(themeStyle()).not.toContain('color-scheme:light dark')
    expect(themeStyle()).toContain(`--background:${HTML_RENDER_DEFAULT_THEMES[appearance].variables['--background']};`)
    expect(themeStyle()).toContain(HTML_RENDER_BASE_CSS)
    expect(themeStyle()).not.toContain(HTML_RENDER_CLEAR_BASE_CSS)
    expect(location.hash).not.toContain('cogent-theme=')
    // 顶层装载没有父窗口：桥不装，不向任何窗口回报
    expect(posted).not.toHaveBeenCalled()
  })
})

describe('页面侧：主题桥（展示实例）', () => {
  beforeAll(() => {
    // 页面在 frame 里：父窗口是另一个窗口；没有画布；有 ResizeObserver（桥接段登记它）。脚本在装载时认父窗口，先给再装
    vi.stubGlobal('parent', parent)
    vi.stubGlobal('ResizeObserver', class {
      observe(): void {}
    })
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null)
    window.addEventListener(HTML_RENDER_THEME_EVENT, changed)
    // 展示实例的地址：主题片段在前，展示标记跟在后面（Main 签发授权时就是这么拼的）
    loadPage('light', HTML_RENDER_CLEAR_BACKGROUND_FRAGMENT)
  })

  it('首次绘制用的是片段里的主题；展示实例的页面根不铺底色，明暗写 light dark；地址上的主题片段随之摘掉', () => {
    expect(themeStyle()).toContain(':root{color-scheme:light dark;')
    expect(themeStyle()).toContain(`--background:${HTML_RENDER_DEFAULT_THEMES.light.variables['--background']};`)
    expect(themeStyle()).toContain(HTML_RENDER_CLEAR_BASE_CSS)
    expect(themeStyle()).not.toContain(HTML_RENDER_BASE_CSS)
    expect(location.hash).not.toContain('cogent-theme=')
    expect(bridge().appearance).toBe('light')
    expect(parent.postMessage).not.toHaveBeenCalled()
  })

  it('收到父窗口的主题就应用：明暗与变量写进样式表，变量名不合格的不写；每次应用派发一次变化事件', () => {
    bring('light')
    const before = changed.mock.calls.length
    hostSends(theme('dark', { '--background': 'rgb(20, 21, 22)', 'bad-name;': 'x' }))
    expect(themeStyle()).toContain('--background:rgb(20, 21, 22);')
    expect(themeStyle()).not.toContain('bad-name')
    // 应用的始终是「不铺底色」的那一份完整基础样式
    expect(themeStyle()).toContain(HTML_RENDER_CLEAR_BASE_CSS)
    expect(themeStyle()).not.toContain(HTML_RENDER_BASE_CSS)
    expect(bridge().appearance).toBe('dark')
    expect(changed.mock.calls.length - before).toBe(1)
  })

  it('换到哪一种明暗，展示实例的页面根都不写死：取用明暗随 iframe 元素，不随主题消息各走各的', () => {
    bring('light')
    expect(themeStyle()).toContain(':root{color-scheme:light dark;')
    hostSends(theme('dark'))
    expect(themeStyle()).toContain(':root{color-scheme:light dark;')
    expect(themeStyle()).not.toMatch(/color-scheme:(?:light|dark);/)
    bring('light')
    expect(themeStyle()).toContain(':root{color-scheme:light dark;')
    expect(themeStyle()).not.toMatch(/color-scheme:(?:light|dark);/)
  })

  it('不是父窗口发来的，或主题不合格：不应用也不派发', () => {
    bring('light')
    const before = changed.mock.calls.length
    const style = themeStyle()
    hostSends(theme('dark'), window)
    hostSends(theme('dark', '不是变量表'))
    hostSends({ jsonrpc: '2.0', method: 'cogent/theme', params: { appearance: 'dark', variables: null } })
    expect(themeStyle()).toBe(style)
    expect(changed.mock.calls.length).toBe(before)
  })
})
