/** 来源分组、同名身份、插件组件只读与用户 MCP 保存边界的行为回归。 */
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { PluginsSection } from '@/features/settings/plugins/PluginsSection'
import { McpSection } from '@/features/settings/mcp/McpSection'
import { SkillSection } from '@/features/settings/skills/SkillSection'
import { useChatStore } from '@/stores/chat'
import { useProjectStore } from '@/stores/project'
import { useSettingsStore } from '@/stores/settings'
import type { EngineEvent, PluginDescriptor, SkillSummary } from '@/env.d'
import type { McpServerSummary } from '@shared/mcp'
import { officePlugins, officeServers, officeSkills, plugin, server, skill } from './capabilities-fixture'
import { pickScope } from './scope-menu'

const initialChat = useChatStore.getState()
const initialProjects = useProjectStore.getState()
const initialSettings = useSettingsStore.getState()
beforeEach(() => {
  useChatStore.setState({ activeSessionId: null, sessions: [] })
  useProjectStore.setState({ projects: [] })
})
afterEach(() => {
  cleanup()
  useChatStore.setState(initialChat, true)
  useProjectStore.setState(initialProjects, true)
  useSettingsStore.setState(initialSettings, true)
  vi.unstubAllGlobals()
})

function setup({ plugins = officePlugins, skills = officeSkills, servers = officeServers }: {
  plugins?: PluginDescriptor[]; skills?: SkillSummary[]; servers?: McpServerSummary[]
} = {}) {
  const listeners = new Set<(event: EngineEvent) => void>()
  const request = vi.fn((method: string) => {
    if (method === 'plugins.list') return Promise.resolve({ plugins, errors: [] })
    if (method === 'skills.list') return Promise.resolve({ skills, errors: [], stateErrors: [] })
    if (method === 'skills.read') return Promise.resolve({ description: '技能查看说明', body: '技能正文内容', whenToUse: '需要创建或编辑技能时', resourceFiles: [] })
    if (method === 'mcp.list') return Promise.resolve({ servers, errors: [] })
    if (method === 'mcp.resources.list') return Promise.resolve({ resources: [], resourceTemplates: [] })
    if (method === 'mcp.prompts.list') return Promise.resolve({ prompts: [] })
    return Promise.resolve({ ok: true })
  })
  vi.stubGlobal('cogent', {
    engineRequest: request,
    onEngineEvent: (listener: (event: EngineEvent) => void) => { listeners.add(listener); return () => listeners.delete(listener) },
    installPlugin: vi.fn(), revealPluginDir: vi.fn(), importSkills: vi.fn(), exportSkill: vi.fn()
  })
  return { request, emit: (event: EngineEvent) => { for (const listener of listeners) listener(event) } }
}

it('插件按已安装、开发目录与内置分区；同名本地包保持自己的名称与开关身份', async () => {
  const { request } = setup({ plugins: [...officePlugins, plugin('documents', 'local'), plugin('workbench', 'dev')] })
  render(<PluginsSection />)
  const builtins = await screen.findByRole('region', { name: '内置 4' })
  const installed = screen.getByRole('region', { name: '已安装 1' })
  expect(within(installed).getByText('documents')).toBeVisible()
  expect(within(installed).queryByText('Word 文档')).not.toBeInTheDocument()
  expect(within(builtins).getByText('Word 文档')).toBeVisible()
  expect(builtins.querySelectorAll('[data-capability-icon]')).toHaveLength(4)
  expect(within(builtins).queryByText('1.0.0')).not.toBeInTheDocument()
  expect(screen.queryByText(/开放插件分发|Agent Plugins 1.0.0/)).not.toBeInTheDocument()
  expect(screen.getByRole('region', { name: '项目开发目录 1' })).toBeVisible()
  fireEvent.click(within(builtins).getByRole('button', { name: '详情 Word 文档' }))
  expect(within(builtins).getByText('bundled:documents')).toBeVisible()
  fireEvent.click(within(builtins).getByRole('switch', { name: 'documents 启用' }))
  await waitFor(() => expect(request).toHaveBeenCalledWith('plugins.setEnabled', { pluginId: 'bundled:documents', scope: 'user', value: 'disabled' }))
})

it('只有内置插件时已安装为零，仍有安装与刷新入口', async () => {
  setup()
  render(<PluginsSection />)
  expect(await screen.findByRole('region', { name: '已安装 0' })).toBeVisible()
  expect(screen.getByText('尚未安装插件')).toBeVisible()
  expect(screen.getByRole('button', { name: '安装目录' })).toBeEnabled()
  expect(screen.getByRole('button', { name: '安装 ZIP' })).toBeEnabled()
  expect(screen.getByRole('button', { name: '刷新' })).toBeEnabled()
  expect(screen.getByRole('region', { name: '内置 4' })).toBeVisible()
})

it('插件携带的子智能体计入组件摘要，详情里列出名字、描述与限定名；没有时不出这一块', async () => {
  setup({ plugins: [...officePlugins, { ...plugin('team', 'local'), agents: [
    { name: 'reviewer', qualifiedRef: 'local:team:reviewer', description: '审查改动', path: 'C:/plugins/local-team/agents/reviewer.md' },
    { name: 'lint', qualifiedRef: 'local:team:lint', path: 'C:/plugins/local-team/agents/lint.md' }
  ] }] })
  render(<PluginsSection />)
  const installed = await screen.findByRole('region', { name: '已安装 1' })
  fireEvent.click(within(installed).getByRole('button', { name: '详情 team' }))
  expect(within(installed).getByText('2 子智能体')).toBeVisible()
  expect(within(installed).getByText('子智能体（2）')).toBeVisible()
  expect(within(installed).getByText('审查改动').parentElement).toHaveTextContent('reviewer审查改动限定名 local:team:reviewer')
  expect(within(installed).getByText('限定名 local:team:lint')).toBeVisible()
  const builtins = screen.getByRole('region', { name: '内置 4' })
  fireEvent.click(within(builtins).getByRole('button', { name: '详情 Word 文档' }))
  expect(within(builtins).queryByText(/子智能体/)).not.toBeInTheDocument()
})

it('技能按插件身份分组，独立内置技能单列，中文所属插件名称可搜索', async () => {
  const skills = [...officeSkills, skill('my-note'), skill('local-docx', 'local:documents')]
  setup({ skills })
  render(<SkillSection />)
  const installed = await screen.findByRole('region', { name: '已安装 1' })
  expect(within(installed).getByText('my-note')).toBeVisible()
  expect(within(installed).queryByText('docx')).not.toBeInTheDocument()
  const docs = screen.getByRole('region', { name: 'Word 文档 2' })
  expect(within(docs).getByText('docx')).toBeVisible()
  expect(docs.querySelectorAll('[data-capability-icon="documents"]')).toHaveLength(2)
  const local = screen.getByRole('region', { name: 'documents 1' })
  expect(local.querySelector('[data-capability-icon="skill"]')).not.toBeNull()
  expect(screen.getByRole('region', { name: '内置 1' }).querySelector('[data-capability-icon="skill-creator"]')).not.toBeNull()
  fireEvent.change(screen.getByPlaceholderText('搜索技能'), { target: { value: '电子表格' } })
  expect(screen.getByRole('region', { name: '电子表格 2' })).toBeVisible()
  expect(screen.queryByRole('region', { name: 'Word 文档 2' })).not.toBeInTheDocument()
})

it('只有内置技能时不占已安装计数；插件变动会刷新技能列表', async () => {
  const { request, emit } = setup()
  render(<SkillSection />)
  expect(await screen.findByRole('region', { name: '已安装 0' })).toBeVisible()
  expect(screen.getByText('尚未安装技能')).toBeVisible()
  expect(screen.getByRole('region', { name: 'Word 文档 2' })).toBeVisible()
  const reads = request.mock.calls.filter(([method]) => method === 'skills.list').length
  await act(async () => {
    emit({ method: 'plugins.changed', params: { reason: 'disabled', pluginId: 'bundled:documents' } })
    await Promise.resolve()
  })
  expect(request.mock.calls.filter(([method]) => method === 'skills.list')).toHaveLength(reads + 1)
})

it('查看内置技能时正文只读但可聚焦复制，底部关闭保持可用', async () => {
  setup()
  render(<SkillSection />)
  fireEvent.click(await screen.findByRole('button', { name: '查看 skill-creator' }))
  const dialog = await screen.findByRole('dialog', { name: '查看技能 · skill-creator' })
  const body = within(dialog).getByRole('textbox', { name: '技能正文' })
  expect(body).toHaveValue('技能正文内容')
  expect(body).toHaveAttribute('readonly')
  expect(body).not.toBeDisabled()
  expect(within(dialog).queryByRole('button', { name: '保存' })).not.toBeInTheDocument()
  fireEvent.click(within(dialog).getByRole('button', { name: '关闭' }))
  await waitFor(() => expect(dialog).not.toBeInTheDocument())
})

it('MCP 插件服务单列并显示短名称、状态与同一图标；用户保存不写入插件定义', async () => {
  const direct = server('my-server')
  const managed = officeServers[0]
  const { request } = setup({ servers: [direct, managed] })
  render(<McpSection />)
  const installed = await screen.findByRole('region', { name: '已安装 1' })
  expect(within(installed).getByText('my-server')).toBeVisible()
  const docs = screen.getByRole('region', { name: 'Word 文档 1' })
  expect(within(docs).getByText('cogent-docx')).toBeVisible()
  expect(within(docs).getByText('已连接')).toBeVisible()
  expect(within(docs).queryByText(managed.detail)).not.toBeInTheDocument()
  expect(docs.querySelector('[data-capability-icon="documents"]')).not.toBeNull()
  expect(within(docs).queryByRole('switch')).not.toBeInTheDocument()
  expect(within(docs).queryByRole('button', { name: `编辑 ${managed.name}` })).not.toBeInTheDocument()
  fireEvent.click(within(installed).getByRole('switch', { name: 'my-server 启用' }))
  await waitFor(() => expect(request).toHaveBeenCalledWith('mcp.sync', { servers: [{ ...direct.def, enabled: false }] }))
  fireEvent.click(within(docs).getByRole('button', { name: `详情 ${managed.name}` }))
  expect(await within(docs).findByText('服务器默认暴露档')).toBeVisible()
  expect(within(docs).queryByRole('combobox')).not.toBeInTheDocument()
  fireEvent.click(within(docs).getByRole('button', { name: '管理插件' }))
  expect(useSettingsStore.getState().section).toBe('plugins')
})

it('只有插件 MCP 时已安装为零，仍能新建并按中文所属插件名称搜索', async () => {
  setup()
  render(<McpSection />)
  expect(await screen.findByRole('region', { name: '已安装 0' })).toBeVisible()
  expect(screen.getByText('尚未安装 MCP 服务器')).toBeVisible()
  expect(screen.getByRole('button', { name: '新建' })).toBeEnabled()
  fireEvent.change(screen.getByPlaceholderText('搜索 MCP 服务器'), { target: { value: '电子表格' } })
  expect(screen.getByRole('region', { name: '电子表格 1' })).toBeVisible()
  expect(screen.queryByRole('region', { name: 'Word 文档 1' })).not.toBeInTheDocument()
})

it('四个 office 配置键显示各自自报名称；断连时内置名称稳定，同名本地包不认领内置身份', async () => {
  const local = server('office', 'local:documents')
  setup({ servers: [...officeServers.map((entry) => ({ ...entry, runtime: undefined })), local] })
  render(<McpSection />)
  for (const name of ['cogent-docx', 'cogent-pdf', 'cogent-pptx', 'cogent-xlsx']) expect(await screen.findByText(name)).toBeVisible()
  expect(within(screen.getByRole('region', { name: 'documents 1' })).getByText('office')).toBeVisible()
  fireEvent.change(screen.getByPlaceholderText('搜索 MCP 服务器'), { target: { value: 'cogent-pdf' } })
  expect(screen.getByRole('region', { name: 'PDF 1' })).toBeVisible()
  expect(screen.queryByRole('region', { name: 'Word 文档 1' })).not.toBeInTheDocument()
})

it.each(['编辑', '删除', '导入'] as const)('用户 MCP %s只保存直接配置，不复制插件投影', async (action) => {
  const direct = server('my-server')
  const { request } = setup({ servers: [direct, officeServers[0]] })
  render(<McpSection />)
  const installed = await screen.findByRole('region', { name: '已安装 1' })
  fireEvent.click(within(installed).getByRole('button', { name: action === '导入' ? '导入' : `${action} my-server` }))
  if (action === '编辑') {
    const dialog = await screen.findByRole('dialog', { name: '编辑 MCP 服务器' })
    fireEvent.change(within(dialog).getByDisplayValue('node'), { target: { value: 'node-updated' } })
    fireEvent.click(within(dialog).getByRole('button', { name: '保存' }))
    await waitFor(() => expect(request).toHaveBeenCalledWith('mcp.sync', { servers: [expect.objectContaining({ name: direct.name, command: 'node-updated', extraFields: { vendor: true } })] }))
  } else if (action === '删除') {
    expect(request).not.toHaveBeenCalledWith('mcp.sync', expect.anything())
    fireEvent.click(screen.getByRole('button', { name: '确认删除' }))
    await waitFor(() => expect(request).toHaveBeenCalledWith('mcp.sync', { servers: [] }))
  } else {
    const dialog = await screen.findByRole('dialog', { name: '导入 MCP 服务器' })
    fireEvent.change(within(dialog).getByLabelText('导入配置 JSON'), { target: { value: JSON.stringify({ mcpServers: { imported: { command: 'node' } } }) } })
    fireEvent.click(within(dialog).getByRole('button', { name: '导入' }))
    await waitFor(() => expect(request).toHaveBeenCalledWith('mcp.sync', { servers: [direct.def, expect.objectContaining({ name: 'imported', command: 'node' })] }))
  }
})

it('项目档的插件 MCP 仍按注册名写覆盖，不改插件定义或用户文件', async () => {
  const { request } = setup()
  useProjectStore.setState({ projects: [{ id: 'p', name: '项目一', cwds: ['C:/workspace'], createdAt: 1 }] })
  render(<McpSection />)
  await pickScope('项目一')
  const name = officeServers[0].name
  fireEvent.click(await screen.findByRole('switch', { name: `${name} 启用` }))
  await waitFor(() => expect(request).toHaveBeenCalledWith('mcp.override', { cwd: 'C:/workspace', name, enabled: false }))
  expect(request).not.toHaveBeenCalledWith('mcp.sync', expect.anything())
})
