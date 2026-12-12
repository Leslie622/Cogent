/** 可视化页面最近上报的内容高度（对话内 HTML 可视化）：按宽度记、最近使用的留下、条数有上限。 */
import { describe, expect, it } from 'vitest'
import { recalledHtmlRenderHeight, rememberHtmlRenderHeight } from '@/lib/html-render/heights'

const key = (index: number): string => `00000000-0000-0000-0000-${String(index).padStart(12, '0')}`

describe('html-render 高度记忆', () => {
  it('没记过返回 undefined；记过按宽度取回', () => {
    expect(recalledHtmlRenderHeight(key(1), 728)).toBeUndefined()
    rememberHtmlRenderHeight(key(1), 728, 612)
    expect(recalledHtmlRenderHeight(key(1), 728)).toBe(612)
    expect(recalledHtmlRenderHeight(key(2), 728)).toBeUndefined()
  })

  it('只认同一个宽度（±1px）：别的宽度下的高度不是答案，交给引用自带的测量；同宽度后报的覆盖先报的', () => {
    rememberHtmlRenderHeight(key(3), 728, 600)
    rememberHtmlRenderHeight(key(3), 1144, 500)
    expect(recalledHtmlRenderHeight(key(3), 728)).toBe(600)
    expect(recalledHtmlRenderHeight(key(3), 729)).toBe(600)
    // 窗口改宽后（768）：728 下排出来的高度不作数
    expect(recalledHtmlRenderHeight(key(3), 768)).toBeUndefined()
    expect(recalledHtmlRenderHeight(key(3), 1000)).toBeUndefined()
    rememberHtmlRenderHeight(key(3), 728, 640)
    expect(recalledHtmlRenderHeight(key(3), 728)).toBe(640)
    // 一个页面最多记 6 个宽度，最旧的那档让位
    for (const width of [320, 375, 430, 520, 640, 860]) rememberHtmlRenderHeight(key(3), width, 700)
    expect(recalledHtmlRenderHeight(key(3), 1144)).toBeUndefined()
    expect(recalledHtmlRenderHeight(key(3), 860)).toBe(700)
  })

  it('最多记 200 个页面，最久没更新的让位', () => {
    for (let index = 10; index < 210; index++) rememberHtmlRenderHeight(key(index), 728, 100 + index)
    rememberHtmlRenderHeight(key(10), 728, 999)
    rememberHtmlRenderHeight(key(300), 728, 300)
    // 刚更新过的还在，最早没再更新的让位
    expect(recalledHtmlRenderHeight(key(10), 728)).toBe(999)
    expect(recalledHtmlRenderHeight(key(300), 728)).toBe(300)
    expect(recalledHtmlRenderHeight(key(11), 728)).toBeUndefined()
  })
})
