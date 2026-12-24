/** DOCX 样式清洗：Shadow DOM 之外再拦住 CSS 能自己发起的请求（@import、非 data: 的 url()），含转义写法。 */
import { describe, expect, it } from 'vitest'
import { decodeCssIdentifiers, sanitizeDocxStyleText } from '@/features/files/visual/office/docx-style-guard'

describe('DOCX 样式清洗', () => {
  it('标识符转义按 CSS 规范解码，字符串与注释内部保持原样', () => {
    expect(decodeCssIdentifiers('background: u\\72 l(https://x/p.png)')).toBe('background: url(https://x/p.png)')
    expect(decodeCssIdentifiers('\\40 import "https://x/a.css";')).toBe('@import "https://x/a.css";')
    expect(decodeCssIdentifiers('content: "\\2014 \\9"')).toBe('content: "\\2014 \\9"')
    expect(decodeCssIdentifiers('content: "a\\" b"')).toBe('content: "a\\" b"')
    expect(decodeCssIdentifiers('content: "line\\\ncont"')).toBe('content: "line\\\ncont"')
    expect(decodeCssIdentifiers('/* u\\72 l( */ a: b')).toBe('/* u\\72 l( */ a: b')
    expect(decodeCssIdentifiers('a\\')).toBe('a\\')
  })

  it('@import 整段移除，非 data: 的 url() 置为 none，data: 字体与图片保留并统一加引号', () => {
    expect(sanitizeDocxStyleText('@import "https://x/a.css";@import url(https://x/b.css) screen;')).toBe('')
    expect(sanitizeDocxStyleText('text-align: left} @import url("https://x/a.css"); body {')).toBe('text-align: left}  body {')
    expect(sanitizeDocxStyleText('p { background: url(https://x/p.png) }')).toBe('p { background: none }')
    expect(sanitizeDocxStyleText('p { background: u\\72 l(https://x/p.png) }')).toBe('p { background: none }')
    expect(sanitizeDocxStyleText('p { background: URL( "HTTPS://x/p.png" ) }')).toBe('p { background: none }')
    expect(sanitizeDocxStyleText('p { background: url(file:///C:/private.png) }')).toBe('p { background: none }')
    expect(sanitizeDocxStyleText('p { background: url(blob:https://x/1) }')).toBe('p { background: none }')
    expect(sanitizeDocxStyleText("@font-face { src: url('data:font/woff2;base64,AAAA') }")).toBe('@font-face { src: url("data:font/woff2;base64,AAAA") }')
    expect(sanitizeDocxStyleText('.x { --bullet: url(data:image/png;base64,iVBOR) }')).toBe('.x { --bullet: url("data:image/png;base64,iVBOR") }')
    expect(sanitizeDocxStyleText('.x { color: red; content: "\\9" }')).toBe('.x { color: red; content: "\\9" }')
  })
})
