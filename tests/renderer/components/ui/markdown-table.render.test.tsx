/** 表格不限高（2026-12-10 用户反馈：不要垂直滚动条）。
 * Streamdown 默认 tableMaxHeight=300 会给表格滚动容器加 inline max-height 与
 * overflow-y-auto 内滚；Markdown 传 0 关掉 —— 长表格随消息流整体展开，只保留
 * 横向滚动。静态与流式两种模式都钉住，防依赖升级或误删 prop 后静默回退。 */
import { render } from '@testing-library/react'
import { describe, expect, it } from 'vitest'
import { Markdown } from '@/components/agent/markdown'

const tableScroll = (): HTMLElement => {
  const scroll = document.querySelector<HTMLElement>("[data-streamdown='table-wrapper'] > div:last-child")
  expect(scroll).not.toBeNull()
  return scroll!
}

const expectUnlimited = (scroll: HTMLElement) => {
  expect(scroll.style.maxHeight).toBe('')
}

describe('表格不限高', () => {
  it('静态历史与流式均无 inline max-height，长表随消息流展开', () => {
    const rows = Array.from({ length: 30 }, (_, i) => `| ${i} | 第 ${i} 行 |`).join('\n')
    const content = `| 序号 | 内容 |\n| --- | --- |\n${rows}`
    const view = render(<Markdown content={content} />)
    expectUnlimited(tableScroll())
    view.rerender(<Markdown content={content} streaming />)
    expectUnlimited(tableScroll())
    view.unmount()
  })
})
