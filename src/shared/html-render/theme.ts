/**
 * 可视化页面的主题合同（对话内 HTML 可视化）：有限变量清单、基础样式与主题的两种传递方式。
 *
 * 页面在 opaque 来源的沙箱 iframe 里，拿不到宿主 DOM，也不自动继承主题。宿主只投影这一份有限变量：
 * 首次绘制前用 URL 片段带一份初始主题（避免暗色页面白闪），此后主题变化经 postMessage 更新，
 * 页内脚本只更新变量，不重载文档。基础样式可被页面自己的 CSS 覆盖，不保证压过硬编码颜色。
 * 隐藏预览器是顶层窗口，只用得到片段里的那一份；默认明暗两套取应用壳的缺省令牌，
 * tests/shared/html-render/theme.test.ts 核对它们与 styles/tokens.css 不漂移。
 */

export type HtmlRenderAppearance = 'light' | 'dark'

/** 有限变量清单；列表同时用于缺省表的完整性检查与渲染端投影。 */
export const HTML_RENDER_VARIABLES = [
  '--background', '--foreground', '--card', '--card-foreground', '--muted', '--muted-foreground',
  '--border', '--primary', '--primary-foreground', '--accent', '--destructive', '--warning', '--success', '--info',
  '--chart-1', '--chart-2', '--chart-3', '--chart-4', '--chart-5', '--chart-6', '--ring',
  '--radius', '--font-sans', '--font-mono', '--content-size'
] as const

export type HtmlRenderVariable = (typeof HTML_RENDER_VARIABLES)[number]
export type HtmlRenderVariables = Readonly<Record<HtmlRenderVariable, string>>

export interface HtmlRenderTheme {
  appearance: HtmlRenderAppearance
  variables: HtmlRenderVariables
}

/**
 * 受控字体清单：应用随包的三套 Web 字体，与 styles/tokens.css 的 @font-face 同家族、同字重。随包字体不能只传
 * 同名 font-family，页面经 `cogent-html://<grant>/font/<id>` 取字节（CSP 的 font-src 只为此增加 cogent-html:），
 * 预览与显示同源。id 是页面 @font-face、协议路由与桌面壳文件清单共用的名字；清单之外没有字体。
 */
export const HTML_RENDER_FONTS = [
  { id: 'inter', family: 'Inter', weight: '100 900', format: 'woff2' },
  { id: 'harmonyos-sans-sc-400', family: 'HarmonyOS Sans SC', weight: '400', format: 'truetype' },
  { id: 'harmonyos-sans-sc-500', family: 'HarmonyOS Sans SC', weight: '500', format: 'truetype' },
  { id: 'harmonyos-sans-sc-700', family: 'HarmonyOS Sans SC', weight: '700', format: 'truetype' },
  { id: 'jetbrains-mono', family: 'JetBrains Mono', weight: '100 800', format: 'truetype' }
] as const
export type HtmlRenderFontId = (typeof HTML_RENDER_FONTS)[number]['id']
/** 同步判定某个 id 是否在清单内（协议路由与执行器的网络层规则共用）。 */
export const HTML_RENDER_FONT_IDS: ReadonlySet<string> = new Set(HTML_RENDER_FONTS.map((font) => font.id))

/** 页面的 @font-face：相对页面地址取受控字体。只在 cogent-html: 下由 bootstrap 写入，成品离开壳后按系统字体栈回退。 */
export const HTML_RENDER_FONT_FACES = HTML_RENDER_FONTS
  .map((font) => `@font-face{font-family:${JSON.stringify(font.family)};src:url("./font/${font.id}") format("${font.format}");font-weight:${font.weight};font-display:swap}`)
  .join('')

// 前两族是受控字体通道提供的随包 Web 字体，其后是壳同款的系统回退。字体只写具体名字：有的引擎把 ui-monospace 别名到比例字体。
const DEFAULT_SANS = 'Inter, "HarmonyOS Sans SC", -apple-system, BlinkMacSystemFont, "Segoe UI", system-ui, "Microsoft YaHei", "Noto Sans CJK SC", sans-serif'
const DEFAULT_MONO = '"JetBrains Mono", "SFMono-Regular", Menlo, Consolas, "Liberation Mono", "HarmonyOS Sans SC", monospace'

/**
 * 应用壳缺省令牌的明暗两套：颜色与 styles/tokens.css 的 :root / .dark 同值。
 * success / info 与暗色 warning 在壳的令牌表里没有同名项，这里固定取值（明暗各一）。
 */
export const HTML_RENDER_DEFAULT_THEMES: Readonly<Record<HtmlRenderAppearance, HtmlRenderTheme>> = {
  light: {
    appearance: 'light',
    variables: {
      '--background': 'oklch(1 0 0)',
      '--foreground': 'oklch(0.145 0 0)',
      '--card': 'oklch(1 0 0)',
      '--card-foreground': 'oklch(0.145 0 0)',
      '--muted': 'oklch(0.97 0 0)',
      '--muted-foreground': 'oklch(0.5 0 0)',
      '--border': 'oklch(0.922 0 0)',
      '--primary': 'oklch(0.205 0 0)',
      '--primary-foreground': 'oklch(0.985 0 0)',
      '--accent': 'oklch(0.97 0 0)',
      '--destructive': 'oklch(0.577 0.245 27.325)',
      '--warning': 'oklch(0.666 0.155 70)',
      '--success': 'oklch(0.527 0.154 150.069)',
      '--info': 'oklch(0.546 0.245 262.881)',
      '--chart-1': 'oklch(0.541 0.281 293.009)',
      '--chart-2': 'oklch(0.609 0.126 221.723)',
      '--chart-3': 'oklch(0.554 0.046 257.417)',
      '--chart-4': 'oklch(0.555 0.163 48.998)',
      '--chart-5': 'oklch(0.596 0.145 163.225)',
      '--chart-6': 'oklch(0.646 0.222 41.116)',
      '--ring': 'oklch(0.708 0 0)',
      '--radius': '0.625rem',
      '--font-sans': DEFAULT_SANS,
      '--font-mono': DEFAULT_MONO,
      '--content-size': '14px'
    }
  },
  dark: {
    appearance: 'dark',
    variables: {
      '--background': 'oklch(0.145 0 0)',
      '--foreground': 'oklch(0.985 0 0)',
      '--card': 'oklch(0.205 0 0)',
      '--card-foreground': 'oklch(0.985 0 0)',
      '--muted': 'oklch(0.269 0 0)',
      '--muted-foreground': 'oklch(0.708 0 0)',
      '--border': 'oklch(1 0 0 / 10%)',
      '--primary': 'oklch(0.922 0 0)',
      '--primary-foreground': 'oklch(0.205 0 0)',
      '--accent': 'oklch(0.269 0 0)',
      '--destructive': 'oklch(0.704 0.191 22.216)',
      '--warning': 'oklch(0.769 0.155 70)',
      '--success': 'oklch(0.723 0.171 150.069)',
      '--info': 'oklch(0.707 0.165 254.624)',
      '--chart-1': 'oklch(0.702 0.183 293.541)',
      '--chart-2': 'oklch(0.789 0.154 211.53)',
      '--chart-3': 'oklch(0.704 0.04 256.788)',
      '--chart-4': 'oklch(0.828 0.189 84.429)',
      '--chart-5': 'oklch(0.765 0.177 163.223)',
      '--chart-6': 'oklch(0.75 0.183 55.934)',
      '--ring': 'oklch(0.556 0 0)',
      '--radius': '0.625rem',
      '--font-sans': DEFAULT_SANS,
      '--font-mono': DEFAULT_MONO,
      '--content-size': '14px'
    }
  }
}

/**
 * 主题值的边界读法：片段与消息都可能被改写，只收变量清单内的名字；值只许是 CSS 声明值里安全的
 * 那些字符（没有分号、花括号、尖括号、反斜杠与控制符），长度封顶。缺项按缺省主题补齐。
 */
export function readHtmlRenderTheme(value: unknown, fallback: HtmlRenderTheme): HtmlRenderTheme {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return fallback
  const record = value as { appearance?: unknown; variables?: unknown }
  const appearance: HtmlRenderAppearance = record.appearance === 'light' ? 'light' : record.appearance === 'dark' ? 'dark' : fallback.appearance
  const base = HTML_RENDER_DEFAULT_THEMES[appearance].variables
  const source = typeof record.variables === 'object' && record.variables !== null && !Array.isArray(record.variables)
    ? (record.variables as Record<string, unknown>) : {}
  const variables = {} as Record<HtmlRenderVariable, string>
  for (const name of HTML_RENDER_VARIABLES) {
    const raw = source[name]
    variables[name] = typeof raw === 'string' && raw.length > 0 && raw.length <= 1024 && !/[;{}<>\\]/.test(raw) && !/[\u0000-\u001f\u007f]/.test(raw) ? raw : base[name]
  }
  return { appearance, variables }
}

/** 主题变量与 color-scheme 写在 :root；页面自己的规则可以覆盖。 */
export function htmlRenderRootRule(theme: HtmlRenderTheme): string {
  const declarations = HTML_RENDER_VARIABLES.map((name) => `${name}:${theme.variables[name]};`).join('')
  return `:root{color-scheme:${theme.appearance};${declarations}}`
}

/**
 * 基础样式：先于页面样式给出可覆盖的缺省。html 带 8px 内边距供选区环与阴影落在框内；
 * 焦点环画在元素内侧，框边不裁；滚动条不占宽度（框高跟随内容，页内一般不需要滚动）。
 * 两份只差页面根的底色，由 bootstrap 按展示标记选用（见 bootstrap.ts）。
 */
const BASE_ROOT = 'html{box-sizing:border-box;padding:8px;'
/** 页面根的底色声明：对话内的展示实例去掉这一截（bootstrap.ts 按展示标记换成不铺底色的那份）。 */
export const HTML_RENDER_PAGE_BACKGROUND = 'background:var(--background);'
const BASE_TAIL =
  'color:var(--foreground);font-family:var(--font-sans);font-size:var(--content-size);line-height:1.5;-webkit-font-smoothing:antialiased;-webkit-text-size-adjust:100%;scrollbar-width:none}' +
  'html::-webkit-scrollbar{display:none}body{margin:0}code,kbd,pre,samp{font-family:var(--font-mono)}' +
  ':where(:focus-visible){outline:2px solid var(--ring)}:focus-visible{outline-offset:-2px!important;outline-width:2px!important}' +
  ':where(img:not(a[href] img,button img)){cursor:zoom-in}'

export const HTML_RENDER_BASE_CSS = `${BASE_ROOT}${HTML_RENDER_PAGE_BACKGROUND}${BASE_TAIL}`

/**
 * 同一份基础样式，只是页面根不铺底色：对话内的实例直接透出宿主的背景。对话没有独立的阅读面，
 * 正文落在外壳的渐变上，页面铺任何一种单色都会显出一块矩形；页面自用的 `--background` 仍由主题给出。
 */
export const HTML_RENDER_CLEAR_BASE_CSS = `${BASE_ROOT}${BASE_TAIL}`

/** 注入页面的那份样式表文档：缺省暗色，系统浅色时切浅色；片段或父窗口的主题随后覆盖。 */
export function htmlRenderDefaultThemeDocument(): string {
  return `${htmlRenderRootRule(HTML_RENDER_DEFAULT_THEMES.dark)}@media (prefers-color-scheme: light){${htmlRenderRootRule(HTML_RENDER_DEFAULT_THEMES.light)}}${HTML_RENDER_BASE_CSS}`
}

export const HTML_RENDER_THEME_FRAGMENT_KEY = 'cogent-theme'

/** 初始主题放进 URL 片段；页面读完即从地址栏抹掉，不留在历史与引用里。 */
export function htmlRenderThemeFragment(theme: HtmlRenderTheme): string {
  return `#${HTML_RENDER_THEME_FRAGMENT_KEY}=${encodeURIComponent(JSON.stringify(theme))}`
}

/** 主题片段的上限：变量清单封顶后正常主题远小于它；超长的不当作主题。 */
export const HTML_RENDER_THEME_FRAGMENT_MAX = 8 * 1024
