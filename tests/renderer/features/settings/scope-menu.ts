/** 设置页作用域菜单（ScopeMenu，Base UI DropdownMenu + 二级子菜单）的 jsdom 驱动：点开「作用域」→
 *  进「项目」子菜单 → 点项目名。作用域默认「本机 · 用户」（2026-11-30 用户定调），看项目档的用例
 *  都要经这里切，不再靠改活跃会话。 */
import { fireEvent, screen } from '@testing-library/react'

export async function pickScope(projectName: string): Promise<void> {
  fireEvent.click(screen.getByRole('button', { name: '作用域' }))
  await screen.findByRole('menu')
  const sub = screen.getByText('项目')
  fireEvent.pointerMove(sub, { pointerType: 'mouse' })
  fireEvent.click(sub)
  await screen.findByText(projectName)
  fireEvent.click(screen.getByText(projectName))
  await screen.findByText('本机 · ' + projectName)
}
