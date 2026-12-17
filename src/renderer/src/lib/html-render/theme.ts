/**
 * 页面主题投影（对话内 HTML 可视化）：从正文所在的容器读出页面的有限变量，清单与校验在 shared/html-render/theme.ts。
 *
 * 正文的主题、用户字体覆盖与明暗都已经在层叠里定好（content-theme.ts 把变量挂在消息列上），这里不重算那份规则：
 * 往容器里挂一个 .md-body 探针取计算值，外壳的色板（卡片、边线、主色、语义色、图表色）按变量名原样投影。
 * 对话没有独立的阅读面——正文直接落在外壳渐变上——所以展示块的页面根不铺底色，页面自用的 `--background`
 * 取外壳渐变的中间色；内容主题自带纸面时以纸面为准，展示块的外壳垫同一张纸。预览截图没有宿主背景可透，
 * 另要一份压成不透明的。
 */
import { useLayoutEffect, useCallback, useState } from 'react'
import type { CSSProperties, RefCallback } from 'react'
import { HTML_RENDER_DEFAULT_THEMES, HTML_RENDER_VARIABLES, readHtmlRenderTheme, type HtmlRenderAppearance, type HtmlRenderTheme, type HtmlRenderVariable } from '@shared/html-render/theme'
import { useAppearanceStore, useIsDarkMode } from '@/stores/appearance'
import { useActiveTheme } from '@/stores/theme'

/** `.md-body` 根的计算文字外观：页面的基础文字与正文同源。 */
export interface HtmlRenderTextScope {
  color: string
  family: string
  /** 计算后的绝对字号（px） */
  size: string
  /** 代码块（.md-body pre）的字体栈 */
  mono: string
  /** 纸面：内容主题给正文根的底色与背景图，没有就是透明的 */
  paper: string
  paperImage: string
}

export interface HtmlRenderScope {
  /** 容器上继承到的自定义变量（内容主题 --t-*、用户覆盖、外壳色板）；没有的名字返回空串 */
  variable: (name: string) => string
  text: HtmlRenderTextScope
}

export interface HtmlRenderThemeProjection {
  theme: HtmlRenderTheme
  /** 展示块外壳要垫的底：内容主题自带纸面时与正文同一张，否则不垫 */
  surface: CSSProperties
}

export interface HtmlRenderThemeOptions {
  /** 页面背后那层表面的变量名；缺省取外壳渐变的中间色（对话没有独立阅读面） */
  backdrop?: string
  /** 预览截图用：把半透明的背景压成不透明（隐藏窗口后面没有宿主的背景可透） */
  opaque?: boolean
}

/** 外壳色板里按名投影的变量；缺项（令牌表里没有 success、info 与暗色 warning）由校验按缺省主题补齐。 */
const SHELL_PALETTES: ReadonlyArray<HtmlRenderVariable> = [
  '--card', '--card-foreground', '--muted-foreground', '--primary', '--primary-foreground', '--accent', '--destructive',
  '--warning', '--success', '--info', '--chart-1', '--chart-2', '--chart-3', '--chart-4', '--chart-5', '--chart-6', '--ring', '--radius'
]

/** 透明色的几种写法：关键字、rgba 全零、Color 4 的 `… / 0)`。 */
const isTransparent = (color: string): boolean =>
  color === '' || color === 'transparent' || /^rgba\(\s*0\s*,\s*0\s*,\s*0\s*,\s*0\s*\)$/i.test(color) || /\/\s*0(?:\.0+)?\s*\)$/.test(color)

let flattener: CanvasRenderingContext2D | null | undefined

/** 把（可能半透明的）颜色压在底色上，得到不透明的 rgb()；没有画布或颜色解析不了时原样返回。 */
function flattenOver(color: string, base: string): string {
  if (flattener === undefined) {
    try { flattener = document.createElement('canvas').getContext('2d', { willReadFrequently: true }) } catch { flattener = null }
  }
  if (flattener === null) return color
  try {
    flattener.clearRect(0, 0, 1, 1)
    flattener.fillStyle = base
    flattener.fillRect(0, 0, 1, 1)
    flattener.fillStyle = color
    flattener.fillRect(0, 0, 1, 1)
    const pixel = flattener.getImageData(0, 0, 1, 1).data
    return `rgb(${pixel[0]}, ${pixel[1]}, ${pixel[2]})`
  } catch {
    return color
  }
}

export function projectHtmlRenderTheme(scope: HtmlRenderScope, appearance: HtmlRenderAppearance, options: HtmlRenderThemeOptions = {}): HtmlRenderThemeProjection {
  const defaults = HTML_RENDER_DEFAULT_THEMES[appearance].variables
  /** 依次取第一个非空的来源 */
  const pick = (...names: string[]): string => {
    for (const name of names) {
      const value = scope.variable(name).trim()
      if (value !== '') return value
    }
    return ''
  }
  const paper = isTransparent(scope.text.paper) ? '' : scope.text.paper
  let background = paper !== '' ? paper : pick(options.backdrop ?? '--sidebar') || defaults['--background']
  if (options.opaque === true) background = flattenOver(background, defaults['--background'])
  const variables: Record<string, string> = {
    '--background': background,
    '--foreground': scope.text.color || pick('--foreground') || defaults['--foreground'],
    // 弱底与边线跟正文里的代码块、表格同一套：主题设了就是主题的，没设是内容样式的缺省
    '--muted': pick('--t-code-bg', '--md-default-code-bg', '--muted') || defaults['--muted'],
    '--border': pick('--t-table-border-color', '--md-default-border', '--border') || defaults['--border'],
    '--font-sans': scope.text.family || defaults['--font-sans'],
    '--font-mono': scope.text.mono || defaults['--font-mono'],
    '--content-size': scope.text.size || defaults['--content-size']
  }
  for (const name of SHELL_PALETTES) variables[name] = pick(name) || defaults[name]
  const theme = readHtmlRenderTheme({ appearance, variables }, HTML_RENDER_DEFAULT_THEMES[appearance])
  const surface: CSSProperties = paper === '' ? {} : { backgroundColor: paper, ...(scope.text.paperImage !== 'none' && { backgroundImage: scope.text.paperImage }) }
  return { theme, surface }
}

/**
 * 读出容器处的层叠：外壳变量取自容器本身；文字外观取自临时挂进去的 `.md-body` 探针（读完即摘），
 * 用户字体覆盖只认 `.md-body`，不挂探针就得在这里重抄一遍那条规则。
 */
export function readHtmlRenderScope(container: HTMLElement): HtmlRenderScope {
  const shell = getComputedStyle(container)
  const probe = document.createElement('div')
  probe.className = 'md-body'
  probe.setAttribute('aria-hidden', 'true')
  probe.style.cssText = 'position:absolute;width:0;height:0;overflow:hidden;visibility:hidden;pointer-events:none'
  const code = document.createElement('pre')
  probe.append(code)
  container.append(probe)
  try {
    const body = getComputedStyle(probe)
    const inherited = getComputedStyle(code)
    return {
      variable: (name) => shell.getPropertyValue(name).trim() || body.getPropertyValue(name).trim(),
      text: {
        color: body.color,
        family: body.fontFamily,
        size: body.fontSize,
        mono: inherited.fontFamily,
        paper: body.backgroundColor,
        paperImage: body.backgroundImage
      }
    }
  } finally {
    probe.remove()
  }
}

const sameProjection = (a: HtmlRenderThemeProjection, b: HtmlRenderThemeProjection): boolean =>
  a.theme.appearance === b.theme.appearance
  && HTML_RENDER_VARIABLES.every((name) => a.theme.variables[name] === b.theme.variables[name])
  && a.surface.backgroundColor === b.surface.backgroundColor
  && a.surface.backgroundImage === b.surface.backgroundImage

/**
 * 容器处的页面主题。内容主题（主题包与明暗套）、用户字体与代码字号、明暗、界面皮肤与外壳不透明度任一变化
 * 都重读一次——这正是 content-theme.ts 挂到容器上的那组输入；值从 DOM 层叠里读，这里不重算它的规则。
 * 容器还没入文档时没有结果。读层叠要量 DOM，放在布局阶段，变更当帧生效、不出旧主题的一帧。
 */
export function useHtmlRenderTheme(container: HTMLElement | null, options: HtmlRenderThemeOptions = {}): HtmlRenderThemeProjection | undefined {
  const theme = useActiveTheme()
  const dark = useIsDarkMode()
  const skin = useAppearanceStore((state) => state.interfaceSkin)
  const shellOpacity = useAppearanceStore((state) => state.shellOpacity)
  const codeFontSize = useAppearanceStore((state) => state.codeFontSize)
  const contentFont = useAppearanceStore((state) => state.contentFont)
  const codeFont = useAppearanceStore((state) => state.codeFont)
  const { backdrop, opaque } = options
  const [projection, setProjection] = useState<HtmlRenderThemeProjection>()
  useLayoutEffect(() => {
    if (container === null) return
    const next = projectHtmlRenderTheme(readHtmlRenderScope(container), dark ? 'dark' : 'light', { backdrop, opaque })
    // 读出来没变就保留原来的引用：持有者按主题对象判断「变没变」，不因无关的重渲染重新投递
    setProjection((previous) => previous !== undefined && sameProjection(previous, next) ? previous : next)
  }, [container, theme, dark, skin, shellOpacity, codeFontSize, contentFont, codeFont, backdrop, opaque])
  return container === null ? undefined : projection
}

/** 投影容器的回调 ref 与它处的页面主题：容器入文档之后才有结果。 */
export function useHtmlRenderThemeRef(options: HtmlRenderThemeOptions = {}): readonly [RefCallback<HTMLDivElement>, HtmlRenderThemeProjection | undefined] {
  const [element, setElement] = useState<HTMLDivElement | null>(null)
  const ref = useCallback((node: HTMLDivElement | null) => {
    setElement(node)
  }, [])
  return [ref, useHtmlRenderTheme(element, options)] as const
}
