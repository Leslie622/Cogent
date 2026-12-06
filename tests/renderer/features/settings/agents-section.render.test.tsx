/** 子智能体设置遵循能力页分组，模型选择写用户覆盖，编辑与删除保持来源边界。 */
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { AgentSection } from '@/features/settings/agents/AgentSection'
import { useEngineStore } from '@/stores/engine'
import { pickScope } from './scope-menu'
import { useProjectStore } from '@/stores/project'
import type { AgentConfig, AgentDefinitionSummary } from '@/env.d'

vi.mock('@/components/ui/sonner', () => ({ showErrorToast: vi.fn() }))
const initialEngine = useEngineStore.getState()
const initialProject = useProjectStore.getState()
const config: AgentConfig = { disabled: [], defaultBackground: true, limits: { maxDepth: 1, maxActivePerSession: 8, maxRunningPerSession: 4, maxRunningGlobal: 16, maxTurns: 30 } }
const agents: AgentDefinitionSummary[] = [
  { name: 'general', description: '通用子智能体', source: 'builtin', readonly: true, enabled: true },
  { name: 'explore', description: '只读探索', tools: ['read', 'grep'], source: 'builtin', readonly: true, enabled: true },
  { name: 'bundled:pdf:lint', description: '文档审查', source: 'plugin', pluginId: 'bundled:pdf', readonly: true, enabled: true },
  { name: 'legacy', description: '生态目录', source: 'user', origin: 'claude', readonly: true, enabled: false },
  { name: 'mine', description: '用户自有审查者', source: 'user', enabled: true }
]

beforeEach(() => {
  useProjectStore.setState({ projects: [] })
  useEngineStore.setState({ models: [
    { id: 'reasoner', provider: 'custom/gateway', name: '不显示营销名', reasoning: true, thinkingLevels: ['off', 'low', 'high', 'max'], contextWindow: 100_000, maxTokens: 16_000 }
  ], keyConfigured: { 'custom/gateway': true }, customProviders: [] })
})
afterEach(() => { cleanup(); useProjectStore.setState(initialProject, true); useEngineStore.setState(initialEngine, true); vi.unstubAllGlobals() })

function setup(list: AgentDefinitionSummary[] = agents) {
  let current = structuredClone(list)
  const request = vi.fn<(method: string, params: Record<string, unknown>) => Promise<unknown>>((method, params) => {
    if (method === 'agents.list') return Promise.resolve({ agents: current, errors: [] })
    if (method === 'agents.config.get') return Promise.resolve(config)
    if (method === 'agents.config.set') return Promise.resolve(config)
    if (method === 'agents.read') return Promise.resolve({ name: 'mine', description: '用户自有审查者', body: '只读审查正文。', tools: ['read'] })
    if (method === 'agents.setModelOverride') {
      current = current.map(agent => agent.name !== params.name ? agent : { ...agent, model: typeof params.model === 'string' ? params.model : undefined, thoughtLevel: typeof params.thoughtLevel === 'string' ? params.thoughtLevel : undefined, modelOverride: typeof params.model !== 'string' ? undefined : { model: params.model } })
      return Promise.resolve({ ok: true })
    }
    if (method === 'agents.setEnabled' || method === 'agents.save' || method === 'agents.delete') return Promise.resolve({ ok: true })
    throw new Error(`未预期请求：${method}`)
  })
  const revealAgentDir = vi.fn(() => Promise.resolve({ ok: true }))
  vi.stubGlobal('cogent', { engineRequest: request, onEngineEvent: vi.fn(() => () => {}), revealAgentDir })
  return { request, revealAgentDir }
}

it('分组与搜索跟能力页一致，内置不堆来源徽标；只读定义有模型入口，自有定义可编辑删除', async () => {
  setup()
  render(<AgentSection />)
  await screen.findByText('mine')
  expect(screen.getByRole('region', { name: '已安装 2' })).toBeInTheDocument()
  expect(screen.getByRole('region', { name: '内置子智能体 2' })).toBeInTheDocument()
  expect(screen.getByRole('region', { name: 'PDF 1' })).toBeInTheDocument()
  expect(screen.getAllByText('全部工具').length).toBeGreaterThan(0)
  expect(screen.getByText('2 个工具')).toBeInTheDocument()
  expect(screen.getByRole('combobox', { name: 'general 模型' })).toBeInTheDocument()
  expect(screen.queryByRole('button', { name: '编辑 general' })).not.toBeInTheDocument()
  expect(screen.getByRole('button', { name: '编辑 mine' })).toBeInTheDocument()
  expect(screen.queryByText('不可编辑')).not.toBeInTheDocument()
  fireEvent.change(screen.getByRole('searchbox', { name: '搜索子智能体' }), { target: { value: '只读' } })
  expect(screen.getByText('explore')).toBeInTheDocument()
  expect(screen.queryByText('general')).not.toBeInTheDocument()
})

it('内置模型从真实目录选择，provider/id 与档位一起写覆盖；恢复默认不传选择字段', async () => {
  const { request } = setup()
  const user = userEvent.setup()
  render(<AgentSection />)
  await screen.findByText('general')
  await user.click(screen.getByRole('combobox', { name: 'general 模型' }))
  await user.click(await screen.findByRole('option', { name: 'custom/gateway · reasoner' }))
  await waitFor(() => expect(request).toHaveBeenCalledWith('agents.setModelOverride', { name: 'general', model: 'custom/gateway/reasoner', thoughtLevel: 'high' }))
  fireEvent.click(await screen.findByRole('button', { name: '恢复 general 默认模型' }))
  await waitFor(() => expect(request).toHaveBeenCalledWith('agents.setModelOverride', { name: 'general' }))
})

it('无自有定义保留零计数空态；新建是页内表单，保存失败留草稿、成功回列表', async () => {
  const { request } = setup(agents.filter(agent => agent.source === 'builtin'))
  render(<AgentSection />)
  await screen.findByRole('region', { name: '已安装 0' })
  fireEvent.click(screen.getByRole('button', { name: '新建子智能体' }))
  const form = await screen.findByRole('form', { name: '新建子智能体' })
  expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
  fireEvent.change(within(form).getByLabelText('名称'), { target: { value: 'reviewer' } })
  fireEvent.change(within(form).getByLabelText('描述'), { target: { value: '审查改动' } })
  fireEvent.change(within(form).getByLabelText('系统提示词'), { target: { value: '只读审查。' } })
  const base = request.getMockImplementation()!
  request.mockImplementation((method, params) => method === 'agents.save' ? Promise.reject(new Error('写入失败')) : base(method, params))
  fireEvent.click(within(form).getByRole('button', { name: '保存' }))
  expect(await screen.findByRole('alert')).toHaveTextContent('写入失败')
  expect(screen.getByLabelText('系统提示词')).toHaveValue('只读审查。')
  request.mockImplementation(base)
  fireEvent.click(within(form).getByRole('button', { name: '保存' }))
  await waitFor(() => expect(screen.queryByRole('form')).not.toBeInTheDocument())
  expect(request).toHaveBeenCalledWith('agents.save', expect.objectContaining({ name: 'reviewer', color: 'blue', toolsMode: 'inherit', injectAgentsMd: true }))
})

it('删除确认实际挂载；运行设置默认收起，失焦校验且只提交改变的字段', async () => {
  const { request, revealAgentDir } = setup()
  render(<AgentSection />)
  fireEvent.click(await screen.findByRole('button', { name: '删除 mine' }))
  const dialog = await screen.findByRole('alertdialog')
  fireEvent.click(within(dialog).getByRole('button', { name: '确认删除' }))
  await waitFor(() => expect(request).toHaveBeenCalledWith('agents.delete', { name: 'mine' }))
  expect(screen.queryByRole('spinbutton', { name: '委派深度' })).not.toBeInTheDocument()
  fireEvent.click(screen.getByRole('button', { name: '运行设置' }))
  const depth = await screen.findByRole('spinbutton', { name: '委派深度' })
  fireEvent.change(depth, { target: { value: '9' } }); fireEvent.blur(depth)
  expect(request.mock.calls.some(([method]) => method === 'agents.config.set')).toBe(false)
  fireEvent.change(depth, { target: { value: '2' } }); fireEvent.blur(depth)
  await waitFor(() => expect(request).toHaveBeenCalledWith('agents.config.set', { limits: { maxDepth: 2 } }))
  fireEvent.click(screen.getByRole('button', { name: '打开子智能体定义目录' }))
  await waitFor(() => expect(revealAgentDir).toHaveBeenCalledOnce())
})

it('项目模型写入带原 cwd，迟到用户列表不覆盖项目视图', async () => {
  const { request } = setup()
  useProjectStore.setState({ projects: [{ id: 'a', name: '甲项目', cwds: ['C:/work/a'], createdAt: 1 }] })
  let finish!: (value: unknown) => void
  const old = new Promise(resolve => { finish = resolve })
  const base = request.getMockImplementation()!
  let first = true
  request.mockImplementation((method, params) => {
    if (method === 'agents.list') {
      if (first) { first = false; return old }
      return Promise.resolve({ agents: [{ name: 'project-helper', source: 'project', readonly: true, enabled: true, description: '项目审查' }], errors: [] })
    }
    return base(method, params)
  })
  const user = userEvent.setup()
  render(<AgentSection />)
  await pickScope('甲项目')
  await screen.findByText('project-helper')
  await act(async () => { finish({ agents: [{ ...agents[0], name: 'late-agent' }], errors: [] }); await old })
  expect(screen.queryByText('late-agent')).not.toBeInTheDocument()
  await user.click(screen.getByRole('combobox', { name: 'project-helper 模型' }))
  await user.click(await screen.findByRole('option', { name: 'custom/gateway · reasoner' }))
  await waitFor(() => expect(request).toHaveBeenCalledWith('agents.setModelOverride', { name: 'project-helper', cwd: 'C:/work/a', model: 'custom/gateway/reasoner', thoughtLevel: 'high' }))
})

it('写入期间的只读刷新不能回退快照，写入落定后再读当前值', async () => {
  const { request } = setup()
  const base = request.getMockImplementation()!
  let finish!: () => void
  const write = new Promise<void>(resolve => { finish = resolve })
  let written = false
  let writing = false
  request.mockImplementation((method, params) => {
    if (method === 'agents.setEnabled') { writing = true; return write.then(() => { written = true }) }
    if (method === 'agents.list') return Promise.resolve({ agents: [{ ...agents[0], name: writing && !written ? 'stale-agent' : 'general', enabled: !written }], errors: [] })
    return base(method, params)
  })
  render(<AgentSection />)
  const toggle = await screen.findByRole('switch', { name: 'general 启用' })
  fireEvent.click(toggle)
  fireEvent.click(screen.getByRole('button', { name: '刷新子智能体' }))
  await waitFor(() => expect(request.mock.calls.filter(([method]) => method === 'agents.list').length).toBeGreaterThanOrEqual(2))
  expect(screen.queryByText('stale-agent')).not.toBeInTheDocument()
  await act(async () => { finish(); await write })
  await waitFor(() => expect(screen.getByRole('switch', { name: 'general 启用' })).not.toBeChecked())
})

it('离开页面后的旧编辑读取不重建编辑器', async () => {
  const { request } = setup()
  let resolve!: (value: unknown) => void
  const pending = new Promise(resolveValue => { resolve = resolveValue })
  const base = request.getMockImplementation()!
  request.mockImplementation((method, params) => method === 'agents.read' ? pending : base(method, params))
  const view = render(<AgentSection />)
  fireEvent.click(await screen.findByRole('button', { name: '编辑 mine' }))
  view.unmount()
  await act(async () => { resolve({ name: 'mine', description: '旧描述', body: '旧正文' }); await pending })
  expect(screen.queryByRole('form')).not.toBeInTheDocument()
})
