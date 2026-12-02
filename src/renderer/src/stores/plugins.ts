/**
 * 插件注册表的渲染层投影（docs/模块/插件座.md）：只缓存插件座 `plugins.list` 的合并视图，供文件打开路由
 * （办公格式 → 协同面板）与设置页以外的入口消费。`plugins.changed` 事件到达即重拉；用户/项目作用域各自一份。
 */
import { create } from 'zustand'
import type { PluginDescriptor, PluginSurface } from '@/env.d'

export type OfficeFormat = 'pdf' | 'documents' | 'presentations' | 'spreadsheets'
export interface OfficeRoute { format: OfficeFormat; pluginId: string; surface: PluginSurface }

interface PluginState {
  byScope: Record<string, PluginDescriptor[]>
  /** 作用域键 → 协同面板路由表（已启用且有面板的内置办公插件） */
  routes: Partial<Record<string, Partial<Record<OfficeFormat, OfficeRoute>>>>
  loaded: Record<string, boolean>
  load: (scopeKey: string, params: { cwd?: string; projectId?: string }) => Promise<void>
}

const OFFICE_FORMATS: readonly OfficeFormat[] = ['pdf', 'documents', 'presentations', 'spreadsheets']

function routesOf(plugins: PluginDescriptor[]): Partial<Record<OfficeFormat, OfficeRoute>> {
  const routes: Partial<Record<OfficeFormat, OfficeRoute>> = {}
  for (const plugin of plugins) {
    if (!plugin.enabled || plugin.sourceKind !== 'bundled') continue
    const format = plugin.name as OfficeFormat
    if (!OFFICE_FORMATS.includes(format) || routes[format] !== undefined) continue
    // 每个办公插件声明一个主面板（id 同插件名或首个 surface）
    const surface = plugin.surfaces.find((s) => s.id === format) ?? plugin.surfaces.at(0)
    if (surface === undefined) continue
    routes[format] = { format, pluginId: plugin.pluginId, surface }
  }
  return routes
}

export const usePluginStore = create<PluginState>((set) => ({
  byScope: {},
  routes: {},
  loaded: {},
  load: async (scopeKey, params) => {
    try {
      const result = await window.cogent.engineRequest('plugins.list', params)
      set((state) => ({ byScope: { ...state.byScope, [scopeKey]: result.plugins }, routes: { ...state.routes, [scopeKey]: routesOf(result.plugins) }, loaded: { ...state.loaded, [scopeKey]: true } }))
    } catch {
      // 插件列表不可用时路由退化为普通预览（不静默切换面板，只是不尝试面板）
      set((state) => ({ loaded: { ...state.loaded, [scopeKey]: true } }))
    }
  }
}))

const EXTENSIONS: Partial<Record<string, OfficeFormat>> = { pdf: 'pdf', docx: 'documents', pptx: 'presentations', xlsx: 'spreadsheets', xlsm: 'spreadsheets' }

/**
 * 文件打开路由表（决定 42：休眠）。对应办公插件启用且有面板时返回协同面板路由。
 * 当前 openFile 不再自动消费它（办公文件一律进 FilePanel）；保留供显式入口或后续方案（docs/计划/会话文档协同.md §9「文件入口路由」）接回。
 */
export function officeRouteFor(scopeKey: string, target: string): OfficeRoute | undefined {
  const ext = target.replace(/[?#].*$/, '').split('.').at(-1)?.toLowerCase() ?? ''
  const format = EXTENSIONS[ext]
  if (format === undefined) return undefined
  return usePluginStore.getState().routes[scopeKey]?.[format]
}

export function scopeKeyOf(selectValue: string, projectCwd: string | undefined): string {
  return JSON.stringify([selectValue, projectCwd])
}
