/** MCP 详情页暴露档 Select：弹层选项必须包在 SelectGroup 里。
 *  Base UI 默认 alignItemWithTrigger —— 弹层按「选中项文字盖住触发器文字」定位且与触发器等宽；
 *  Group 的 p-1 让选中项文字缩进与触发器只差 1px（弹层 ring 正好压住触发器左边框）。缺 Group 时
 *  缩进差 5px，弹层右移下移，触发器圆角框从弹层左上角露出，看起来像重影/错位（2026-11-29 截图实录）。 */
import { fireEvent, render, screen } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { McpServerDetails } from '@/features/settings/McpServerDetails'
import type { McpServerSummary } from '@shared/mcp'

const server: McpServerSummary = {
  name: 'filesystem', type: 'stdio', detail: 'npx fs', enabled: true, exposure: 'deferred', origin: 'user', trusted: true,
  def: { name: 'filesystem', type: 'stdio', command: 'npx', args: ['fs'] },
  runtime: { name: 'filesystem', poolKey: 'global:filesystem', state: 'connected', resourcesCount: 0, promptsCount: 0, updatedAt: '2026-11-29T00:00:00.000Z',
    tools: [{ name: 'read_file', qualifiedName: 'mcp__filesystem__read_file', inputSchema: { type: 'object' }, effectiveExposure: 'deferred' }] }
}

afterEach(() => vi.unstubAllGlobals())

it('暴露档弹层（服务器默认与工具行）的选项都包在 SelectGroup 内', () => {
  vi.stubGlobal('cogent', { ...window.cogent, engineRequest: (method: string) => Promise.resolve(
    method === 'mcp.resources.list' ? { resources: [], resourceTemplates: [] } : method === 'mcp.prompts.list' ? { prompts: [] } : { ok: true }) })
  for (const name of ['filesystem 暴露档', 'read_file 暴露档']) {
    // 每个触发器独立挂载：jsdom 没有 transitionend，关闭后的弹层不会卸载，会污染下一个断言
    const { unmount } = render(<McpServerDetails server={server} scope={{ cwd: 'C:/workspace' }} busy={false} onExposure={() => {}} />)
    fireEvent.click(screen.getByRole('combobox', { name }))
    const options = screen.getAllByRole('option')
    expect(options.map((option) => option.textContent)).toEqual(['deferred', 'direct', 'hidden'])
    for (const option of options) expect(option.closest('[data-slot="select-group"]')).not.toBeNull()
    unmount()
  }
})
