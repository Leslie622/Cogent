/** 代码块不限高（同步 zcode 聊天代码块，见 markdown.tsx 头注 ⑤）。
 * Streamdown 默认 codeBlockMaxHeight=400 会给 code-block-body 加 inline max-height
 * 与 overflow-y-auto 内滚；Markdown 传 0 关掉 —— 长块随消息流整体展开，只保留横向
 * overflow-x-auto。静态历史与流式两种模式都钉住，防依赖升级或误删 prop 后静默回退。 */
import { render } from '@testing-library/react'
import { describe, expect, it } from 'vitest'
import { Markdown } from '@/components/agent/markdown'

const codeBlockBody = (): HTMLElement => {
  const body = document.querySelector<HTMLElement>("[data-streamdown='code-block-body']")
  expect(body).not.toBeNull()
  return body!
}

const expectUnlimited = (body: HTMLElement) => {
  expect(body.style.maxHeight).toBe('')
  expect(body).not.toHaveClass('overflow-y-auto')
  expect(body).toHaveClass('overflow-x-auto')
}

describe('代码块不限高', () => {
  it('静态历史与流式均无 inline max-height、无纵向内滚，横向滚动保留', () => {
    const content = '```ts\n' + Array.from({ length: 60 }, (_, i) => `const line${i} = ${i}`).join('\n') + '\n```'
    const view = render(<Markdown content={content} />)
    expectUnlimited(codeBlockBody())
    view.rerender(<Markdown content={content} streaming />)
    expectUnlimited(codeBlockBody())
    view.unmount()
  })
})
