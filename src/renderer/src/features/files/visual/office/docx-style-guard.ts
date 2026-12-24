/**
 * docx-preview 把文档属性（对齐、主题色、字体名、编号文本）原样拼进 CSS 字符串，`}` 可逃出选择器；
 * Shadow DOM 已让逃逸规则只能命中树内节点，这里只负责拦住 CSS 仍能从树内发起的网络请求：
 * `@import` 与非 `data:` 的 `url()`。`u\72 l(` 这类转义写法在 CSS 里与 `url(` 同义，先按规范解码标识符转义再匹配。
 */
const CSS_IMPORT = /@import\b(?:\/\*[\s\S]*?\*\/|[^;])*;?/gi
const CSS_URL = /url\(\s*(?:"((?:[^"\\]|\\.)*)"|'((?:[^'\\]|\\.)*)'|([^)]*))\s*\)/gi
const HEX_ESCAPE = /^\\([0-9a-f]{1,6})(?:\r\n|[ \n\r\t\f])?/i

/** 只解码字符串与注释之外的转义；字符串内部（如编号的 `"\9"`）保持原样交给 CSSOM。 */
export function decodeCssIdentifiers(css: string): string {
  let out = '', index = 0
  while (index < css.length) {
    const char = css.charAt(index)
    if (char === '/' && css[index + 1] === '*') { const end = css.indexOf('*/', index + 2); out += css.slice(index, end < 0 ? css.length : end + 2); index = end < 0 ? css.length : end + 2; continue }
    if (char === '"' || char === "'") {
      let cursor = index + 1
      while (cursor < css.length && css[cursor] !== char) { if (css[cursor] === '\\' && css[cursor + 1] === '\n') { cursor += 2; continue } cursor += css[cursor] === '\\' ? 2 : 1 }
      out += css.slice(index, Math.min(cursor + 1, css.length)); index = Math.min(cursor + 1, css.length); continue
    }
    if (char === '\\') {
      const hex = HEX_ESCAPE.exec(css.slice(index, index + 8))
      if (hex !== null) { out += String.fromCodePoint(Number.parseInt(hex[1], 16)); index += hex[0].length; continue }
      const escaped = css.charAt(index + 1)
      if (escaped !== '' && escaped !== '\n') { out += escaped; index += 2; continue }
    }
    out += char; index += 1
  }
  return out
}

export function sanitizeDocxStyleText(css: string): string {
  return decodeCssIdentifiers(css).replace(CSS_IMPORT, '').replace(CSS_URL, (_match, double: string | undefined, single: string | undefined, bare: string | undefined) => {
    const value = (double ?? single ?? bare ?? '').trim()
    return /^data:/i.test(value) ? `url("${value}")` : 'none'
  })
}

/** 对已渲染进 Shadow DOM 的全部 `<style>` 原地清洗；返回被改写的样式元素数。 */
export function sanitizeDocxStyles(root: ShadowRoot): number {
  let changed = 0
  for (const style of root.querySelectorAll('style')) {
    const text = style.textContent
    const clean = sanitizeDocxStyleText(text)
    if (clean !== text) { style.textContent = clean; changed += 1 }
  }
  return changed
}
