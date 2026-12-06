/** 页内编辑器保住未改的字段；清除恢复继承，显式无工具不误变为继承。 */
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { expect, it, vi } from 'vitest'
import { AgentEditor } from '@/features/settings/agents/agent-editor'

it('只改说明不重写手放 tools: []、模型与高级字段', async () => {
  const save = vi.fn(() => Promise.resolve())
  render(<AgentEditor initial={{ name: 'review', description: '旧说明', body: '正文', tools: [], model: 'p/m', thoughtLevel: 'high', maxTurns: 5, background: false, color: 'cyan', injectAgentsMd: false }} saving={false} error={null} onSave={save} onClose={vi.fn()} />)
  fireEvent.change(screen.getByLabelText('描述'), { target: { value: '新说明' } })
  fireEvent.click(screen.getByRole('button', { name: '保存' }))
  await waitFor(() => expect(save).toHaveBeenCalledExactlyOnceWith({ name: 'review', description: '新说明', body: '正文' }))
})

it('八色标记可选择并随定义提交，不改变模型或工具配置', async () => {
  const save = vi.fn(() => Promise.resolve())
  const user = userEvent.setup()
  render(<AgentEditor initial={{ name: 'review', description: '审查', body: '正文' }} saving={false} error={null} onSave={save} onClose={vi.fn()} />)
  await user.click(screen.getByRole('radio', { name: '紫色' }))
  expect(screen.getByRole('radio', { name: '紫色' })).toBeChecked()
  fireEvent.click(screen.getByRole('button', { name: '保存' }))
  await waitFor(() => expect(save).toHaveBeenCalledExactlyOnceWith({ name: 'review', description: '审查', body: '正文', color: 'purple' }))
})

it('高级配置清空后显式发 null，名称只读；保存时禁止重复提交', async () => {
  const save = vi.fn(() => Promise.resolve())
  const props = { initial: { name: 'review', description: '审查', body: '正文', maxTurns: 5 }, saving: false, error: null, onSave: save, onClose: vi.fn() }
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
  render(<AgentEditor initial={{ name: 'review', description: '审查', body: '正文', tools: ['read'] }} saving={false} error={null} onSave={save} onClose={vi.fn()} />)
  await user.click(screen.getByRole('combobox', { name: '可用工具' }))
  await user.click(await screen.findByRole('option', { name: '不提供工具' }))
  fireEvent.click(screen.getByRole('button', { name: '保存' }))
  await waitFor(() => expect(save).toHaveBeenCalledWith({ name: 'review', description: '审查', body: '正文', toolsMode: 'none' }))
})
