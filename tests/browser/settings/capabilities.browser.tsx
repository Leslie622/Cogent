/** 三个能力设置页的真实组件验收面；配置仅存于内存，不连接用户 Host。 */
import { createRoot } from 'react-dom/client'
import { PluginsSection } from '@/features/settings/plugins/PluginsSection'
import { McpSection } from '@/features/settings/mcp/McpSection'
import { SkillSection } from '@/features/settings/skills/SkillSection'
import { useChatStore } from '@/stores/chat'
import { useProjectStore } from '@/stores/project'
import { startScrollFadeEdges } from '@/lib/scroll-fade'
import { officePlugins, officeServers, officeSkills, plugin, server, skill } from '../../renderer/features/settings/capabilities-fixture'
import skillCreatorBody from '../../../resources/skills/skill-creator/SKILL.md?raw'
import '@/globals.css'

let mixed = false
const tools = ['open_document', 'import_copy', 'read_document', 'apply_edits', 'export_document', 'render_pages', 'search_document', 'document_info'].map((name, index) => ({
  name, qualifiedName: `mcp__office__${name}`, effectiveExposure: 'deferred' as const,
  description: index === 2 ? '按锚点读取正文：page:N[-M]、p:N[-M]、t:N[/rRcC]、slide:N[-M]、slide:N/shape:ID、SheetA1!A1:D20。返回块锚点和 cursor，公式与缓存值分开。'.repeat(3) : index === 0 ? '从文件入口打开文档，返回可供后续读取和修改的文档标识。' : '处理当前文件并保留现有格式，返回操作结果与文档标识。',
  annotations: index === 1 ? undefined : { readOnlyHint: true },
  inputSchema: { type: 'object', properties: { document_id: { type: 'string', description: '当前文档标识' }, anchor: { type: 'string', description: '目标范围' } }, required: ['document_id'] }
}))
const detailedServers = officeServers.map((item) => ({ ...item, runtime: { ...item.runtime, tools, protocolVersion: '2025-11-25' } }))
Object.defineProperty(window, 'cogent', { value: {
  engineRequest: (method: string) => Promise.resolve().then(() => {
    if (method === 'plugins.list') return { plugins: mixed ? [...officePlugins, plugin('my-plugin', 'local')] : officePlugins, errors: [] }
    if (method === 'skills.list') return { skills: mixed ? [...officeSkills, skill('my-skill')] : officeSkills, errors: [], stateErrors: [] }
    if (method === 'skills.read') return { description: '创建、改进和验证技能，支持正文及附带文件。', body: skillCreatorBody, whenToUse: '需要创建新技能、编写或优化 SKILL.md 时。', argumentHint: '[技能名称或目标场景]', resourceFiles: [] }
    if (method === 'mcp.list') return { servers: mixed ? [...detailedServers, server('my-server')] : detailedServers, errors: [] }
    if (method === 'mcp.resources.list') return { resources: [], resourceTemplates: [] }
    if (method === 'mcp.prompts.list') return { prompts: [] }
    return { ok: true }
  }),
  onEngineEvent: () => () => {}, installPlugin: () => {}, revealPluginDir: () => {}, importSkills: () => {}, exportSkill: () => {}
} })
useChatStore.setState({ activeSessionId: null, sessions: [] })
useProjectStore.setState({ projects: [] })
const root = createRoot(document.getElementById('root')!)
startScrollFadeEdges()
const views = { plugins: PluginsSection, mcp: McpSection, skills: SkillSection }

async function show(page: keyof typeof views, dark: boolean, installed: boolean) {
  mixed = installed
  document.documentElement.classList.toggle('dark', dark)
  const View = views[page]
  const scene = `${page}-${dark}-${installed}`
  const expected = `已安装 ${installed ? 1 : 0}`
  root.render(<main data-scene={scene} className="min-h-screen bg-background text-foreground"><View key={scene} /></main>)
  // 并发 root 的提交与缓存后台刷新都完成后才检查；不能假设两帧内已切到新场景。
  for (let attempt = 0; attempt < 300; attempt++) {
    if (document.querySelector(`main[data-scene="${scene}"] section[aria-label="${expected}"]`) && document.querySelectorAll('[data-capability-icon]').length >= 4) break
    await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()))
  }
  await document.fonts.ready
  await Promise.all([...document.images].map((img) => img.decode()))
  const overflow = [...document.querySelectorAll<HTMLElement>('button,[data-capability-icon],h3')].filter((el) => {
    const r = el.getBoundingClientRect()
    return r.width > 0 && (r.left < -1 || r.right > window.innerWidth + 1)
  }).map((el) => el.getAttribute('aria-label') ?? el.textContent)
  if (document.documentElement.scrollWidth > window.innerWidth + 1 || overflow.length > 0) throw new Error(`横向溢出：${JSON.stringify(overflow)}`)
  if (!document.querySelector(`main[data-scene="${scene}"] section[aria-label="${expected}"]`)) throw new Error(`${scene} 未找到 ${expected}`)
  const iconCount = document.querySelectorAll('[data-capability-icon]').length
  if (iconCount < 4) throw new Error('内置图标缺失')
  const icons = [...document.querySelectorAll<HTMLElement>('[data-capability-icon]')]
  for (const icon of icons) {
    const section = icon.closest('section')!
    if (Math.abs(icon.getBoundingClientRect().left - section.getBoundingClientRect().left) > 1) throw new Error('图标与分组标题左侧未对齐')
  }
  const search = document.querySelector<HTMLInputElement>('input[placeholder^="搜索"]')?.parentElement
  if (search !== undefined && search !== null && search.getBoundingClientRect().width > 257) throw new Error('搜索框超过限定宽度')
  if (page === 'mcp') for (const name of ['cogent-docx', 'cogent-pdf', 'cogent-pptx', 'cogent-xlsx']) {
    if (![...document.querySelectorAll('span')].some((span) => span.textContent === name)) throw new Error(`缺少实际服务名称 ${name}`)
  }
  return { page, dark, installed, width: window.innerWidth, height: document.documentElement.scrollHeight, iconCount, overflow: 0 }
}

const frame = () => new Promise<void>((resolve) => requestAnimationFrame(() => resolve()))
async function disclosure(page: 'plugins' | 'mcp') {
  const trigger = document.querySelector<HTMLButtonElement>('button[aria-label^="详情 "]')!
  trigger.click()
  let panel: HTMLElement | null = null
  for (let i = 0; i < 120; i++) {
    panel = document.getElementById(trigger.getAttribute('aria-controls')!)
    if (panel !== null && panel.getAnimations().length > 0) break
    await frame()
  }
  if (panel === null || panel.getAnimations().length === 0) throw new Error(`${page} 展开没有动画`)
  const openDuration = Number(panel.getAnimations()[0].effect!.getTiming().duration)
  const firstHeight = panel.getBoundingClientRect().height
  await Promise.all(panel.getAnimations().map((animation) => animation.finished))
  const fullHeight = panel.getBoundingClientRect().height
  if (fullHeight <= firstHeight || fullHeight === 0) throw new Error(`${page} 展开高度没有过渡`)
  if (page === 'mcp') {
    const detail = panel.querySelector<HTMLElement>('[data-slot=mcp-details]')!
    if (Math.abs(detail.getBoundingClientRect().left - panel.getBoundingClientRect().left) > 1) throw new Error('详情左侧仍有额外缩进')
    const names = [...detail.querySelectorAll<HTMLElement>('[data-slot=mcp-tool] code')]
    const paragraphs = [...detail.querySelectorAll<HTMLElement>('[data-slot=mcp-tool] > p')]
    if (getComputedStyle(names[0]).fontSize !== getComputedStyle(paragraphs[0]).fontSize) throw new Error('工具名称和说明字号不一致')
    if (Math.abs(names[0].getBoundingClientRect().left - paragraphs[0].getBoundingClientRect().left) > 1) throw new Error('工具名称与说明未对齐')
  }
  trigger.click()
  await frame()
  if (panel.getAnimations().length === 0) throw new Error(`${page} 收起没有动画`)
  const closeDuration = Number(panel.getAnimations()[0].effect!.getTiming().duration)
  if (openDuration < closeDuration * 1.8) throw new Error('展开节奏没有放慢')
  await Promise.all(panel.getAnimations().map((animation) => animation.finished))
  await frame()
  if (panel.isConnected && panel.getBoundingClientRect().height > 1) throw new Error(`${page} 收起后未归零`)
  document.documentElement.style.setProperty('--hover-transition-duration', '0ms')
  trigger.click()
  await frame()
  await frame()
  const instant = document.getElementById(trigger.getAttribute('aria-controls')!)!
  if (instant.getAnimations().length > 0) throw new Error('关闭过渡后仍有展开动画')
  document.documentElement.style.removeProperty('--hover-transition-duration')
  return { page, firstHeight, fullHeight, openDuration, closeDuration, animated: true, motionOff: true }
}

async function parameters() {
  const card = document.querySelector<HTMLElement>('[data-slot=mcp-tool]')!
  const description = card.querySelector<HTMLElement>('p')!
  const before = description.getBoundingClientRect()
  card.querySelector<HTMLButtonElement>('button[aria-label^="查看 "]')!.click()
  for (let i = 0; i < 120 && document.querySelector('[role=dialog]') === null; i++) await frame()
  const dialog = document.querySelector<HTMLElement>('[role=dialog]')!
  if (!dialog.textContent.includes('"document_id"')) throw new Error('参数弹窗缺少 Schema')
  const after = description.getBoundingClientRect()
  if (Math.abs(before.top - after.top) > 1 || Math.abs(before.height - after.height) > 1) throw new Error('参数弹窗移动了列表说明')
  const bounds = dialog.getBoundingClientRect()
  if (bounds.left < 0 || bounds.right > window.innerWidth + 1 || bounds.bottom > window.innerHeight + 1) throw new Error('参数弹窗超出窗口')
  return { listStable: true, dialogFits: true }
}

function hoverTarget() {
  const button = document.querySelector<HTMLButtonElement>('[data-slot=settings-actions] button[data-slot=button]')!
  button.scrollIntoView({ block: 'center' })
  const r = button.getBoundingClientRect()
  return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2), before: getComputedStyle(button).backgroundColor, height: r.height }
}
function hoverColor() {
  return getComputedStyle(document.querySelector('[data-slot=settings-actions] button[data-slot=button]')!).backgroundColor
}

async function skillDialog(mode: 'view' | 'edit') {
  const label = mode === 'view' ? '查看 skill-creator' : '编辑 my-skill'
  document.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`)!.click()
  for (let i = 0; i < 120 && document.querySelector('[role=dialog]') === null; i++) await frame()
  const dialog = document.querySelector<HTMLElement>('[role=dialog]')!
  await Promise.all(dialog.getAnimations().map((animation) => animation.finished))
  const header = dialog.querySelector<HTMLElement>('[data-slot=dialog-header]')!
  const footer = dialog.querySelector<HTMLElement>('[data-slot=dialog-footer]')!
  const scroll = dialog.querySelector<HTMLElement>('[data-slot=skill-dialog-scroll]')!
  const body = dialog.querySelector<HTMLTextAreaElement>('textarea[aria-label="技能正文"]')!
  if (body.disabled || body.readOnly !== (mode === 'view')) throw new Error('技能正文的只读/编辑状态异常')
  const headerTop = header.getBoundingClientRect().top
  const footerTop = footer.getBoundingClientRect().top
  const positions = []
  for (const fraction of [0, 0.5, 1]) {
    scroll.scrollTop = (scroll.scrollHeight - scroll.clientHeight) * fraction
    await frame()
    await frame()
    const top = header.getBoundingClientRect(), bottom = footer.getBoundingClientRect(), popup = dialog.getBoundingClientRect()
    if (Math.abs(top.top - headerTop) > 1 || Math.abs(bottom.top - footerTop) > 1) throw new Error('滚动移动了技能弹窗的头尾')
    if (popup.top < 48 || popup.bottom > window.innerHeight - 15 || bottom.bottom > popup.bottom + 1) throw new Error('技能弹窗头尾超出可见区')
    if (dialog.scrollTop !== 0 || getComputedStyle(dialog).maskImage !== 'none') throw new Error('弹窗整体仍在滚动或渐隐')
    positions.push({ fraction, scrollTop: scroll.scrollTop, headerTop: top.top, footerTop: bottom.top, popupMask: getComputedStyle(dialog).maskImage })
  }
  if (scroll.scrollTop <= 0) throw new Error('长技能正文没有进入中段滚动')
  return { mode, positions, titleVisible: true, footerVisible: true }
}

declare global { interface Window { capabilityHarness: { show: typeof show; disclosure: typeof disclosure; parameters: typeof parameters; skillDialog: typeof skillDialog; hoverTarget: typeof hoverTarget; hoverColor: typeof hoverColor } } }
window.capabilityHarness = { show, disclosure, parameters, skillDialog, hoverTarget, hoverColor }
