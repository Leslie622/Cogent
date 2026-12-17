/** 可视化页面的随包缺省主题：与渲染端壳令牌不漂移，主题片段与样式文档可往返。 */
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import { HTML_RENDER_BASE_CSS, HTML_RENDER_DEFAULT_THEMES, HTML_RENDER_FONTS, HTML_RENDER_FONT_FACES, HTML_RENDER_FONT_IDS, HTML_RENDER_VARIABLES, htmlRenderDefaultThemeDocument, htmlRenderRootRule, htmlRenderThemeFragment, readHtmlRenderTheme } from '../../../src/shared/html-render/theme'

const css = readFileSync(resolve('src/renderer/src/styles/tokens.css'), 'utf8').replace(/\r\n/g, '\n')
const block = (selector: string): string => {
  const start = css.indexOf(`${selector} {`)
  expect(start).toBeGreaterThanOrEqual(0)
  return css.slice(start, css.indexOf('\n}', start))
}
const token = (source: string, name: string): string | undefined => new RegExp(`--${name}:\\s*([^;]+);`).exec(source)?.[1]?.replace(/\s+/g, ' ').trim()
// 缺省主题里来自壳令牌表的那部分变量；success / info 与暗色 warning 在壳里没有同名项
const SHELL_TOKENS = ['--background', '--foreground', '--card', '--card-foreground', '--muted', '--muted-foreground', '--border', '--primary', '--primary-foreground', '--accent', '--destructive', '--chart-1', '--chart-2', '--chart-3', '--chart-4', '--chart-5', '--chart-6', '--ring', '--radius'] as const

describe('html-render/缺省主题', () => {
  it('明暗两套取值与 styles/tokens.css 的 :root / .dark 同值', () => {
    const light = block(':root')
    const dark = block('.dark')
    for (const name of SHELL_TOKENS) {
      expect(HTML_RENDER_DEFAULT_THEMES.light.variables[name], name).toBe(token(light, name.slice(2)))
      // .dark 不重定义 --radius（继承 :root）
      expect(HTML_RENDER_DEFAULT_THEMES.dark.variables[name], name).toBe(token(name === '--radius' ? light : dark, name.slice(2)))
    }
    expect(HTML_RENDER_DEFAULT_THEMES.light.variables['--warning']).toBe(token(light, 'warning'))
  })

  it('变量清单里的每一项在明暗两套里都有值，值里不带声明分隔符与花括号', () => {
    for (const appearance of ['light', 'dark'] as const) {
      const variables = HTML_RENDER_DEFAULT_THEMES[appearance].variables
      expect(Object.keys(variables)).toEqual([...HTML_RENDER_VARIABLES])
      for (const value of Object.values(variables)) expect(value).toMatch(/^[^;{}<>]*$/)
    }
  })

  it('片段可往返：读回的主题等于写进去的主题，base 样式只用清单内的变量', () => {
    const theme = HTML_RENDER_DEFAULT_THEMES.dark
    const fragment = htmlRenderThemeFragment(theme)
    const restored = readHtmlRenderTheme(JSON.parse(decodeURIComponent(fragment.slice('#cogent-theme='.length))), HTML_RENDER_DEFAULT_THEMES.light)
    expect(restored).toEqual(theme)
    const used = [...HTML_RENDER_BASE_CSS.matchAll(/var\((--[a-z0-9-]+)\)/g)].map((match) => match[1])
    expect(used.length).toBeGreaterThan(0)
    expect(used.every((name) => (HTML_RENDER_VARIABLES as readonly string[]).includes(name))).toBe(true)
    const document = htmlRenderDefaultThemeDocument()
    expect(document.startsWith(htmlRenderRootRule(HTML_RENDER_DEFAULT_THEMES.dark))).toBe(true)
    expect(document).toContain('@media (prefers-color-scheme: light)')
    expect(document.endsWith(HTML_RENDER_BASE_CSS)).toBe(true)
    // 成品的静态样式里没有字体规则：字体只在 cogent-html: 下由 bootstrap 写入
    expect(document).not.toContain('@font-face')
  })
})

describe('html-render/受控字体', () => {
  const faces = [...css.matchAll(/@font-face\s*\{([^}]*)\}/g)].map(([, block = '']) => ({
    family: /font-family:\s*['"]?([^;'"]+)['"]?\s*;/.exec(block)?.[1],
    weight: /font-weight:\s*([^;]+);/.exec(block)?.[1]?.trim(),
    format: /format\(['"]([^'"]+)['"]\)/.exec(block)?.[1]
  }))

  it('字体清单与 styles/tokens.css 的 @font-face 同家族、同字重：展示与壳吃到同一批随包字体', () => {
    const key = (font: { family?: string | undefined; weight?: string | undefined; format?: string | undefined }): string => `${font.family}|${font.weight}|${font.format}`
    expect(faces.length).toBeGreaterThan(0)
    expect(HTML_RENDER_FONTS.map(key).sort()).toEqual(faces.map(key).sort())
    expect([...HTML_RENDER_FONT_IDS]).toEqual(HTML_RENDER_FONTS.map((font) => font.id))
    for (const font of HTML_RENDER_FONTS) expect(HTML_RENDER_FONT_FACES).toContain(`url("./font/${font.id}") format("${font.format}");font-weight:${font.weight}`)
  })

  it('缺省字体栈以随包字体打头，其后是壳同款的系统回退', () => {
    for (const appearance of ['light', 'dark'] as const) {
      expect(HTML_RENDER_DEFAULT_THEMES[appearance].variables['--font-sans']).toMatch(/^Inter, "HarmonyOS Sans SC", -apple-system/)
      expect(HTML_RENDER_DEFAULT_THEMES[appearance].variables['--font-mono']).toMatch(/^"JetBrains Mono", "SFMono-Regular", Menlo, Consolas, "Liberation Mono", "HarmonyOS Sans SC", monospace$/)
    }
  })
})
