/** 设置页分组回归与离屏验收共用的数据，只使用内存定义。 */
import type { PluginDescriptor, SkillSummary } from '@/env.d'
import type { McpServerSummary } from '@shared/mcp'

export function plugin(name: string, sourceKind: PluginDescriptor['sourceKind'] = 'bundled'): PluginDescriptor {
  const pluginId = sourceKind === 'dev' ? `dev:12345678:${name}` : `${sourceKind}:${name}`
  return {
    pluginId, name, sourceKind, version: '1.0.0', manifestFormat: 'agent-plugins-1.0',
    description: `${name} 生产与协同审阅`, root: `C:/plugins/${pluginId}`, dataDir: `C:/data/${pluginId}`,
    skills: [], mcpServers: [], surfaces: [], diagnostics: [], enabled: true, userDisabled: false,
    builtin: sourceKind === 'bundled', uninstallable: sourceKind === 'local'
  }
}

export const officePlugins = ['documents', 'pdf', 'presentations', 'spreadsheets'].map((name) => plugin(name))

export function skill(name: string, pluginId?: string): SkillSummary {
  const scope = pluginId?.startsWith('bundled:') === true ? 'bundled' : 'user'
  return {
    name, pluginId, scope, origin: pluginId === undefined ? 'cogent' : 'plugin',
    description: '创建、编辑与审阅文件，保留原有格式并验证生成结果。',
    path: `C:/skills/${pluginId ?? 'user'}/${name}/SKILL.md`, baseDir: `C:/skills/${pluginId ?? 'user'}/${name}`,
    manualOnly: false, enabled: true, userDisabled: false, readonly: pluginId !== undefined
  }
}

export const officeSkills = [
  ...['docx', 'docx-viewer'].map((name) => skill(name, 'bundled:documents')),
  ...['pdf', 'pdf-viewer'].map((name) => skill(name, 'bundled:pdf')),
  ...['pptx', 'pptx-viewer'].map((name) => skill(name, 'bundled:presentations')),
  ...['xlsx', 'xlsx-viewer'].map((name) => skill(name, 'bundled:spreadsheets')),
  { ...skill('skill-creator'), scope: 'bundled' as const, origin: 'bundled' as const, readonly: true }
]

export function server(key: string, pluginId?: string): McpServerSummary {
  const name = pluginId === undefined ? key : `plugin__${pluginId.replaceAll(':', '_')}_abcd12__${key}`
  return {
    name, pluginId, pluginServerKey: pluginId === undefined ? undefined : key,
    type: 'stdio', detail: 'node C:/plugins/server.mjs', enabled: true, trusted: true,
    origin: pluginId === undefined ? 'user' : 'plugin', exposure: 'deferred',
    def: { name, type: 'stdio', command: 'node', args: ['C:/plugins/server.mjs'], extraFields: { vendor: true } },
    runtime: { name, poolKey: `global:${name}`, state: 'connected', tools: [], resourcesCount: 0, promptsCount: 0, updatedAt: '2026-12-02T00:00:00Z' }
  }
}

const officeFormats = ['docx', 'pdf', 'pptx', 'xlsx']
export const officeServers = officePlugins.map((item, index) => {
  const entry = server('office', item.pluginId)
  return { ...entry, runtime: { ...entry.runtime!, serverInfo: { name: `cogent-${officeFormats[index]}`, version: '1.1.0' } } }
})
