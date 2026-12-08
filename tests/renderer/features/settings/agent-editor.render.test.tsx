/** 页内编辑器保住未改的字段；清除恢复继承，显式无工具不误变为继承。 */
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { expect, it, vi } from 'vitest'
import { AgentEditor } from '@/features/settings/agents/agent-editor'
import { defaultAgentColor } from '@/lib/subagents'
import { useEngineStore } from '@/stores/engine'
import { pickModel, stubReducedMotion } from './model-menu'

it('表单里经输入框同一个模型菜单选模型，保存时带 provider/id 与默认档位', async () => {
  const initialEngine = useEngineStore.getState()
  stubReducedMotion()
  useEngineStore.setState({ models: [
    { id: 'reasoner', provider: 'custom/gateway', name: '不显示营销名', reasoning: true, thinkingLevels: ['off', 'low', 'high', 'max'], contextWindow: 100_000, maxTokens: 16_000 }
  ], keyConfigured: { 'custom/gateway': true }, customProviders: [] })
  try {
    const save = vi.fn(() => Promise.resolve())
    render(<AgentEditor initial={{ name: 'review', description: '审查', body: '正文' }} scope="user" location="本机 · 用户" saving={false} error={null} onSave={save} onClose={vi.fn()} />)
    await pickModel('模型', '继承主会话', /gateway/, 'reasoner')
    fireEvent.click(screen.getByRole('button', { name: '保存' }))
    await waitFor(() => expect(save).toHaveBeenCalledWith(expect.objectContaining({ name: 'review', model: 'custom/gateway/reasoner', thoughtLevel: 'high' })))
  } finally {
    useEngineStore.setState(initialEngine, true)
    vi.unstubAllGlobals()
  }
})

it('只改说明不重写手放 tools: []、模型与高级字段', async () => {
  const save = vi.fn(() => Promise.resolve())
  render(<AgentEditor initial={{ name: 'review', description: '旧说明', body: '正文', tools: [], model: 'p/m', thoughtLevel: 'high', maxTurns: 5, background: false, color: 'cyan', injectAgentsMd: false }} scope="user" location="本机 · 用户" saving={false} error={null} onSave={save} onClose={vi.fn()} />)
  fireEvent.change(screen.getByLabelText('描述'), { target: { value: '新说明' } })
  fireEvent.click(screen.getByRole('button', { name: '保存' }))
  await waitFor(() => expect(save).toHaveBeenCalledExactlyOnceWith({ name: 'review', description: '新说明', body: '正文' }))
})

it('八色标记可选择并随定义提交，不改变模型或工具配置', async () => {
  const save = vi.fn(() => Promise.resolve())
  const user = userEvent.setup()
  render(<AgentEditor initial={{ name: 'review', description: '审查', body: '正文' }} scope="user" location="本机 · 用户" saving={false} error={null} onSave={save} onClose={vi.fn()} />)
  await user.click(screen.getByRole('radio', { name: '紫色' }))
  expect(screen.getByRole('radio', { name: '紫色' })).toBeChecked()
  fireEvent.click(screen.getByRole('button', { name: '保存' }))
  await waitFor(() => expect(save).toHaveBeenCalledExactlyOnceWith({ name: 'review', description: '审查', body: '正文', color: 'purple' }))
})

it('高级配置清空后显式发 null，名称只读；保存时禁止重复提交', async () => {
  const save = vi.fn(() => Promise.resolve())
  const props = { initial: { name: 'review', description: '审查', body: '正文', maxTurns: 5 }, scope: 'user' as const, location: '本机 · 用户', saving: false, error: null, onSave: save, onClose: vi.fn() }
  const view = render(<AgentEditor {...props} />)
  expect(screen.getByLabelText('名称')).toBeDisabled()
  fireEvent.click(screen.getByRole('button', { name: '高级设置' }))
  fireEvent.change(await screen.findByLabelText('轮数上限'), { target: { value: '' } })
  fireEvent.click(screen.getByRole('button', { name: '保存' }))
  await waitFor(() => expect(save).toHaveBeenCalledWith(expect.objectContaining({ maxTurns: null })))
  view.rerender(<AgentEditor {...props} saving />)
  fireEvent.click(screen.getByRole('button', { name: '保存中…' }))
  expect(save).toHaveBeenCalledTimes(1)
})

it('工具策略明确区分继承、自定义、无工具；不提供工具不会写成旧合同的清除数组', async () => {
  const save = vi.fn(() => Promise.resolve())
  const user = userEvent.setup()
  render(<AgentEditor initial={{ name: 'review', description: '审查', body: '正文', tools: ['read'] }} scope="user" location="本机 · 用户" saving={false} error={null} onSave={save} onClose={vi.fn()} />)
  await user.click(screen.getByRole('combobox', { name: '可用工具' }))
  await user.click(await screen.findByRole('option', { name: '不提供工具' }))
  fireEvent.click(screen.getByRole('button', { name: '保存' }))
  await waitFor(() => expect(save).toHaveBeenCalledWith({ name: 'review', description: '审查', body: '正文', toolsMode: 'none' }))
})

it('顶栏标明存到哪里：项目作用域下新建时说明只在这个项目里生效，编辑时不重复这句', () => {
  const save = vi.fn(() => Promise.resolve())
  const view = render(<AgentEditor scope="project" location="本机 · 甲项目" saving={false} error={null} onSave={save} onClose={vi.fn()} />)
  expect(screen.getByText('本机 · 甲项目')).toBeInTheDocument()
  expect(screen.getByText(/只在这个项目的会话里生效/)).toBeInTheDocument()
  view.rerender(<AgentEditor initial={{ name: 'review', description: '审查', body: '正文' }} scope="project" location="本机 · 甲项目" saving={false} error={null} onSave={save} onClose={vi.fn()} />)
  expect(screen.getByText('本机 · 甲项目')).toBeInTheDocument()
  expect(screen.queryByText(/只在这个项目的会话里生效/)).not.toBeInTheDocument()
})

it('工具列表不暴露恒定禁用的 read_attachment；缺省颜色按定义名哈希与列表图标一致', async () => {
  const save = vi.fn(() => Promise.resolve())
  const user = userEvent.setup()
  render(<AgentEditor initial={{ name: 'review', description: '审查', body: '正文', tools: ['read'] }} scope="user" location="本机 · 用户" saving={false} error={null} onSave={save} onClose={vi.fn()} />)
  expect(screen.queryByLabelText('读取附件')).not.toBeInTheDocument()
  const expectedColor = defaultAgentColor('review')
  const labels: Record<string, string> = { red: '红色', blue: '蓝色', green: '绿色', yellow: '黄色', purple: '紫色', orange: '橙色', pink: '粉色', cyan: '青色' }
  expect(screen.getByRole('radio', { name: labels[expectedColor] })).toBeChecked()
  await user.click(screen.getByRole('button', { name: '保存' }))
  await waitFor(() => expect(save).toHaveBeenCalledOnce())
})
