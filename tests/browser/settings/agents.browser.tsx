/** 子智能体设置真实渲染夹具：独立内存配置，不连接用户 Host；覆盖空态、各来源、编辑器与窄窗。 */
import { createRoot } from 'react-dom/client'
import { AgentSection } from '@/features/settings/agents/AgentSection'
import { useEngineStore } from '@/stores/engine'
import { useProjectStore } from '@/stores/project'
import { startScrollFadeEdges } from '@/lib/scroll-fade'
import type { AgentDefinitionSummary, AgentSaveParams, ModelSummary } from '@/env.d'
import '@/globals.css'

let mixed = false
let agents: AgentDefinitionSummary[] = []
const models: ModelSummary[] = [
  { id: 'claude-sonnet-4-5', name: 'Sonnet', provider: 'anthropic', reasoning: true, thinkingLevels: ['off', 'low', 'medium', 'high'], contextWindow: 200_000, maxTokens: 32_000 },
  { id: 'glm-5.3', name: 'GLM', provider: 'custom/gateway', reasoning: true, thinkingLevels: ['off', 'low', 'high', 'max'], contextWindow: 200_000, maxTokens: 32_000 }
]
const builtin: AgentDefinitionSummary[] = [
  { name: 'general', description: '通用子智能体：继承主智能体的全部工具，适合需要读改文件或运行命令的独立子任务。', source: 'builtin', readonly: true, enabled: true, model: 'custom/gateway/glm-5.3', thoughtLevel: 'high', color: 'blue' },
  { name: 'explore', description: '只读探索：快速定位实现、梳理调用关系，不修改文件。', source: 'builtin', readonly: true, enabled: true, tools: ['read', 'grep', 'find', 'ls', 'tool_search'], color: 'cyan' }
]
const user: AgentDefinitionSummary = { name: 'code-reviewer', description: '审查代码与测试覆盖，给出有文件出处的修改建议。', source: 'user', enabled: true, color: 'purple', tools: ['read', 'grep', 'find'], model: 'anthropic/claude-sonnet-4-5', thoughtLevel: 'high' }
const config = { disabled: [], defaultBackground: true, limits: { maxDepth: 1, maxActivePerSession: 8, maxRunningPerSession: 4, maxRunningGlobal: 16, maxTurns: 30 } }
Object.defineProperty(window, 'cogent', { value: {
  engineRequest: (method: string, params: Record<string, unknown>) => Promise.resolve().then(() => {
    if (method === 'agents.list') return { agents, errors: [] }
    if (method === 'agents.config.get') return config
    if (method === 'agents.config.set') return config
    if (method === 'agents.read') return { ...user, body: '你是一位代码审查者。\n\n先阅读上下文，再核对实现与测试。按影响排序列出可复现的问题。', injectAgentsMd: true }
    if (method === 'agents.save') {
      const saved = params as unknown as AgentSaveParams
      agents = [...agents.filter(agent => agent.name !== saved.name), { name: saved.name, description: saved.description, source: 'user', enabled: true, ...(saved.color && { color: saved.color }), ...(saved.model && { model: saved.model }) }]
      return { ok: true }
    }
    if (method === 'agents.setModelOverride') { agents = agents.map(agent => agent.name === params.name ? { ...agent, model: params.model as string, thoughtLevel: params.thoughtLevel as string, modelOverride: { model: params.model as string } } : agent); return { ok: true } }
    return { ok: true }
  }),
  onEngineEvent: () => () => {}, revealAgentDir: () => Promise.resolve({ ok: true })
} })
useEngineStore.setState({ models, keyConfigured: { anthropic: true, 'custom/gateway': true }, customProviders: [] })
useProjectStore.setState({ projects: [] })
const root = createRoot(document.getElementById('root')!)
startScrollFadeEdges()
const frame = () => new Promise<void>(resolve => requestAnimationFrame(() => resolve()))

async function ready(selector: string) {
  for (let attempt = 0; attempt < 240; attempt++) {
    const element = document.querySelector<HTMLElement>(selector)
    if (element !== null) return element
    await frame()
  }
  throw new Error(`未找到 ${selector}`)
}

function geometry() {
  const overflow = [...document.querySelectorAll<HTMLElement>('button,input,textarea,h2,h3,[data-agent-avatar]')].filter(element => {
    const rect = element.getBoundingClientRect()
    return rect.width > 0 && (rect.left < -1 || rect.right > innerWidth + 1)
  }).map(element => element.getAttribute('aria-label') ?? element.textContent)
  if (document.documentElement.scrollWidth > innerWidth + 1 || overflow.length > 0) throw new Error(`横向溢出：${JSON.stringify(overflow)}`)
  return { width: innerWidth, height: document.documentElement.scrollHeight, overflow: 0 }
}

async function show(dark: boolean, installed: boolean) {
  mixed = installed
  agents = structuredClone(mixed ? [...builtin, user, { name: 'bundled:pdf:review', description: '核对 PDF 文档的内容与引用。', source: 'plugin', pluginId: 'bundled:pdf', readonly: true, enabled: true }] : builtin)
  document.documentElement.classList.toggle('dark', dark)
  const scene = `${dark}-${installed}`
  root.render(<main data-scene={scene} className="min-h-screen bg-background text-foreground"><AgentSection key={scene} /></main>)
  await ready(`main[data-scene="${scene}"] section[aria-label="已安装 ${installed ? 1 : 0}"]`)
  await document.fonts.ready
  await frame()
  for (const avatar of document.querySelectorAll<HTMLElement>('[data-agent-avatar]')) {
    const section = avatar.closest('section')!
    if (Math.abs(avatar.getBoundingClientRect().left - section.getBoundingClientRect().left) > 1) throw new Error('头像与分组标题未对齐')
  }
  return geometry()
}

async function editor(edit: boolean) {
  const label = edit ? '编辑 code-reviewer' : '新建子智能体'
  const trigger = document.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`) ?? [...document.querySelectorAll<HTMLButtonElement>('button')].find(button => button.textContent === label)
  if (trigger === undefined) throw new Error('未找到编辑入口')
  trigger.click()
  await ready('form')
  await frame()
  return geometry()
}

async function limits() {
  const trigger = [...document.querySelectorAll<HTMLButtonElement>('button')].find(button => button.textContent === '运行设置')!
  trigger.click()
  await ready('input[aria-label="委派深度"]')
  await new Promise(resolve => setTimeout(resolve, 400))
  return geometry()
}

declare global { interface Window { agentSettingsHarness: { show: typeof show; editor: typeof editor; limits: typeof limits } } }
window.agentSettingsHarness = { show, editor, limits }
