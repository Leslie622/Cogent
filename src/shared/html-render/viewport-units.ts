/**
 * 视口高度单位检查（对话内 HTML 可视化）：`vh/svh/dvh/lvh/vb/vmax` 与根节点 `height:100%` 一律硬拒绝。
 *
 * 移植自 T3 Code 固定提交 33035c322f3 `apps/server/src/htmlRender/HtmlRender.ts:116–184`（MIT，
 * 归因见 licenses/html-render/来源说明.md）。可视化块的高度跟着页面走；页面若跟着块的高度走，
 * 就会一级级把块撑到上限，所以这是布局约束而不是风格建议。扫描覆盖样式表、style 属性与脚本里
 * 拼出的样式（脚本不是标记，它写出的样式块或属性照样生效），整段跳过注释。
 * 扫描发现不了所有 JS 运行时造出的样式：动态反馈仍靠限高与收敛控制兜底。
 */
import { TAG_BODY, blankNonMarkup, decodeHtmlAttribute, groupMatches, startTags } from './markup'

// 每个未闭合的注释、标签或引号都消费到文件末尾，保证各模式线性。
const HTML_CSS_SOURCE = new RegExp(
  String.raw`<!--(?:-?>|[\s\S]*?(?:--!?>|$))|<script(?=[\s/>])(${TAG_BODY})(?:>|$)([\s\S]*?)(?:<\/script\s*>|$)|<style(?=[\s/>])${TAG_BODY}(?:>|$)([\s\S]*?)(?:<\/style\s*>|$)|<[a-z](${TAG_BODY})`,
  'gi'
)
// 标签内跳过其他属性的引号值（如提到 style= 的 title）；引号只在 `=` 之后才算开值，
// 无引号值（it's、a="b）到空白为止。
const TAG_STYLE =
  /\sstyle\s*=\s*(?:"([^"]*)(?:"|$)|'([^']*)(?:'|$)|([^\s>]+))|=\s*(?:"[^"]*(?:"|$)|'[^']*(?:'|$)|[^\s>]*)/gi
// 脚本不是标记：它写出的任何样式块或属性都算。
const SCRIPT_STYLE =
  /<!--[\s\S]*?(?:-->|$)|<style(?=[\s/>])[^>]*(?:>|$)([\s\S]*?)(?:<\/style\s*>|$)|\sstyle\s*=\s*(?:"([^"]*)(?:"|$)|'([^']*)(?:'|$)|([^\s>]+))/gi
// vb 与 vmax 同样跟随块高度；vmin 不跟随（块宽度封顶）。
const VIEWPORT_HEIGHT_LENGTH = String.raw`[+-]?(?:\d+(?:\.\d+)?|\.\d+)(?:e[+-]?\d+)?[sld]?v(?:h|b|max)(?![\w-])`
// 前置排除跳过 base64 串（内嵌图片里碰巧出现的 1vh）与标识符（.h-100vmax、.h\+100vh）；带符号与科学计数仍算。
const VIEWPORT_HEIGHT_UNIT = new RegExp(String.raw`(?<![\w.+/\\-])${VIEWPORT_HEIGHT_LENGTH}`, 'i')
// CSS 里整段跳过注释、字符串（与 CSS 一致，换行即结束）与无引号 url() 体，长度才能跟在 `/` 之后（*/100vh、14px/3vh）。
// 转义最先消费并带完它的标识符（.h\/100vh）：转义之后引号或 /* 都是普通文字。
const CSS_VIEWPORT_HEIGHT_UNIT = new RegExp(
  String.raw`\\[\s\S][\w-]*|url\((?!\s*["'])[^)]*\)?|\/\*[\s\S]*?(?:\*\/|$)|"(?:\\(?:\r\n|[\s\S])|[^"\\\r\n\f])*"?|'(?:\\(?:\r\n|[\s\S])|[^'\\\r\n\f])*'?|((?<![\w.+\\-])${VIEWPORT_HEIGHT_LENGTH})`,
  'gi'
)

function findInCss(css: string): string | undefined {
  for (const [, found] of groupMatches(css, CSS_VIEWPORT_HEIGHT_UNIT)) if (found !== undefined) return found
  return undefined
}

/** style 属性是 CSS，前提是先把字符引用解码。 */
function findInStyleAttributes(tagBody: string): string | undefined {
  for (const [, ...values] of groupMatches(tagBody, TAG_STYLE)) {
    for (const css of values) {
      if (css === undefined) continue
      const found = findInCss(decodeHtmlAttribute(css, true))
      if (found !== undefined) return found
    }
  }
  return undefined
}

/** 脚本有自己的引号，它写出的内容不按 CSS 字符串解析。 */
function findInScript(script: string): string | undefined {
  for (const [, ...captures] of groupMatches(script, SCRIPT_STYLE)) {
    for (const css of captures) {
      if (css === undefined) continue
      const found = VIEWPORT_HEIGHT_UNIT.exec(css)?.[0]
      if (found !== undefined) return found
    }
  }
  return undefined
}

/** 页面里第一处视口高度单位（如 `100vh`）；没有则 undefined。 */
export function findViewportHeightUnit(html: string): string | undefined {
  for (const [, scriptTag, script, sheet, tag] of groupMatches(html, HTML_CSS_SOURCE)) {
    const found = script !== undefined
      ? (findInStyleAttributes(scriptTag ?? '') ?? findInScript(script))
      : tag !== undefined
        ? findInStyleAttributes(tag)
        : findInCss(sheet ?? '')
    if (found !== undefined) return found
  }
  return undefined
}

// 根节点规则：选择器列表只由 html / body / :root 组成；嵌套规则（@media 内）以 `{` 开头同样命中。
const ROOT_RULE = /(^|[{}])\s*((?:html|body|:root)(?:\s*,\s*(?:html|body|:root))*)\s*\{([^{}]*)\}/gi
const CSS_COMMENT = /\/\*[\s\S]*?(?:\*\/|$)/g
const ROOT_FULL_HEIGHT = /(?:^|[;{])\s*(?:height|block-size)\s*:\s*100(?:\.0+)?\s*%/i

/** 根节点（html / body / :root）的 height:100%：与视口单位同一个反馈环，但视口单位扫描看不到它。 */
export function findRootFullHeight(html: string): string | undefined {
  const scan = blankNonMarkup(html)
  for (const [, , , sheet] of groupMatches(html, HTML_CSS_SOURCE)) {
    if (sheet === undefined) continue
    const css = sheet.replace(CSS_COMMENT, (comment) => ' '.repeat(comment.length))
    for (const [, , selector, declarations] of groupMatches(css, ROOT_RULE)) {
      if (declarations !== undefined && ROOT_FULL_HEIGHT.test(declarations)) return `${selector}{height:100%}`
    }
  }
  for (const tag of startTags(scan)) {
    if (tag.name !== 'html' && tag.name !== 'body') continue
    const style = tag.attributes.find((attribute) => attribute.name === 'style')?.value
    if (style !== undefined && ROOT_FULL_HEIGHT.test(decodeHtmlAttribute(style, true).replace(CSS_COMMENT, ''))) return `${tag.name}[style]{height:100%}`
  }
  return undefined
}
