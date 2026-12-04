/** 执行安装后的代码插件，回归单例 WASM、语言别名、双主题、缓存和流式续接。 */
import { describe, expect, it, vi } from 'vitest'
import { createCodePlugin, type HighlightOptions, type HighlightResult } from '@streamdown/code'

const themes: HighlightOptions['themes'] = ['github-light', 'github-dark']
const plugin = createCodePlugin()
const highlight = (code: string, language: string, isIncomplete = false): Promise<HighlightResult> => new Promise(resolve => {
  const cached = plugin.highlight({ code, language: language as HighlightOptions['language'], themes, isIncomplete }, resolve)
  if (cached !== null) resolve(cached)
})
const text = (result: HighlightResult) => result.tokens.map(row => row.map(token => token.content).join('')).join('\n')

describe('Markdown 高亮依赖补丁', () => {
  it('多种语言和别名保持 Unicode、双主题 token 以及已完成结果缓存', async () => {
    const samples = [['ts', 'const 中文 = "高亮"'], ['python', 'def value():\n    return "中文"'], ['rs', 'fn main() { println!("你好"); }']] as const
    const results = await Promise.all(samples.map(([language, code]) => highlight(code, language)))
    results.forEach((result, index) => {
      expect(text(result)).toBe(samples[index][1])
      expect(result.tokens.flat().some(token => token.htmlStyle !== undefined && 'color' in token.htmlStyle && '--shiki-dark' in token.htmlStyle)).toBe(true)
    })
    expect(plugin.highlight({ code: samples[0][1], language: 'typescript', themes })).toBe(results[0])
    expect(text(await highlight('未识别 <code>', 'unknownlang-xyz'))).toBe('未识别 <code>')
  })

  it('加载二十余种语言不会创建成组高亮器', async () => {
    const warning = vi.spyOn(console, 'warn')
    try {
      const languages = ['ts', 'tsx', 'python', 'rust', 'go', 'sql', 'bash', 'json', 'yaml', 'css', 'html', 'diff', 'java', 'cpp', 'csharp', 'php', 'ruby', 'swift', 'kotlin', 'powershell', 'toml', 'xml']
      await Promise.all(languages.map(language => highlight('value = 1', language)))
      expect(warning.mock.calls.some(args => String(args[0]).includes('instances have been created'))).toBe(false)
    } finally { warning.mockRestore() }
  })

  it('增量追加保留跨行语法状态，与最终闭合块的高亮一致', async () => {
    const prefix = 'const 文本 = `第一行\n'
    await highlight(prefix, 'ts', true)
    const code = prefix + '第二行`\nconsole.log(文本)'
    const streamed = await highlight(code, 'ts', true)
    const final = await highlight(code, 'ts')
    expect(streamed.tokens).toEqual(final.tokens)
    expect(text(final)).toBe(code)
  })
})
