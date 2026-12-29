/** 对话内 HTML 可视化的页面 bootstrap 注入、资源识别、消息桥与布局计算。 */
import { describe, expect, it } from 'vitest'
import { HTML_RENDER_BASE_CSS, HTML_RENDER_CLEAR_BASE_CSS, HTML_RENDER_DEFAULT_THEMES, HTML_RENDER_FONT_FACES, HTML_RENDER_PAGE_BACKGROUND, HTML_RENDER_VARIABLES, htmlRenderThemeFragment, readHtmlRenderTheme } from '../../../src/shared/html-render/theme'
import { HTML_RENDER_BOOTSTRAP_SCRIPT, HTML_RENDER_CLEAR_BACKGROUND_FRAGMENT, HTML_RENDER_CONTAIN_SCROLL_FRAGMENT, HTML_RENDER_CONTENT_HEIGHT, HTML_RENDER_CONTENT_HEIGHT_EXPRESSION, HTML_RENDER_THEME_ELEMENT_ID, HTML_RENDER_THEME_EVENT, htmlRenderDisplayFragment, injectHtmlRenderBootstrap } from '../../../src/shared/html-render/bootstrap'
import { analyzePageResources } from '../../../src/shared/html-render/resources'
import { HTML_RENDER_BRIDGE_MESSAGE_UNITS, HTML_RENDER_HEIGHT_REPORTS_PER_SECOND, htmlRenderMeasureMessage, htmlRenderThemeMessage, isHtmlRenderEscape, isHtmlRenderInput, readHtmlRenderHeight, readHtmlRenderImageRequest, readHtmlRenderLinkRequest, readHtmlRenderScrollIntent } from '../../../src/shared/html-render/messages'
import { htmlRenderFileName, htmlRenderFrameHeight, measuredHeight } from '../../../src/shared/html-render/reference'
import { readHtmlRenderReference } from '../../../src/protocol'

const library = 'https://cdn.jsdelivr.net/npm/echarts@6.1.0/dist/echarts.min.js'
const accept = (url: string) => url === library

describe('html-render/injectHtmlRenderBootstrap', () => {
  const injected = (html: string) => injectHtmlRenderBootstrap(html)

  it('插在 head 里；viewport meta 不重复补，charset 仍在最前补一份', () => {
    const html = injected('<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>t</title></head><body></body></html>')
    expect(html.startsWith('<!doctype html><html><head><meta charset="utf-8"><style id="cogent-theme">')).toBe(true)
    expect(html.match(/<meta charset="utf-8">/g)).toHaveLength(2)
    expect(html.match(/name="viewport"/g)).toHaveLength(1)
    expect(html).toContain(HTML_RENDER_BOOTSTRAP_SCRIPT)
  })

  it('页面自己的 charset 声明会被顶出预扫窗口：补上的那份必须落在前 1024 字节，异种编码声明不被重新采纳', () => {
    // 另存的成品没有响应头兜底，浏览器只预扫前 1024 字节；真壳探针核对过内嵌时由响应头决定编码
    const own = injected('<html><head><meta charset="gbk"><title>中文标题</title></head><body>季度销量</body></html>')
    expect(own.slice(0, 1024)).toContain('<meta charset="utf-8">')
    expect(own.indexOf('<meta charset="utf-8">')).toBeLessThan(own.indexOf('<meta charset="gbk">'))
    // 页面后置的异种声明离文档开头足够远，解析器不会因它改写编码
    expect(own.indexOf('<meta charset="gbk">')).toBeGreaterThan(1024)
    // 声明在插入点之前（文档开头）的不再补
    const early = injected('<!doctype html><meta charset="utf-8"><html><head><title>t</title></head><body></body></html>')
    expect(early.match(/<meta charset="utf-8">/g)).toHaveLength(1)
    expect(early.slice(0, 1024)).toContain('<meta charset="utf-8">')
  })

  it('没有 head 时接在 html 之后；没有 html 时接在 doctype 之后；片段补 doctype 与 head', () => {
    expect(injected('<html lang="zh"><body>x</body></html>')).toMatch(/^<html lang="zh"><head><meta charset="utf-8">/)
    expect(injected('<!doctype html><body>x</body>')).toMatch(/^<!doctype html><head>/)
    expect(injected('<div>x</div>')).toMatch(/^<!doctype html><head>/)
    expect(injected('')).toMatch(/^<!doctype html><head>/)
  })

  it('注释、脚本与 template 里的 head 不是插入点；找不到就只缺主题', () => {
    const html = injected('<!-- <head> --><script>const a = "<head>";</script><p>x</p>')
    expect(html.startsWith('<!doctype html><head>')).toBe(true)
    expect(html).not.toContain('<script><head>')
    const inTemplate = injected('<template><head></head></template><p>x</p>')
    expect(inTemplate.startsWith('<!doctype html><head>')).toBe(true)
  })

  it('bootstrap 可安全放进内联 script，不含结束标签、注释起始与主题片段键以外的插值', () => {
    expect(HTML_RENDER_BOOTSTRAP_SCRIPT).not.toMatch(/<\/script|<!--/)
    expect(HTML_RENDER_BASE_CSS).not.toMatch(/<\/|<!--/)
    expect(HTML_RENDER_BOOTSTRAP_SCRIPT).toContain('cogent-theme')
    expect(HTML_RENDER_BOOTSTRAP_SCRIPT).toContain('data-cogent-image')
    expect(HTML_RENDER_BOOTSTRAP_SCRIPT).toContain('cogent-contain-scroll')
    expect(HTML_RENDER_BOOTSTRAP_SCRIPT).toContain('Element.prototype.scrollIntoView=')
  })

  it('独立版和 IM3 展示域的主题样式表带受控字体，并收掉 WebRTC 构造器；导出文件可用系统字体', () => {
    const isControlledOrigin = 'location.protocol==="cogent-html:"||(location.protocol==="cogent-sandbox:"&&location.hostname.endsWith(".html-render"))'
    expect(HTML_RENDER_BOOTSTRAP_SCRIPT).toContain(`var L=${isControlledOrigin};`)
    expect(HTML_RENDER_BOOTSTRAP_SCRIPT).toContain('delete window.RTCPeerConnection;delete window.webkitRTCPeerConnection;delete window.mozRTCPeerConnection')
    expect(HTML_RENDER_BOOTSTRAP_SCRIPT).toContain(`var F=L?${JSON.stringify(HTML_RENDER_FONT_FACES)}:"";if(F)s.textContent=F+s.textContent;`)
    // 主题更新时字体规则跟着重写，不被 applier 冲掉
    expect(HTML_RENDER_BOOTSTRAP_SCRIPT).toContain('s.textContent=F+c+"}"+b;')
    // 静态样式表供另存的成品使用，字体规则由脚本按来源写入。
    const sheet = /<style id="cogent-theme">([^<]*)<\/style>/.exec(injectHtmlRenderBootstrap('<!doctype html><html><head></head><body></body></html>'))?.[1]
    expect(sheet).toContain(':root{')
    expect(sheet).not.toContain('@font-face')
    expect(HTML_RENDER_FONT_FACES).not.toMatch(/<\/|<!--|`|\$\{/)
    // 高度上报与隐藏执行器的测量是同一个式子
    expect(HTML_RENDER_BOOTSTRAP_SCRIPT).toContain(`var v=(${HTML_RENDER_CONTENT_HEIGHT})();`)
    expect(HTML_RENDER_CONTENT_HEIGHT_EXPRESSION).toBe(`(${HTML_RENDER_CONTENT_HEIGHT})()`)
  })

  it('主题读取桥先于第一次应用主题就位：颜色经画布解析成 rgb()/rgba()，写不进画布的不是颜色；每次应用主题后派发变化事件', () => {
    const script = HTML_RENDER_BOOTSTRAP_SCRIPT
    // 画布里的图形（随包图表库的主题桥、手写 Canvas）靠它取色：应用器第一次运行时桥必须已经定义
    expect(script.indexOf('window.cogentTheme=')).toBeGreaterThan(-1)
    expect(script.indexOf('window.cogentTheme=')).toBeLessThan(script.indexOf('s.textContent=F+c+"}"+b;'))
    expect(script).toContain('T.appearance=t.appearance==="light"?"light":"dark";')
    // 颜色解析走 1×1 画布；没有画布、取不到值或写不进画布（非颜色变量）时原样返回
    expect(script).toContain('getContext("2d",{willReadFrequently:true})')
    expect(script).toContain('if(!v||!x)return v;')
    expect(script).toContain('x.fillStyle="#010203";x.fillStyle=v;')
    expect(script).toContain('if(x.fillStyle==="#010203"&&v!=="#010203")return v;')
    expect(script).toContain('"rgb("+d[0]+","+d[1]+","+d[2]+")"')
    // 变量更新之后才派发：监听方读到的已是新主题
    const applied = script.indexOf('s.textContent=F+c+"}"+b;')
    const dispatched = script.indexOf(`window.dispatchEvent(new Event("${HTML_RENDER_THEME_EVENT}"));`)
    expect(applied).toBeGreaterThan(-1)
    expect(dispatched).toBeGreaterThan(applied)
    expect(dispatched).toBeLessThan(applied + 's.textContent=F+c+"}"+b;'.length + 4)
    expect(HTML_RENDER_THEME_EVENT).toBe('cogent:themechange')
    // 事件名没有出现在别的形态里，页面照这个字面量监听
    expect(script.match(/cogent:themechange/g)).toHaveLength(1)
  })
})

describe('html-render/analyzePageResources', () => {
  it('找出引号里与 url() 里的本地图片（含相对路径），记下 <img src> 的插入点；SVG 片段留在原位', () => {
    const html = `<img src="images/a.png" alt="b.png"><div style="background:url(./c.svg#icon)"></div><img src='C:\\pics\\d.jpg'><img src="/abs/e.webp" usemap="#m"><img src="f.svg#ok">`
    const result = analyzePageResources(html, accept)
    expect(result.images.map((image) => [html.slice(image.start, image.end), image.path])).toEqual([
      ['images/a.png', 'images/a.png'], ['./c.svg', './c.svg'], ['C:\\pics\\d.jpg', 'C:\\pics\\d.jpg'], ['/abs/e.webp', '/abs/e.webp'], ['f.svg', 'f.svg']
    ])
    expect(result.images.map((image) => image.imgAttributeAt)).toEqual([4, undefined, html.indexOf("<img src='C:") + 4, html.indexOf('<img src="/abs') + 4, html.indexOf('<img src="f.svg#ok">') + 4])
    expect(result.unsupported).toEqual([])
  })

  it('可见文字、纯文本属性、注释、样式字符串与只有扩展名的后缀判断都不是引用', () => {
    const html = `<p>see a.png</p><img title="b.png" src="data:image/png;base64,AA"><!-- c.png --><style>/* d.png */ .x::after{content:"e.png"}</style><script>if (name.endsWith(".png")) fetch("data:text/plain,ok")</script><textarea>f.png</textarea>`
    const result = analyzePageResources(html, accept)
    expect(result.images).toEqual([])
    expect(result.unsupported).toEqual([])
  })

  it('脚本字符串里的相对图片也内嵌；data URI 与远端地址不当本地路径', () => {
    const html = `<script>const url = "assets/chart.png"; const logo = \`icons/logo.svg\`; const remote = "https://example.com/x.png";</script>`
    expect(analyzePageResources(html, accept).images.map((image) => image.path)).toEqual(['assets/chart.png', 'icons/logo.svg'])
  })

  it('清单里的图表库脚本给出整段替换跨度；清单外的外部脚本、相邻脚本与模块导入列为不支持', () => {
    const html = `<!doctype html><html><head><script src="${library}"></script><script>var a = 1;</script></head><body><script type="module">import * as ec from 'https://cdn.jsdelivr.net/npm/echarts@6/+esm'; import "./app.js";</script></body></html>`
    const result = analyzePageResources(html, accept)
    expect(result.libraries).toHaveLength(1)
    expect(result.libraries[0].url).toBe(library)
    expect(html.slice(result.libraries[0].start, result.libraries[0].end)).toBe(`<script src="${library}"></script>`)
    expect(result.unsupported).toEqual([
      '外部模块 https://cdn.jsdelivr.net/npm/echarts@6/+esm：请内联脚本，或改用随包图表库',
      '相邻模块 ./app.js：请内联脚本，或改用随包图表库'
    ])
    const outside = analyzePageResources('<script src="https://cdn.example.com/lib.js"></script><script src="./app.js"></script>', accept)
    expect(outside.libraries).toEqual([])
    expect(outside.unsupported).toEqual(['外部脚本 https://cdn.example.com/lib.js：请内联脚本，或改用随包图表库', '相邻脚本 ./app.js：请内联脚本'])
  })

  it('远端样式、@import、嵌入文档与媒体、srcset、未加引号与带查询串的图片地址、网络共享路径都列为不支持', () => {
    const html = [
      '<link rel="stylesheet" href="https://cdn.example.com/a.css">',
      '<link rel="icon" href="data:image/png;base64,AA">',
      '<style>@import "b.css"; .a{background:url(c.woff2)} .b{background:url("https://x.example/d.png")} .c{background:url(\'https://x.example/single.png\')}</style>',
      '<iframe src="x.html"></iframe><video src="x.mp4" poster="p.png"></video>',
      '<img srcset="a.png 1x, b.png 2x">',
      '<img src=c.png><img src="d.png?v=1"><img src="\\\\server\\share\\e.png">'
    ].join('')
    const result = analyzePageResources(html, accept)
    expect(result.images.map((image) => image.path)).toEqual(['p.png'])
    // 标记里的引用按标签顺序在前，样式里的引用在后；都在页面上给出可修改的原因
    expect(result.unsupported).toEqual([
      '样式表 https://cdn.example.com/a.css：请改用 data URI，或去掉这项引用',
      '嵌入文档或媒体 x.html：请改用 data URI，或去掉这项引用',
      '嵌入文档或媒体 x.mp4：请改用 data URI，或去掉这项引用',
      'srcset 不支持：请只用单个 src，本地图片会被内嵌',
      '图片地址 c.png：请改用 data URI，或去掉这项引用',
      '图片地址 d.png?v=1：请改用 data URI，或去掉这项引用',
      '网络共享路径不读取：\\\\server\\share\\e.png',
      '样式引用的资源 c.woff2：请改用 data URI，或去掉这项引用',
      '样式引用的资源 https://x.example/d.png：请改用 data URI，或去掉这项引用',
      '样式引用的资源 https://x.example/single.png：请改用 data URI，或去掉这项引用',
      '样式导入 b.css：请内联 <style>'
    ])
  })

  it('长页面的扫描保持线性可完成', () => {
    const html = '<div>' + 'x'.repeat(400_000) + '</div><img src="a.png">'
    const started = performance.now()
    expect(analyzePageResources(html, accept).images).toHaveLength(1)
    expect(performance.now() - started).toBeLessThan(2_000)
  })
})

describe('html-render/消息桥', () => {
  it('页面 → 宿主：逐字段校验，畸形与越界一律不收', () => {
    expect(readHtmlRenderHeight({ jsonrpc: '2.0', method: 'cogent/size', params: { height: 320.4 } })).toBe(320.4)
    for (const height of [0, -1, NaN, Infinity, '300', null, undefined]) expect(readHtmlRenderHeight({ jsonrpc: '2.0', method: 'cogent/size', params: { height } })).toBeUndefined()
    expect(readHtmlRenderHeight({ jsonrpc: '2.0', method: 'cogent/size' })).toBeUndefined()
    expect(readHtmlRenderHeight('cogent/size')).toBeUndefined()

    expect(readHtmlRenderLinkRequest({ jsonrpc: '2.0', id: 'cogent-link-1', method: 'cogent/openLink', params: { url: 'https://example.com/a?b=1', metaKey: true, ctrlKey: 'yes' } }))
      .toEqual({ id: 'cogent-link-1', url: 'https://example.com/a?b=1', metaKey: true, ctrlKey: false })
    for (const url of ['http:/example.com', 'javascript:alert(1)', 'https://example.com/a b', 'https://example.com/\n', 'file:///etc/passwd', 'https://example.com/' + 'a'.repeat(2048)]) {
      expect(readHtmlRenderLinkRequest({ jsonrpc: '2.0', id: 1, method: 'cogent/openLink', params: { url } })).toBeUndefined()
    }
    expect(readHtmlRenderLinkRequest({ jsonrpc: '2.0', method: 'cogent/openLink', params: { url: 'https://example.com' } })).toBeUndefined()

    expect(readHtmlRenderImageRequest({ jsonrpc: '2.0', method: 'cogent/openImage', params: { image: 3 } })).toBe(3)
    for (const image of [-1, 1.5, '3', 10000, null]) expect(readHtmlRenderImageRequest({ jsonrpc: '2.0', method: 'cogent/openImage', params: { image } })).toBeUndefined()

    expect(isHtmlRenderEscape({ jsonrpc: '2.0', method: 'cogent/escape' })).toBe(true)
    expect(isHtmlRenderEscape({ jsonrpc: '2.0', method: 'cogent/size', params: {} })).toBe(false)
    expect(isHtmlRenderEscape(null)).toBe(false)
  })

  it('宿主 → 页面：主题消息与片段同形，读回时只收清单内的变量并补齐缺省', () => {
    const theme = HTML_RENDER_DEFAULT_THEMES.light
    expect(htmlRenderThemeMessage(theme)).toEqual({ jsonrpc: '2.0', method: 'cogent/theme', params: theme })
    const fragment = htmlRenderThemeFragment(theme)
    expect(fragment.startsWith('#cogent-theme=')).toBe(true)
    expect(readHtmlRenderTheme(JSON.parse(decodeURIComponent(fragment.slice('#cogent-theme='.length))), HTML_RENDER_DEFAULT_THEMES.dark)).toEqual(theme)
    expect(readHtmlRenderTheme({ appearance: 'light', variables: { '--background': 'red; } body{x', '--chart-1': 'blue', '--unknown': 'x' } }, HTML_RENDER_DEFAULT_THEMES.dark))
      .toEqual({ appearance: 'light', variables: { ...HTML_RENDER_DEFAULT_THEMES.light.variables, '--chart-1': 'blue' } })
    expect(readHtmlRenderTheme(undefined, HTML_RENDER_DEFAULT_THEMES.dark)).toEqual(HTML_RENDER_DEFAULT_THEMES.dark)
    expect(readHtmlRenderTheme({ appearance: 'sepia' }, HTML_RENDER_DEFAULT_THEMES.dark)).toEqual(HTML_RENDER_DEFAULT_THEMES.dark)
  })
})

describe('html-render/引用与布局', () => {
  const reference = { version: 1 as const, renderId: '0f0e0d0c-0b0a-0908-0706-050403020100', title: '销量', sha256: 'a'.repeat(64), height: 480 }

  it('引用的边界读法：ID、摘要、版本与高度逐项核，超长测量表不收', () => {
    expect(readHtmlRenderReference(reference)).toEqual(reference)
    expect(readHtmlRenderReference({ ...reference, title: '  ' })).toMatchObject({ title: 'HTML' })
    expect(readHtmlRenderReference({ ...reference, height: 10 })).toMatchObject({ height: 80 })
    expect(readHtmlRenderReference({ ...reference, heights: [[728, 900.4], [320, 300]] })).toMatchObject({ heights: [[320, 300], [728, 900]] })
    expect(readHtmlRenderReference({ ...reference, heights: [[728, 'x']] })).not.toHaveProperty('heights')
    expect(readHtmlRenderReference({ ...reference, heights: [] })).not.toHaveProperty('heights')
    for (const broken of [{ ...reference, version: 2 }, { ...reference, renderId: '../x' }, { ...reference, sha256: 'abc' }, { ...reference, title: 'x'.repeat(201) }, null, [], 'x']) {
      expect(readHtmlRenderReference(broken)).toBeUndefined()
    }
  })

  it('帧高：实时高度优先；没有就用测量初值，提示值更矮时以它为上限；都没有回落提示值', () => {
    const measured = { ...reference, height: 600, heights: [[320, 900], [728, 500], [1144, 400]] as Array<[number, number]> }
    expect(htmlRenderFrameHeight(measured, 400, 1234.2)).toBe(1235)
    expect(htmlRenderFrameHeight(measured, 400, 10)).toBe(80)
    expect(htmlRenderFrameHeight(measured, 400, 1e9)).toBe(20_000)
    expect(htmlRenderFrameHeight(measured, 320, NaN)).toBe(900)
    expect(htmlRenderFrameHeight(measured, 728)).toBe(500)
    expect(htmlRenderFrameHeight(measured, 1144)).toBe(400)
    expect(htmlRenderFrameHeight(measured, 2000)).toBe(400)
    expect(htmlRenderFrameHeight(reference, 400)).toBe(480)
    expect(htmlRenderFrameHeight(reference, 400, 900)).toBe(900)
    expect(measuredHeight([[320, 900], [728, 500]], 500)).toBe(900)
    expect(measuredHeight([[320, 900], [728, 500]], 600)).toBe(900)
  })

  it('另存文件名去掉平台非法字符', () => {
    expect(htmlRenderFileName('  a/b:c*d?"<>|\n 销量 报告  ')).toBe('a b c d 销量 报告.html')
    expect(htmlRenderFileName('😀')).toBe('😀.html')
    expect(htmlRenderFileName('')).toBe('Page.html')
    expect(htmlRenderFileName('x'.repeat(300))).toBe(`${'x'.repeat(120)}.html`)
  })

  it('缺省主题覆盖全部变量，明暗两套键一致', () => {
    for (const appearance of ['light', 'dark'] as const) {
      expect(Object.keys(HTML_RENDER_DEFAULT_THEMES[appearance].variables).sort()).toEqual([...HTML_RENDER_VARIABLES].sort())
    }
    expect(HTML_RENDER_CONTAIN_SCROLL_FRAGMENT).toBe('&cogent-contain-scroll')
    expect(HTML_RENDER_THEME_ELEMENT_ID).toBe('cogent-theme')
  })
})

describe('html-render/展示标记与输入转发', () => {
  it('宿主 → 页面的重量请求：只认父窗口发来的，页面量此刻的内容高度照常上报，没变也报', () => {
    expect(htmlRenderMeasureMessage()).toEqual({ jsonrpc: '2.0', method: 'cogent/measure' })
    // 不在视口里的页面收不到自己的尺寸变化（渲染被节流），块换宽后由宿主请它重量
    expect(HTML_RENDER_BOOTSTRAP_SCRIPT).toContain('if(e.source!==p||!d||d.jsonrpc!=="2.0")return;')
    expect(HTML_RENDER_BOOTSTRAP_SCRIPT).toContain('if(d.method==="cogent/measure"){z(!0);return}')
    expect(HTML_RENDER_BOOTSTRAP_SCRIPT).toContain('if(d.method!=="cogent/theme")return;')
    expect(HTML_RENDER_BOOTSTRAP_SCRIPT).toContain('if(v===h&&!f)return;h=v;post("cogent/size",{height:v});')
    expect(HTML_RENDER_BOOTSTRAP_SCRIPT).not.toMatch(/<\/script|<!--|`|\$\{/)
  })

  it('展示实例的标记跟在主题片段之后（不带动聊天滚动、页面根不铺底色），页面读主题只读到第一个 &', () => {
    expect(htmlRenderDisplayFragment()).toBe('&cogent-contain-scroll&cogent-clear-background')
    expect(HTML_RENDER_CLEAR_BACKGROUND_FRAGMENT).toBe('&cogent-clear-background')
    const url = htmlRenderThemeFragment(HTML_RENDER_DEFAULT_THEMES.dark) + htmlRenderDisplayFragment()
    expect(decodeURIComponent(/[#&]cogent-theme=([^&]*)/.exec(url)![1])).toBe(JSON.stringify(HTML_RENDER_DEFAULT_THEMES.dark))
  })

  it('不铺底色的那份 = 同一份基础样式去掉页面根的底色声明', () => {
    expect(HTML_RENDER_BASE_CSS).toContain(HTML_RENDER_PAGE_BACKGROUND)
    expect(HTML_RENDER_CLEAR_BASE_CSS).toBe(HTML_RENDER_BASE_CSS.replace(HTML_RENDER_PAGE_BACKGROUND, ''))
    expect(HTML_RENDER_CLEAR_BASE_CSS).not.toContain('background:')
    expect(HTML_RENDER_CLEAR_BASE_CSS).toContain('padding:8px')
  })

  it('bootstrap 按标记换掉基础样式；片段里没有主题时也把注入时那一份换掉', () => {
    expect(HTML_RENDER_BOOTSTRAP_SCRIPT).toContain('cogent-clear-background')
    expect(HTML_RENDER_BOOTSTRAP_SCRIPT).toContain('Y=o.replace("background:var(--background);","")')
    expect(HTML_RENDER_BOOTSTRAP_SCRIPT).toContain('b=K?Y:o;')
    expect(HTML_RENDER_BOOTSTRAP_SCRIPT).toContain('if(K&&!A&&s.textContent.slice(-o.length)===o)s.textContent=s.textContent.slice(0,-o.length)+Y;')
    // 基础样式只嵌一遍（每个页面都带着这段脚本），其余断言都引用同一个变量
    expect(HTML_RENDER_BOOTSTRAP_SCRIPT.split(HTML_RENDER_BASE_CSS.slice(0, 60))).toHaveLength(2)
    expect(HTML_RENDER_BOOTSTRAP_SCRIPT).not.toMatch(/<\/script|<!--|`|\$\{/)
  })

  it('滚动意图与输入通知：方向只收 -1 与 1', () => {
    expect(readHtmlRenderScrollIntent({ jsonrpc: '2.0', method: 'cogent/scroll', params: { dy: -1 } })).toBe(-1)
    expect(readHtmlRenderScrollIntent({ jsonrpc: '2.0', method: 'cogent/scroll', params: { dy: 1 } })).toBe(1)
    for (const dy of [0, 2, -2, 0.5, '1', null, NaN]) {
      expect(readHtmlRenderScrollIntent({ jsonrpc: '2.0', method: 'cogent/scroll', params: { dy } })).toBeUndefined()
    }
    expect(readHtmlRenderScrollIntent({ jsonrpc: '2.0', method: 'cogent/scroll' })).toBeUndefined()
    expect(isHtmlRenderInput({ jsonrpc: '2.0', method: 'cogent/input' })).toBe(true)
    expect(isHtmlRenderInput({ jsonrpc: '2.0', method: 'cogent/input', params: { x: 1 } })).toBe(true)
    expect(isHtmlRenderInput({ jsonrpc: '2.0', method: 'cogent/scroll', params: { dy: 1 } })).toBe(false)
    expect(HTML_RENDER_BRIDGE_MESSAGE_UNITS).toBe(32 * 1024)
    expect(HTML_RENDER_HEIGHT_REPORTS_PER_SECOND).toBe(20)
  })

  it('页面侧：帧内的滚轮与翻页键只报方向，可编辑控件与按钮上的按键是页面自己的操作', () => {
    expect(HTML_RENDER_BOOTSTRAP_SCRIPT).toContain('if(e.isTrusted&&!e.ctrlKey&&e.deltaY!==0)post("cogent/scroll",{dy:e.deltaY<0?-1:1})')
    expect(HTML_RENDER_BOOTSTRAP_SCRIPT).toContain('document.addEventListener("pointerdown",function(e){if(e.isTrusted)post("cogent/input")},true)')
    expect(HTML_RENDER_BOOTSTRAP_SCRIPT).toContain('/^(?:INPUT|TEXTAREA|SELECT|BUTTON)$/.test(t.tagName)')
  })
})
