/** 子智能体设置遵循能力页分组，模型选择写用户覆盖，编辑与删除保持来源边界。 */
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { AgentSection } from '@/features/settings/agents/AgentSection'
import { useEngineStore } from '@/stores/engine'
import { pickModel, stubReducedMotion, thinkingSlider } from './model-menu'
import { pickScope } from './scope-menu'
import { useProjectStore } from '@/stores/project'
import type { AgentConfig, AgentDefinitionSummary } from '@/env.d'

vi.mock('@/components/ui/sonner', () => ({ showErrorToast: vi.fn() }))
const initialEngine = useEngineStore.getState()
const initialProject = useProjectStore.getState()
const config: AgentConfig = { disabled: [], defaultBackground: true, limits: { maxDepth: 1, maxRunningPerSession: 6, maxTurns: 0, maxDurationMinutes: 30 } }
const agents: AgentDefinitionSummary[] = [
  { name: 'general', description: '通用子智能体', source: 'builtin', readonly: true, enabled: true },
  { name: 'explore', description: '只读探索', tools: ['read', 'grep'], source: 'builtin', readonly: true, enabled: true },
  { name: 'bundled:pdf:lint', description: '文档审查', source: 'plugin', pluginId: 'bundled:pdf', readonly: true, enabled: true },
  { name: 'legacy', description: '生态目录', source: 'user', origin: 'claude', readonly: true, enabled: false },
  { name: 'mine', description: '用户自有审查者', source: 'user', enabled: true }
]

const provider = /gateway/

beforeEach(() => {
  useProjectStore.setState({ projects: [] })
  useEngineStore.setState({ models: [
    { id: 'reasoner', provider: 'custom/gateway', name: '不显示营销名', reasoning: true, thinkingLevels: ['off', 'low', 'high', 'max'], contextWindow: 100_000, maxTokens: 16_000 }
  ], keyConfigured: { 'custom/gateway': true }, customProviders: [] })
  stubReducedMotion()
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
  expect(screen.getByRole('button', { name: 'general 模型' })).toBeInTheDocument()
  expect(screen.queryByRole('button', { name: '编辑 general' })).not.toBeInTheDocument()
  expect(screen.getByRole('button', { name: '编辑 mine' })).toBeInTheDocument()
  expect(screen.queryByText('不可编辑')).not.toBeInTheDocument()
  fireEvent.change(screen.getByRole('searchbox', { name: '搜索子智能体' }), { target: { value: '只读' } })
  expect(screen.getByText('Explore')).toBeInTheDocument()
  expect(screen.queryByText('General')).not.toBeInTheDocument()
})

it('内置模型经输入框同款菜单从真实目录选择，provider/id 与档位一起写覆盖；内置没有恢复钮，「继承主会话」就是默认', async () => {
  const { request } = setup()
  render(<AgentSection />)
  await screen.findByText('General')
  await pickModel('general 模型', '继承主会话', provider, 'reasoner')
  await waitFor(() => expect(request).toHaveBeenCalledWith('agents.setModelOverride', { name: 'general', model: 'custom/gateway/reasoner', thoughtLevel: 'high' }))
  await waitFor(() => expect(screen.getByRole('button', { name: 'general 模型' })).toHaveTextContent('reasoner'))
  expect(screen.queryByRole('button', { name: '恢复 general 默认模型' })).not.toBeInTheDocument()
  fireEvent.click(screen.getByRole('button', { name: 'general 模型' }))
  await screen.findByRole('menu')
  expect(screen.queryByRole('menuitem', { name: /恢复定义默认/ })).not.toBeInTheDocument()
  fireEvent.click(screen.getByRole('menuitem', { name: '继承主会话' }))
  await waitFor(() => expect(request).toHaveBeenCalledWith('agents.setModelOverride', { name: 'general', model: 'inherit' }))
})

it('定义自己声明了模型的只读定义有覆盖时，菜单首部另有「恢复定义默认」，点它不带选择字段', async () => {
  const { request } = setup(agents.map(agent => agent.name === 'bundled:pdf:lint' ? { ...agent, model: 'inherit', modelOverride: { model: 'inherit' }, definitionModel: { model: 'custom/gateway/reasoner', thoughtLevel: 'high' } } : agent))
  render(<AgentSection />)
  const trigger = await screen.findByRole('button', { name: 'bundled:pdf:lint 模型' })
  expect(trigger).toHaveTextContent('继承主会话')
  fireEvent.click(trigger)
  fireEvent.click(await screen.findByRole('menuitem', { name: '恢复定义默认（custom/gateway/reasoner）' }))
  await waitFor(() => expect(request).toHaveBeenCalledWith('agents.setModelOverride', { name: 'bundled:pdf:lint' }))
})

it('菜单首行「继承主会话」写 inherit 且不带档位', async () => {
  const { request } = setup(agents.map(agent => agent.name === 'general' ? { ...agent, model: 'custom/gateway/reasoner', thoughtLevel: 'high' } : agent))
  render(<AgentSection />)
  expect(await screen.findByRole('button', { name: 'general 模型' })).toHaveTextContent('reasoner')
  fireEvent.click(screen.getByRole('button', { name: 'general 模型' }))
  fireEvent.click(await screen.findByRole('menuitem', { name: '继承主会话' }))
  await waitFor(() => expect(request).toHaveBeenCalledWith('agents.setModelOverride', { name: 'general', model: 'inherit' }))
})

it('原模型不在目录里时保留原名并提示，打开菜单也不替用户换成别的模型', async () => {
  const { request } = setup(agents.map(agent => agent.name === 'general' ? { ...agent, model: 'gone/model', thoughtLevel: 'high' } : agent))
  render(<AgentSection />)
  const trigger = await screen.findByRole('button', { name: 'general 模型' })
  expect(trigger).toHaveTextContent('gone/model')
  expect(trigger).toHaveAttribute('aria-invalid', 'true')
  expect(screen.getByText('原模型不可用，请检查模型设置或重新选择。')).toBeInTheDocument()
  fireEvent.click(trigger)
  expect(await screen.findByRole('menuitem', { name: 'gone/model', expanded: false })).toBeInTheDocument()
  expect(screen.queryByRole('menuitem', { name: 'reasoner' })).not.toBeInTheDocument()
  expect(request.mock.calls.some(([method]) => method === 'agents.setModelOverride')).toBe(false)
})

it('定义里的档位不受所选模型支持时保留原档并提示，拖到可用档才写覆盖', async () => {
  const { request } = setup(agents.map(agent => agent.name === 'general' ? { ...agent, model: 'custom/gateway/reasoner', thoughtLevel: 'medium' } : agent))
  render(<AgentSection />)
  expect(await screen.findByText('原思考档位不受此模型支持，请重新选择。')).toBeInTheDocument()
  expect(request.mock.calls.some(([method]) => method === 'agents.setModelOverride')).toBe(false)
  fireEvent.click(screen.getByRole('button', { name: 'general 模型' }))
  expect(await screen.findByRole('group', { name: '思考力度Medium' })).toBeInTheDocument()
  fireEvent.keyDown(thinkingSlider(), { key: 'ArrowLeft' })
  await waitFor(() => expect(request).toHaveBeenCalledWith('agents.setModelOverride', { name: 'general', model: 'custom/gateway/reasoner', thoughtLevel: 'max' }))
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
  const maxTurns = await screen.findByRole('spinbutton', { name: '默认轮数上限' })
  fireEvent.change(maxTurns, { target: { value: '45' } }); fireEvent.keyDown(maxTurns, { key: 'Enter' })
  await waitFor(() => expect(request).toHaveBeenCalledWith('agents.config.set', { limits: { maxTurns: 45 } }))
  const maxDuration = await screen.findByRole('spinbutton', { name: '运行时长上限（分钟）' })
  fireEvent.change(maxDuration, { target: { value: '60' } }); fireEvent.keyDown(maxDuration, { key: 'Enter' })
  await waitFor(() => expect(request).toHaveBeenCalledWith('agents.config.set', { limits: { maxDurationMinutes: 60 } }))
  expect(screen.queryByRole('spinbutton', { name: '单会话活跃上限' })).not.toBeInTheDocument()
  expect(screen.queryByRole('spinbutton', { name: '全局并行数' })).not.toBeInTheDocument()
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
  render(<AgentSection />)
  await pickScope('甲项目')
  await screen.findByText('project-helper')
  await act(async () => { finish({ agents: [{ ...agents[0], name: 'late-agent' }], errors: [] }); await old })
  expect(screen.queryByText('late-agent')).not.toBeInTheDocument()
  await pickModel('project-helper 模型', '继承主会话', provider, 'reasoner')
  await waitFor(() => expect(request).toHaveBeenCalledWith('agents.setModelOverride', { name: 'project-helper', cwd: 'C:/work/a', model: 'custom/gateway/reasoner', thoughtLevel: 'high' }))
})

it('项目作用域：项目 .cogent/agents 里的定义可编辑删除并带 cwd，.claude 的照旧只读；新建存进项目，打开的是项目定义目录', async () => {
  const { request, revealAgentDir } = setup()
  useProjectStore.setState({ projects: [{ id: 'a', name: '甲项目', cwds: ['C:/work/a'], createdAt: 1 }] })
  const base = request.getMockImplementation()!
  request.mockImplementation((method, params) => {
    // 用户视图里只有用户级定义；项目视图（带 cwd）才出现项目里的两枚
    if (method === 'agents.list') return Promise.resolve({ agents: params.cwd === undefined ? agents.filter(agent => agent.name === 'mine') : [
      { name: 'project-helper', description: '项目审查', source: 'project', enabled: true },
      { name: 'legacy-project', description: '项目生态目录', source: 'project', origin: 'claude', readonly: true, enabled: true }
    ], errors: [] })
    if (method === 'agents.read') return Promise.resolve({ name: params.name, description: '项目审查', body: '项目正文。' })
    return base(method, params)
  })
  render(<AgentSection />)
  await pickScope('甲项目')
  await screen.findByText('project-helper')
  expect(request).toHaveBeenCalledWith('agents.list', { cwd: 'C:/work/a' })
  expect(screen.getByRole('button', { name: '编辑 project-helper' })).toBeInTheDocument()
  expect(screen.getByRole('button', { name: '删除 project-helper' })).toBeInTheDocument()
  expect(screen.queryByRole('button', { name: 'project-helper 模型' })).not.toBeInTheDocument()
  expect(screen.getByRole('button', { name: 'legacy-project 模型' })).toBeInTheDocument()
  expect(screen.queryByRole('button', { name: '编辑 legacy-project' })).not.toBeInTheDocument()
  expect(screen.queryByRole('button', { name: '删除 legacy-project' })).not.toBeInTheDocument()
  // 编辑：按 cwd 读，顶栏标明存放位置，保存带 scope 与 cwd
  fireEvent.click(screen.getByRole('button', { name: '编辑 project-helper' }))
  let form = await screen.findByRole('form', { name: '编辑 project-helper' })
  expect(request).toHaveBeenCalledWith('agents.read', { name: 'project-helper', cwd: 'C:/work/a' })
  expect(screen.getByText('本机 · 甲项目')).toBeInTheDocument()
  fireEvent.change(within(form).getByLabelText('描述'), { target: { value: '改说明' } })
  fireEvent.click(within(form).getByRole('button', { name: '保存' }))
  await waitFor(() => expect(request).toHaveBeenCalledWith('agents.save', expect.objectContaining({ name: 'project-helper', description: '改说明', scope: 'project', cwd: 'C:/work/a' })))
  await screen.findByText('project-helper')
  // 新建：跟着页面的作用域存进项目
  fireEvent.click(screen.getByRole('button', { name: '新建' }))
  form = await screen.findByRole('form', { name: '新建子智能体' })
  expect(screen.getByText('本机 · 甲项目')).toBeInTheDocument()
  expect(screen.getByText(/只在这个项目的会话里生效/)).toBeInTheDocument()
  fireEvent.change(within(form).getByLabelText('名称'), { target: { value: 'helper' } })
  fireEvent.change(within(form).getByLabelText('描述'), { target: { value: '项目助手' } })
  fireEvent.change(within(form).getByLabelText('系统提示词'), { target: { value: '只读。' } })
  fireEvent.click(within(form).getByRole('button', { name: '保存' }))
  await waitFor(() => expect(request).toHaveBeenCalledWith('agents.save', expect.objectContaining({ name: 'helper', scope: 'project', cwd: 'C:/work/a' })))
  await screen.findByText('project-helper')
  // 删除与打开目录都落在项目上
  fireEvent.click(screen.getByRole('button', { name: '删除 project-helper' }))
  const dialog = await screen.findByRole('alertdialog')
  expect(dialog).toHaveTextContent('删除项目里的这一份定义文件')
  fireEvent.click(within(dialog).getByRole('button', { name: '确认删除' }))
  await waitFor(() => expect(request).toHaveBeenCalledWith('agents.delete', { name: 'project-helper', cwd: 'C:/work/a' }))
  await screen.findByText('project-helper')
  fireEvent.click(screen.getByRole('button', { name: '打开项目子智能体定义目录' }))
  await waitFor(() => expect(revealAgentDir).toHaveBeenCalledWith({ cwd: 'C:/work/a' }))
})

it('用户作用域下的读写删除不带 cwd 与 scope，打开的是用户定义目录', async () => {
  const { request, revealAgentDir } = setup()
  useProjectStore.setState({ projects: [{ id: 'a', name: '甲项目', cwds: ['C:/work/a'], createdAt: 1 }] })
  render(<AgentSection />)
  fireEvent.click(await screen.findByRole('button', { name: '编辑 mine' }))
  const form = await screen.findByRole('form', { name: '编辑 mine' })
  expect(request).toHaveBeenCalledWith('agents.read', { name: 'mine' })
  expect(screen.getByText('本机 · 用户')).toBeInTheDocument()
  fireEvent.click(within(form).getByRole('button', { name: '保存' }))
  await screen.findByText('mine')
  expect(request).toHaveBeenCalledWith('agents.save', { name: 'mine', description: '用户自有审查者', body: '只读审查正文。' })
  fireEvent.click(screen.getByRole('button', { name: '打开子智能体定义目录' }))
  await waitFor(() => expect(revealAgentDir).toHaveBeenCalledWith(undefined))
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
