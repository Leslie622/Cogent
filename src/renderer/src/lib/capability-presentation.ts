/** 设置页的内置能力名称与分组；只按完整来源身份命中，用户同名插件保持自己的名称。 */
import type { McpServerSummary } from '@shared/mcp'
export type CapabilityIconKind = 'documents' | 'pdf' | 'presentations' | 'spreadsheets' | 'skill-creator' | 'im3-guide' | 'im3-mark' | 'files' | 'browser' | 'browser-mark' | 'browser-globe' | 'plugin' | 'mcp' | 'skill'

const BUILTIN_PLUGINS: Partial<Record<string, { name: string; description: string; icon: CapabilityIconKind }>> = {
  'bundled:documents': { name: 'Word 文档', description: '创建、编辑与审阅 Word 文档', icon: 'documents' },
  'bundled:pdf': { name: 'PDF', description: '创建、编辑与审阅 PDF', icon: 'pdf' },
  'bundled:presentations': { name: '演示文稿', description: '创建、编辑与审阅演示文稿', icon: 'presentations' },
  'bundled:spreadsheets': { name: '电子表格', description: '创建、编辑与分析电子表格', icon: 'spreadsheets' }
}

export function pluginPresentation(pluginId: string, name: string, description?: string) {
  return BUILTIN_PLUGINS[pluginId] ?? { name, description, icon: 'plugin' as const }
}

export function capabilityIcon(pluginId: string | undefined, fallback: 'mcp' | 'skill', builtinName?: string): CapabilityIconKind {
  if (pluginId !== undefined) return BUILTIN_PLUGINS[pluginId]?.icon ?? fallback
  if (builtinName === 'skill-creator') return 'skill-creator'
  if (builtinName === 'im3-guide') return 'im3-guide'
  return fallback
}

const BUILTIN_MCP_NAMES: Partial<Record<string, string>> = {
  'bundled:documents': 'cogent-docx', 'bundled:pdf': 'cogent-pdf',
  'bundled:presentations': 'cogent-pptx', 'bundled:spreadsheets': 'cogent-xlsx'
}

/** 用户配置名保持原样；插件优先展示服务自报名称，随包 office 键在连接前也有稳定名称。 */
export function mcpDisplayName(server: McpServerSummary): string {
  if (server.origin !== 'plugin') return server.name
  return server.runtime?.serverInfo?.name
    ?? (server.pluginServerKey === 'office' && server.pluginId !== undefined ? BUILTIN_MCP_NAMES[server.pluginId] : undefined)
    ?? server.pluginServerKey ?? server.name
}

export interface CapabilityGroup<T> {
  id: string
  label: string
  items: T[]
}

/** 直接安装项留在上方；插件组件按安装身份分组，随包独立技能放在最后的「内置」。 */
export function groupCapabilities<T>(items: readonly T[], source: (item: T) => { pluginId?: string; bundled?: boolean }) {
  const installed: T[] = []
  const groups = new Map<string, CapabilityGroup<T>>()
  for (const item of items) {
    const { pluginId, bundled } = source(item)
    if (pluginId === undefined && bundled !== true) {
      installed.push(item)
      continue
    }
    const id = pluginId ?? 'bundled-skills'
    let group = groups.get(id)
    if (group === undefined) {
      const label = pluginId === undefined ? '内置' : pluginId === 'plugin' ? '插件' : pluginPresentation(pluginId, pluginId.slice(pluginId.lastIndexOf(':') + 1)).name
      group = { id, label, items: [] }
      groups.set(id, group)
    }
    group.items.push(item)
  }
  return { installed, groups: [...groups.values()].sort((a, b) => Number(a.id.startsWith('bundled')) - Number(b.id.startsWith('bundled'))) }
}
