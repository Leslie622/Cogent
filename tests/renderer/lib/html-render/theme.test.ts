/**
 * 页面主题投影（对话内 HTML 可视化）：从正文处的层叠读出页面变量。映射是纯函数，这里用假的层叠读法直测；
 * 真实层叠（主题、用户字体覆盖、外壳皮肤）下的取值另由 Electron 阅读检查验证。
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { HTML_RENDER_DEFAULT_THEMES } from '@shared/html-render/theme'
import { projectHtmlRenderTheme, type HtmlRenderScope, type HtmlRenderTextScope } from '@/lib/html-render/theme'

const text = (values: Partial<HtmlRenderTextScope> = {}): HtmlRenderTextScope =>
  ({ color: '', family: '', size: '', mono: '', paper: '', paperImage: 'none', ...values })
const scope = (variables: Record<string, string> = {}, values: Partial<HtmlRenderTextScope> = {}): HtmlRenderScope => ({
  variable: (name) => variables[name] ?? '',
  text: text(values)
})

afterEach(() => { vi.restoreAllMocks() })

// 画布句柄在模块里只取一次：用到画布的用例各自拿一份干净的模块
const project = async (): Promise<typeof import('@/lib/html-render/theme')['projectHtmlRenderTheme']> => {
  vi.resetModules()
  return (await import('@/lib/html-render/theme')).projectHtmlRenderTheme
}

describe('html-render 主题投影', () => {
  it('什么都没有时回落缺省主题，底色取外壳渐变的中间色', () => {
    const { theme, surface } = projectHtmlRenderTheme(scope(), 'dark')
    expect(theme).toEqual(HTML_RENDER_DEFAULT_THEMES.dark)
    expect(surface).toEqual({})
    const mint = projectHtmlRenderTheme(scope({ '--sidebar': '#dff4f2' }), 'light').theme
    expect(mint.variables['--background']).toBe('#dff4f2')
    expect(mint.variables['--foreground']).toBe(HTML_RENDER_DEFAULT_THEMES.light.variables['--foreground'])
  })

  it('文字跟正文：颜色、字体、字号与代码字体取 .md-body 的计算值', () => {
    const { theme } = projectHtmlRenderTheme(scope({}, { color: 'rgb(10, 20, 30)', family: 'Inter, "HarmonyOS Sans SC", sans-serif', size: '16px', mono: '"JetBrains Mono", monospace' }), 'light')
    expect(theme.variables['--foreground']).toBe('rgb(10, 20, 30)')
    expect(theme.variables['--font-sans']).toBe('Inter, "HarmonyOS Sans SC", sans-serif')
    expect(theme.variables['--content-size']).toBe('16px')
    expect(theme.variables['--font-mono']).toBe('"JetBrains Mono", monospace')
  })

  it('外壳色板按名投影；令牌表里没有的（success、info、暗色 warning）用缺省主题补齐', () => {
    const { theme } = projectHtmlRenderTheme(scope({ '--card': 'oklch(0.3 0 0)', '--chart-1': 'red', '--radius': '4px', '--muted-foreground': 'gray' }), 'dark')
    const fallback = HTML_RENDER_DEFAULT_THEMES.dark.variables
    expect(theme.variables).toMatchObject({ '--card': 'oklch(0.3 0 0)', '--chart-1': 'red', '--radius': '4px', '--muted-foreground': 'gray', '--success': fallback['--success'], '--info': fallback['--info'] })
  })

  it('弱底与边线跟正文里的代码块和表格：主题设了是主题的，没设是内容样式的缺省，再没有才用外壳的', () => {
    const themed = projectHtmlRenderTheme(scope({ '--t-code-bg': '#111', '--t-table-border-color': '#222' }), 'dark').theme.variables
    expect(themed['--muted']).toBe('#111')
    expect(themed['--border']).toBe('#222')
    const content = projectHtmlRenderTheme(scope({ '--md-default-code-bg': '#333', '--md-default-border': '#444', '--muted': '#555', '--border': '#666' }), 'dark').theme.variables
    expect(content['--muted']).toBe('#333')
    expect(content['--border']).toBe('#444')
    const shell = projectHtmlRenderTheme(scope({ '--muted': '#555', '--border': '#666' }), 'dark').theme.variables
    expect(shell['--muted']).toBe('#555')
    expect(shell['--border']).toBe('#666')
  })

  it('内容主题自带纸面：页面底色与展示块的外壳都垫它，带背景图也一起垫', () => {
    const { theme, surface } = projectHtmlRenderTheme(scope({}, { paper: '#f5efe0' }), 'light')
    expect(theme.variables['--background']).toBe('#f5efe0')
    expect(surface).toEqual({ backgroundColor: '#f5efe0' })
    const painted = projectHtmlRenderTheme(scope({}, { paper: '#f5efe0', paperImage: 'linear-gradient(red, blue)' }), 'light')
    expect(painted.surface).toEqual({ backgroundColor: '#f5efe0', backgroundImage: 'linear-gradient(red, blue)' })
  })

  it('透明不算纸面', () => {
    for (const paper of ['rgba(0, 0, 0, 0)', 'transparent', 'oklch(1 0 0 / 0)', 'color(srgb 1 1 1 / 0.0)']) {
      expect(projectHtmlRenderTheme(scope({ '--sidebar': '#ddd' }, { paper }), 'light').surface).toEqual({})
      expect(projectHtmlRenderTheme(scope({ '--sidebar': '#ddd' }, { paper }), 'light').theme.variables['--background']).toBe('#ddd')
    }
  })

  it('全屏在弹窗里：底色取弹窗的表面', () => {
    const { theme } = projectHtmlRenderTheme(scope({ '--sidebar': '#dff4f2', '--popover': '#ffffff' }), 'light', { backdrop: '--popover' })
    expect(theme.variables['--background']).toBe('#ffffff')
  })

  it('预览截图：半透明的底色压在缺省底色上，成为不透明的 rgb()', async () => {
    const fills: string[] = []
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({
      clearRect() {},
      set fillStyle(value: string) { fills.push(value) },
      fillRect() {},
      getImageData: () => ({ data: [200, 220, 255, 255] })
    } as unknown as CanvasRenderingContext2D)
    const { theme } = (await project())(scope({ '--sidebar': 'rgb(223 244 242 / 0.65)' }), 'light', { opaque: true })
    expect(fills).toEqual([HTML_RENDER_DEFAULT_THEMES.light.variables['--background'], 'rgb(223 244 242 / 0.65)'])
    expect(theme.variables['--background']).toBe('rgb(200, 220, 255)')
    // 展示用（不压平）保持半透明
    expect(projectHtmlRenderTheme(scope({ '--sidebar': 'rgb(223 244 242 / 0.65)' }), 'light').theme.variables['--background']).toBe('rgb(223 244 242 / 0.65)')
  })

  it('没有画布（测试环境、极老的内核）时预览的底色原样给', async () => {
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null)
    const { theme } = (await project())(scope({ '--sidebar': 'rgb(223 244 242 / 0.65)' }), 'light', { opaque: true })
    expect(theme.variables['--background']).toBe('rgb(223 244 242 / 0.65)')
  })

  it('带分号、花括号或超长的值不进页面，按缺省主题补齐', () => {
    const { theme } = projectHtmlRenderTheme(scope({ '--card': 'red; } body{x', '--border': 'x'.repeat(1025) }), 'light')
    expect(theme.variables['--card']).toBe(HTML_RENDER_DEFAULT_THEMES.light.variables['--card'])
    expect(theme.variables['--border']).toBe(HTML_RENDER_DEFAULT_THEMES.light.variables['--border'])
  })
})
