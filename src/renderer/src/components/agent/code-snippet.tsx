/** 复用 @pierre/diffs 的共享 Shiki 高亮器渲染只读代码片段，零 dangerouslySetInnerHTML。 */
import { useEffect, useState } from 'react'
import { getFiletypeFromFileName, getSharedHighlighter, type SupportedLanguages, type ThemedToken } from '@pierre/diffs'
import { useIsDarkMode } from '@/stores/appearance'
import { cn } from 'cn'

function inferLanguage(filename: string, isMarkdown: boolean): SupportedLanguages {
  if (/\.svg$/i.test(filename)) return 'xml'
  const detected = getFiletypeFromFileName(filename)
  if (detected !== 'text') return detected
  return isMarkdown ? 'markdown' : 'text'
}

export function CodeSnippet({ code, filename, markdown = false, className }: {
  code: string
  filename: string
  markdown?: boolean
  className?: string
}) {
  const dark = useIsDarkMode()
  const theme = dark ? 'pierre-dark' : 'pierre-light'
  const lang = inferLanguage(filename, markdown)
  const [tokens, setTokens] = useState<ThemedToken[][] | null>(null)

  useEffect(() => {
    setTokens(null)
    if (lang === 'text' || code.length === 0 || code.length > 32_000) return
    let alive = true
    void getSharedHighlighter({ themes: ['pierre-light', 'pierre-dark'], langs: [lang], preferredHighlighter: 'shiki-wasm' })
      .then(highlighter => {
        if (!alive) return
        const result = highlighter.codeToTokens(code, { lang, theme })
        setTokens(result.tokens)
      })
      .catch(() => { /* 未知语言或加载失败保留等宽原文。 */ })
    return () => { alive = false }
  }, [code, lang, theme])

  return (
    <pre className={cn(
      'max-h-56 overflow-auto rounded-md border bg-muted/40 px-2.5 py-2 font-mono text-xs leading-relaxed whitespace-pre-wrap break-words',
      className
    )}>
      <code>
        {tokens === null ? code : tokens.map((line, index) => (
          <div key={index} className="min-h-[1.25em]">
            {line.length === 0 ? '\n' : line.map((token, tokenIndex) => (
              <span key={tokenIndex} style={token.color ? { color: token.color } : undefined}>
                {token.content}
              </span>
            ))}
          </div>
        ))}
      </code>
    </pre>
  )
}
