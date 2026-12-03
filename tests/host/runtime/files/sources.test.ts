/** Host 与 renderer 共用 Markdown 目的地址规则；只有实际出现的链接/图片提供精确来源。 */
import { expect, it } from 'vitest'
import { messageFileTargets } from '../../../../src/host/runtime/files/sources'

const windows = { cwd: 'C:\\work', platform: 'win32' }
it('Windows 原文、尖括号、title、括号和百分号按相同规则只解释一次', () => {
  for (const markdown of [String.raw`[文件](C:\reports\draft.docx)`, String.raw`[文件](<C:\reports\draft.docx> "标题")`]) {
    expect(messageFileTargets(markdown, windows)).toEqual(['C:\\reports\\draft.docx'])
  }
  expect(messageFileTargets('[嵌套](./report(v2).md) ![图](./a%2520b.png)', windows)).toEqual(['C:\\work\\report(v2).md', 'C:\\work\\a%20b.png'])
  expect(messageFileTargets(String.raw`[定位](./a.md#L2C3) [转义](./a\(1\).md)`, windows)).toEqual(['C:\\work\\a.md', 'C:\\work\\a(1).md'])
})
it('只取被使用的引用定义；重复定义沿用 CommonMark 首项', () => {
  const markdown = '[报告][USED]\n\n![图][pic]\n\n[used]: ./first.md\n[used]: ./second.md\n[pic]: ./image.png\n[unused]: ./hidden.md'
  expect(messageFileTargets(markdown, windows)).toEqual(['C:\\work\\first.md', 'C:\\work\\image.png'])
})
it('代码、HTML、裸文本、未闭合链接、网页与脚本都不能生成本地来源', () => {
  const markdown = '```md\n[代码](./fenced.md)\n```\n\n`[代码](./inline.md)`\n\n<div><a href="./html.md">html</a></div>\n\nC:/loose.md\n\n[网页](https://example.test/file.md) [网络](//example.test/a) [脚本](javascript:alert)\n\n[未闭合](./partial.md'
  expect(messageFileTargets(markdown, windows)).toEqual([])
})
it('异平台绝对路径不转授权；相对路径按消息原始 cwd 解析', () => {
  expect(messageFileTargets('[文件](/tmp/result.md)', windows)).toEqual([])
  expect(messageFileTargets('[文件](C:/result.md)', { cwd: '/project', platform: 'linux' })).toEqual([])
  expect(messageFileTargets('[文件](../result.md)', { cwd: '/project/docs', platform: 'linux' })).toEqual(['/project/result.md'])
})
