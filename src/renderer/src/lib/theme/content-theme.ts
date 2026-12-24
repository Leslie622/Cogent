/**
 * 聊天消息流与文件预览共用的内容主题挂载，见 docs/技术笔记/呈现与调研/对话内容主题.md。
 * 明暗令牌、用户覆盖变量和标记挂各自容器；Markdown 与源码字体按用途消费，
 * 工具栏、文件树和侧栏不受影响。用户覆盖经独立重要层压过主题附加 CSS。
 * extraCss 限于 .md-body；样式元素按主题 id 共享，最后一个使用者卸载时移除。
 */
import { useEffect, useMemo } from 'react'
import type { CSSProperties } from 'react'
import { compileTokens, extraCssToStyle } from './compile'
import { compileUserOverrides } from './user-overrides'
import { useActiveTheme } from '@/stores/theme'
import { buildUserTokens, useIsDarkMode, useAppearanceStore } from '@/stores/appearance'

/** 主题 id → extraCss <style> 元素的引用计数登记 */
const extraStyles = new Map<string, { el: HTMLStyleElement; refs: number; css: string }>()

/** 取一份 extraCss 样式元素：同 id 复用（就地更新文本），返回释放函数。 */
function acquireExtraCss(id: string, css: string): () => void {
  let entry = extraStyles.get(id)
  if (entry === undefined) {
    const el = document.createElement('style')
    el.setAttribute('data-content-theme', id)
    el.textContent = css
    document.head.append(el)
    entry = { el, refs: 0, css }
    extraStyles.set(id, entry)
  } else if (entry.css !== css) {
    entry.el.textContent = css
    entry.css = css
  }
  entry.refs++
  return () => {
    if (--entry.refs > 0) return
    entry.el.remove()
    extraStyles.delete(id)
  }
}

/** 变量与显式覆盖标记一起挂主题容器；extraCss 的 <style> 由内部 effect 管理。 */
export function useContentTheme(): {
  style: CSSProperties
  'data-content-font': true | undefined
  'data-code-font': true | undefined
  'data-code-size': true | undefined
} {
  const theme = useActiveTheme()
  const isDark = useIsDarkMode()
  /* 套选择：暗色且主题带 dark 套 → 整面换套；未带 = 亮色套直用（未设键
     回落 CSS 基础值，不回落亮面——theme-file.ts 的 dark 套语义）。
     用户覆盖（外观设置的字号/字体档）在套选择之后合并 —— 压过所有主题
     （含内置默认），中英文分别覆盖；"跟随主题"的槽位不写键。三字段分别
     订阅再 memo 组装：对象选择器每次新引用会踩 1.2-8 快照不稳定坑 */
  const codeFontSize = useAppearanceStore((s) => s.codeFontSize)
  const contentFont = useAppearanceStore((s) => s.contentFont)
  const codeFont = useAppearanceStore((s) => s.codeFont)
  const activeTokens = isDark && theme.dark ? theme.dark : theme.tokens
  const overrides = useMemo(
    () => buildUserTokens({ codeFontSize, contentFont, codeFont }),
    [codeFontSize, contentFont, codeFont],
  )
  const vars = useMemo(
    () => ({
      ...compileTokens({ ...activeTokens, ...overrides }),
      ...compileUserOverrides(activeTokens, { codeFontSize, contentFont, codeFont }),
    }),
    [activeTokens, overrides, codeFontSize, contentFont, codeFont],
  )

  const { id, extraCss } = theme
  useEffect(() => {
    const extra = extraCssToStyle(id, extraCss ?? '')
    if (!extra) return
    return acquireExtraCss(id, extra)
  }, [id, extraCss])

  return useMemo(() => ({
    style: vars,
    'data-content-font': contentFont.latin !== 'theme' || contentFont.cjk !== 'theme' ? true : undefined,
    'data-code-font': codeFont.latin !== 'theme' || codeFont.cjk !== 'theme' ? true : undefined,
    'data-code-size': codeFontSize !== null ? true : undefined,
  }), [vars, contentFont, codeFont, codeFontSize])
}
