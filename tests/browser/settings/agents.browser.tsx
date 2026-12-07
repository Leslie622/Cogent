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
/** 项目 .cogent/agents 里的一枚：可编辑删除。项目名故意取长，看编辑器顶栏的截断 */
const projectAgent: AgentDefinitionSummary = { name: 'deploy-check', description: '核对部署脚本与配置，只读检查后给出结论。', source: 'project', enabled: true, color: 'orange', tools: ['read', 'bash'] }
const projectName = '子智能体完整链路（名称故意取得很长的示例仓库，用来看顶栏截断）'
const config = { disabled: [], defaultBackground: true, limits: { maxDepth: 1, maxActivePerSession: 8, maxRunningPerSession: 4, maxRunningGlobal: 16, maxTurns: 30 } }
Object.defineProperty(window, 'cogent', { value: {
  engineRequest: (method: string, params: Record<string, unknown>) => Promise.resolve().then(() => {
    // 带 cwd = 项目视图：用户级与项目里的定义都出现
    if (method === 'agents.list') return { agents: params.cwd === undefined ? agents : [...builtin, user, projectAgent], errors: [] }
    if (method === 'agents.config.get') return config
    if (method === 'agents.config.set') return config
    if (method === 'agents.read') return params.name === 'deploy-check'
      ? { ...projectAgent, body: '你是部署检查员。\n\n只读核对脚本与配置，按影响排序列出问题。' }
      : { ...user, body: '你是一位代码审查者。\n\n先阅读上下文，再核对实现与测试。按影响排序列出可复现的问题。', injectAgentsMd: true }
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
useProjectStore.setState({ projects: [{ id: 'p', name: projectName, cwds: ['D:/work/example'], createdAt: 1 }] })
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
  const overflow = [...document.querySelectorAll<HTMLElement>('button,input,textarea,h2,h3,[data-agent-face]')].filter(element => {
    const rect = element.getBoundingClientRect()
    return rect.width > 0 && (rect.left < -1 || rect.right > innerWidth + 1)
  }).map(element => element.getAttribute('aria-label') ?? element.textContent)
  if (document.documentElement.scrollWidth > innerWidth + 1 || overflow.length > 0) throw new Error(`横向溢出：${JSON.stringify(overflow)}`)
  return { width: innerWidth, height: document.documentElement.scrollHeight, overflow: 0 }
}

/** nonce 进场景键：同一主题与数据下再调一次即整页重挂，收掉上一场景留下的浮层。 */
async function show(dark: boolean, installed: boolean, nonce = 0) {
  mixed = installed
  agents = structuredClone(mixed ? [...builtin, user, { name: 'bundled:pdf:review', description: '核对 PDF 文档的内容与引用。', source: 'plugin', pluginId: 'bundled:pdf', readonly: true, enabled: true }] : builtin)
  document.documentElement.classList.toggle('dark', dark)
  const scene = `${dark}-${installed}-${nonce}`
  root.render(<main data-scene={scene} className="min-h-screen bg-background text-foreground"><AgentSection key={scene} /></main>)
  await ready(`main[data-scene="${scene}"] section[aria-label="已安装 ${installed ? 1 : 0}"]`)
  await document.fonts.ready
  await frame()
  for (const avatar of document.querySelectorAll<HTMLElement>('[data-agent-face]')) {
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

/** 点开模型菜单（与输入框同一个面板）：target = 列表行或表单；submenu = 再钻入提供商子列表。
    浮层按自身矩形查横向溢出，返回各层的位置与行数供报告核对。 */
async function modelMenu(target: 'row' | 'form', submenu: boolean) {
  const trigger = document.querySelector<HTMLButtonElement>(target === 'row' ? 'button[aria-label="general 模型"]' : 'form button[aria-label="模型"]')
  if (trigger === null) throw new Error('未找到模型菜单触发钮')
  trigger.scrollIntoView({ block: 'center' })
  trigger.click()
  await ready('[role="menu"]')
  if (submenu) {
    const sub = document.querySelector<HTMLElement>('[role="menu"] [data-slot="dropdown-menu-sub-trigger"]')
    if (sub === null) throw new Error('未找到提供商子菜单触发行')
    sub.dispatchEvent(new PointerEvent('pointermove', { pointerType: 'mouse', bubbles: true }))
    sub.click()
    for (let attempt = 0; attempt < 240 && document.querySelectorAll('[role="menu"]').length < 2; attempt++) await frame()
  }
  await new Promise(resolve => setTimeout(resolve, 300))
  const layers = [...document.querySelectorAll<HTMLElement>('[role="menu"]')].map(element => {
    const rect = element.getBoundingClientRect()
    return { left: Math.round(rect.left), right: Math.round(rect.right), items: element.querySelectorAll('[role="menuitem"]').length }
  })
  if (layers.length !== (submenu ? 2 : 1)) throw new Error(`浮层数量不对：${JSON.stringify(layers)}`)
  if (layers.some(layer => layer.left < -1 || layer.right > innerWidth + 1)) throw new Error(`浮层横向溢出：${JSON.stringify(layers)}`)
  return { width: innerWidth, layers }
}

/** 切到项目作用域再开编辑器：target = 在项目里新建，或编辑项目 .cogent/agents 里那一枚。
    返回顶栏存放位置文案是否被截断——窄窗下长项目名应当省略，不能把「返回列表」挤出去。 */
async function project(target: 'new' | 'edit') {
  document.querySelector<HTMLButtonElement>('button[aria-label="作用域"]')!.click()
  await ready('[role="menu"]')
  // 作用域菜单有两个子菜单（本机、项目）：按文字取「项目」那一行，不能取第一个
  const sub = [...document.querySelectorAll<HTMLElement>('[role="menu"] [data-slot="dropdown-menu-sub-trigger"]')].find(node => node.textContent === '项目')
  if (sub === undefined) throw new Error('未找到「项目」子菜单')
  sub.dispatchEvent(new PointerEvent('pointermove', { pointerType: 'mouse', bubbles: true }))
  sub.click()
  let item: HTMLElement | undefined
  for (let attempt = 0; attempt < 240 && item === undefined; attempt++) {
    item = [...document.querySelectorAll<HTMLElement>('[role="menu"] [role="menuitem"]')].find(node => node.textContent === projectName)
    if (item === undefined) await frame()
  }
  if (item === undefined) throw new Error(`未找到项目菜单项：${JSON.stringify([...document.querySelectorAll('[role="menu"]')].map(menu => menu.textContent))}`)
  item.click()
  await ready('section[aria-label="已安装 2"]')
  await frame()
  const trigger = target === 'edit'
    ? document.querySelector<HTMLButtonElement>('button[aria-label="编辑 deploy-check"]')
    : [...document.querySelectorAll<HTMLButtonElement>('button')].find(button => button.textContent === '新建')
  if (trigger === undefined || trigger === null) throw new Error('未找到编辑入口')
  trigger.click()
  await ready('form')
  await frame()
  const label = document.querySelector<HTMLElement>('[data-editor-location]')!
  // 第一个子元素是图标：量的是里层那段文本
  const text = label.querySelector<HTMLElement>('.truncate')!
  const back = [...document.querySelectorAll<HTMLElement>('button')].find(button => button.textContent === '返回列表')!
  const backRect = back.getBoundingClientRect()
  const labelRect = label.getBoundingClientRect()
  if (backRect.left < -1 || labelRect.left < backRect.right) throw new Error('顶栏的返回按钮与存放位置重叠')
  // 一行 text-xs 高 16px；超过 24px 即换行（旁边的按钮带内边距，不能拿它当基线）
  if (labelRect.height > 24) throw new Error(`顶栏的存放位置换了行：高 ${labelRect.height}`)
  return { ...geometry(), location: text.textContent, truncated: text.scrollWidth > text.clientWidth + 1 }
}

declare global { interface Window { agentSettingsHarness: { show: typeof show; editor: typeof editor; limits: typeof limits; modelMenu: typeof modelMenu; project: typeof project } } }
window.agentSettingsHarness = { show, editor, limits, modelMenu, project }
