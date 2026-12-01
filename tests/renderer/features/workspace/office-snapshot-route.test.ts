/** 决定 42：办公文件打开一律进 FilePanel，协同面板休眠；路由表保留但 openFile 不消费。 */
import { beforeEach, expect, it, vi } from 'vitest'
vi.mock('@/stores/plugins', () => ({ officeRouteFor: () => ({ pluginId: 'bundled:pdf', surface: { id: 'pdf', serverName: 'office', resourceUri: 'ui://pdf/panel.html' } }) }))
import { useWorkspaceStore } from '@/stores/workspace'
beforeEach(() => { useWorkspaceStore.getState().reset(); useWorkspaceStore.getState().setScope('s') })
it('当前文件与带 outputTarget 的交付版本都进 FilePanel，即使插件启用且有面板路由', () => {
  const store = useWorkspaceStore.getState(), scope = { sessionId: 's', refs: [] }
  const current = store.openFile({ scope, target: 'report.pdf' }, 's')
  const snapshot = store.openFile({ scope, target: 'report.pdf', outputTarget: { sessionId: 's', turnId: 't', outputId: 'o', revision: 1, version: 'delivery' } }, 's')
  const tabs = useWorkspaceStore.getState().scopes.s.tabs
  expect(tabs.find(tab => tab.id === current)?.kind).toBe('file')
  expect(tabs.find(tab => tab.id === snapshot)?.kind).toBe('file')
})
it('协同面板仍可由显式入口打开（surface / tool-result），file-source 由调用方传入', () => {
  const store = useWorkspaceStore.getState(), scope = { sessionId: 's', refs: [] }
  const id = store.openMcpApp({ sessionId: 's', launchMode: 'surface', serverName: 'office', resourceUri: 'ui://pdf/panel.html', title: 'PDF', pluginId: 'bundled:pdf', surfaceId: 'pdf', fileSource: { scope, target: 'report.pdf' } }, 's')
  expect(useWorkspaceStore.getState().scopes.s.tabs.find(tab => tab.id === id)?.kind).toBe('mcp-app')
})
