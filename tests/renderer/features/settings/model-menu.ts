/** 模型选择菜单（components/model-picker，输入框与子智能体设置共用）的 jsdom 驱动：点开触发钮 →
 * 进提供商子菜单点提供商 → 进模型子菜单点模型。模型段触发行显示的是当前选择，调用方要给出；
 * 提供商行的可读名带着品牌标里的首字，按正则匹配。 */
import { expect, vi } from 'vitest'
import { fireEvent, screen, waitFor, within } from '@testing-library/react'

/** 点开二级子菜单并返回它的作用域；name 是触发行的可读名，须能唯一命中未展开的那一行。 */
async function openSubmenu(name: string | RegExp) {
  const trigger = screen.getByRole('menuitem', { name, expanded: false })
  const before = screen.getAllByRole('menu').length
  fireEvent.pointerMove(trigger, { pointerType: 'mouse' })
  fireEvent.click(trigger)
  await waitFor(() => expect(screen.getAllByRole('menu').length).toBeGreaterThan(before))
  return within(screen.getAllByRole('menu').at(-1)!)
}

export async function pickModel(trigger: string, current: string, provider: string | RegExp, model: string): Promise<void> {
  fireEvent.click(screen.getByRole('button', { name: trigger }))
  await screen.findByRole('menu')
  fireEvent.click((await openSubmenu(provider)).getByRole('menuitem', { name: provider }))
  fireEvent.click((await openSubmenu(current)).getByRole('menuitem', { name: model }))
}

/** 思考力度滑杆的拇指。jsdom 里滑杆零尺寸，Base UI 算不出拇指位置而把它留在
 *  visibility:hidden（真实浏览器里不会），隐藏元素的可读名随之算不出来，只能按角色取；
 *  按键处理不受影响。页面里只有这一个滑杆。 */
export function thinkingSlider(): HTMLElement {
  return screen.getByRole('slider', { hidden: true })
}

/** jsdom 没有 matchMedia 与 Element.animate：按「减少动画」作答，滑杆只铺粒子、不起 WAAPI 动画。
 *  调用方的 afterEach 须 vi.unstubAllGlobals()。 */
export function stubReducedMotion(): void {
  vi.stubGlobal('matchMedia', vi.fn((query: string) => ({ matches: true, media: query })))
}
