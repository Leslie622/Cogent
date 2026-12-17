/** 对话内 HTML 可视化的共享词法与布局约束：移植自 T3 的线性扫描，用 T3 的反例钉住语义。 */
import { describe, expect, it } from 'vitest'
import { blankNonMarkup, blankRawTextBodies, decodeHtmlAttribute, readAttributes, resourceScanText, startTags } from '../../../src/shared/html-render/markup'
import { findRootFullHeight, findViewportHeightUnit } from '../../../src/shared/html-render/viewport-units'

describe('html-render/blankNonMarkup', () => {
  it('注释、raw-text、plaintext 与 template 内容抹成等长空白，偏移不动', () => {
    const html = '<p>a</p><!-- <head> --><script>const x = "<head>"</script><style>.a{}</style><template><div><head></div></template><textarea><head></textarea><plaintext><head>'
    const scan = blankNonMarkup(html)
    expect(scan).toHaveLength(html.length)
    expect(scan).toBe('<p>a</p>' + ' '.repeat(html.length - 8))
  })

  it('保留起始标签的变体只抹 raw-text 正文', () => {
    const html = '<script src="a.js">const x = "<img src=\\"b.png\\">"</script><style media="screen">.a{}</style><textarea>t</textarea><template><img src="c.png"></template><p>text</p>'
    const scan = blankRawTextBodies(html)
    expect(scan).toHaveLength(html.length)
    expect(scan).toContain('<script src="a.js">')
    expect(scan).toContain('<style media="screen">')
    expect(scan).not.toContain('b.png')
    expect(scan).not.toContain('c.png')
    expect(scan).not.toContain('.a{}')
    expect(scan).toContain('<p>text</p>')
    expect([...startTags(scan)].map((tag) => tag.name)).toEqual(['script', 'style', 'textarea', 'p'])
  })

  it('未闭合的注释与脚本消费到文件末尾', () => {
    const html = '<p>a</p><!-- <head>' + '<div>x</div>'
    expect(blankNonMarkup(html)).not.toContain('<head>')
    expect(blankNonMarkup(html)).not.toContain('<div>')
    expect(blankNonMarkup('<script>var a = 1;<head>')).not.toContain('<head>')
  })
})

describe('html-render/readAttributes', () => {
  it('给出每个属性的值、引号与偏移，重复属性都保留', () => {
    const body = ' src="a.png" data-n=1 alt="it\'s" hidden value="x > y"'
    const attributes = readAttributes(body)
    expect(attributes.map((attribute) => [attribute.name, attribute.value, attribute.quoted])).toEqual([
      ['src', 'a.png', true], ['data-n', '1', false], ['alt', "it's", true], ['hidden', undefined, false], ['value', 'x > y', true]
    ])
    for (const attribute of attributes) {
      if (attribute.valueAt !== undefined) expect(body.slice(attribute.valueAt, attribute.valueAt + attribute.value!.length)).toBe(attribute.value)
    }
  })

  it('畸形输入不停在同一位置；`=` 之后照 HTML 分词取值', () => {
    expect(readAttributes('')).toEqual([])
    expect(readAttributes(' =')).toEqual([])
    expect(readAttributes('a=="b')).toEqual([{ name: 'a', value: '="b', quoted: false, at: 0, length: 5, valueAt: 2 }])
  })
})

describe('html-render/startTags', () => {
  it('只产出起始标签，引号里的 > 不算标签结束', () => {
    const tags = [...startTags(blankRawTextBodies('<style media="(width > 400px)">main{}</style><IMG class="a" SRC="b.png"></div><!-- <img src="c.png"> -->'))]
    expect(tags.map((tag) => [tag.name, tag.index])).toEqual([['style', 0], ['img', 45]])
    expect(tags[1].attributes.map((attribute) => [attribute.name, attribute.value])).toEqual([['class', 'a'], ['src', 'b.png']])
  })
})

describe('html-render/resourceScanText', () => {
  it('可见文字、纯文本属性、注释与样式字符串里的路径只是文字', () => {
    const html = '<p title="t.png">x.png</p><img alt="a.png" src="b.png"><!-- c.png --><style>/* url(d.png) */ .x::after{content:"e.png"} .y{background:url(f.png)}</style><div style="background:url(g.png);--a:\'h.png\'">i.png</div><script>const u = "j.png"; const ext = ".png";</script><textarea>k.png</textarea>'
    const text = resourceScanText(html)
    expect(text).toHaveLength(html.length)
    for (const gone of ['t.png', 'x.png', 'a.png', 'c.png', 'd.png', 'e.png', 'h.png', 'i.png', 'k.png']) expect(text).not.toContain(gone)
    for (const kept of ['b.png', 'f.png', 'g.png', 'j.png', '".png"']) expect(text).toContain(kept)
  })
})

describe('html-render/decodeHtmlAttribute', () => {
  it('数字引用全解码，C1 控制符按 HTML 规则替换，非法码点变替换符', () => {
    expect(decodeHtmlAttribute('&#104;&#x65;&#105;ght&#58;100vh', true)).toBe('height:100vh')
    expect(decodeHtmlAttribute('a&#150;b', true)).toBe('a–b')
    expect(decodeHtmlAttribute('a&#0;b&#x110000;b&#xD800;b', true)).toBe('a�b�b�b')
  })
  it('命名引用只认 ASCII 值：属性模式下旧名不带分号也解码，后面跟等号时不解码', () => {
    expect(decodeHtmlAttribute('&quot;&apos;&sol;&amp;&lt;&#92;', true)).toBe('"\'/&<\\')
    expect(decodeHtmlAttribute('&quot;&#39;&amp', true)).toBe('"\'&')
    expect(decodeHtmlAttribute('a=1&ampb=2', true)).toBe('a=1&ampb=2')
    expect(decodeHtmlAttribute('&copy;&nbsp;&amp', false)).toBe('&copy;&nbsp;&amp')
    expect(decodeHtmlAttribute('&LT;&GT;&QUOT;', true)).toBe('<>"')
  })
})

describe('html-render/视口高度单位', () => {
  // 反例取自 T3 HtmlRender.test.ts「rejects viewport height units」
  it.each([
    '<style>main{min-height:100vh}</style>',
    '<style media=screen>main{height: calc(100dvh - 2rem)}',
    '<style media="(width > 400px)">main{height:100vh}</style>',
    "<div style='top:.5svh'></div>",
    '<div style=height:100vh></div>',
    '<style>main{min-height:100vmax}</style>',
    "<div style='height:calc(100dvmax - 1rem)'></div>",
    '<style>main{block-size:100vb}</style>',
    "<div style='margin-top:-50vh'></div>",
    "<style-guide style='height:100vh'><p>hi</p></style-guide>",
    '<script>box.innerHTML = "<div style=\'height:100vh\'></div>";</script>',
    '<script type="text/plain" style="display:block;height:100vh">example</script>',
    '<div title=it\'s style="height:100vh">hi</div>',
    '<div data-x=foo="bar style="height:100vh">hi</div>',
    "<main style='min-height:+100vh'></main>",
    "<main style='min-height:1e2vh'></main>",
    '<style>main{min-height:1e+2vh}</style>',
    '<style>p::after{content:"\\\\"}main{height:100vh}</style>',
    "<style>/* don't */main{height:100vh}/* it's */</style>",
    '<style>main{height:/* full */100vh}</style>',
    '<style>p{font:14px/3vh sans-serif}</style>',
    '<main style="height:/* full */100vh">x</main>',
    '<style>main{background:url(https://example.com/*);height:100vh}</style>',
    "<style>.x\\'y{height:100vh;--label:'ok'}</style>",
    '<main style="--a:&quot;\'&quot;;height:100vh;--b:&quot;\'&quot;">x</main>',
    '<script>document.write("<style>" + \'main{height:100vh}\' + "</style>");</script>',
    '<main style="height:&#49;00vh">x</main>',
    '<body style="min-height: 50lvh">',
    // 模板内容克隆进文档后照样生效
    '<template><div style="height:100vh"></div></template>'
  ])('拒绝 %s', (page) => {
    expect(findViewportHeightUnit(page)).toBeDefined()
  })

  it.each([
    '<style>main{width:100vw;height:320px}</style><img src="data:image/png;base64,AB1vh+2vh/3vhC"><div style="background:url(&quot;data:image/png;base64,AB1vh+2vh/3vhC&quot;)"></div>',
    '<style>.h-100vmax,.min-h-100vb,.h\\+100vh,.h\\/100vh{height:200px}</style><main class="h-100vmax">hi</main>',
    '<p>Avoid 100vh here.</p><!-- <div style="height:100vh"></div> --><script>const unit = \'100vh\';</script>',
    '<!doctype html><html><body><style-guide><p>Avoid 100vh here.</p></style-guide></body></html>',
    '<style-guide title="Example style=\'height:100vh\'">ok</style-guide>',
    '<script>const markup = \'<!-- <div style="height:100vh"></div> -->\';</script>',
    '<style>p::after{content:"\\"100vh\\""}</style><p>Unit: </p>'
  ])('放行 %s', (page) => {
    expect(findViewportHeightUnit(page)).toBeUndefined()
  })

  it('长样式表保持线性可完成', () => {
    expect(findViewportHeightUnit(`<style>${'1'.repeat(200_000)}vx</style>`)).toBeUndefined()
  })
})

describe('html-render/根节点 height:100%', () => {
  it.each([
    '<style>body{height:100%}</style>',
    '<style>html, body { height : 100% }</style>',
    '<style>@media (min-width:400px){:root{block-size:100%}}</style>',
    '<style>/* c */ html{ /* x */ height:100%; color:red }</style>',
    '<body style="margin:0;height:100%">',
    '<html style="block-size: 100.00%">'
  ])('拒绝 %s', (page) => {
    expect(findRootFullHeight(page)).toBeDefined()
  })

  it.each([
    '<style>main{height:100%}</style>',
    '<style>.card{height:100%}</style>',
    '<style>body{min-height:100%}</style>',
    '<style>html:not(.x){height:100%}</style>',
    '<style>body{height:100vh}</style>',
    '<div style="height:100%"></div>',
    '<!-- <style>body{height:100%}</style> -->'
  ])('不归它管或不生效：%s', (page) => {
    expect(findRootFullHeight(page)).toBeUndefined()
  })

  it('模板里的根节点规则克隆后照样生效，照样拒绝', () => {
    expect(findRootFullHeight('<template><style>body{height:100%}</style></template>')).toBeDefined()
  })
})
