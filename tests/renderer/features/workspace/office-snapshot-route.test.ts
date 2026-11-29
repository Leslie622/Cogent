/** 历史交付快照和当前文档路由分开，避免把快照误当活动协同文件。 */
import { beforeEach, expect, it, vi } from 'vitest'
vi.mock('@/stores/plugins', () => ({ officeRouteFor: () => ({ pluginId: 'bundled:pdf', surface: { id: 'pdf', serverName: 'office', resourceUri: 'ui://pdf/panel.html' } }) }))
import { useWorkspaceStore } from '@/stores/workspace'
beforeEach(() => { useWorkspaceStore.getState().reset(); useWorkspaceStore.getState().setScope('s') })
it('当前文件进协同面板，带 outputTarget 的交付版本保持 FilePanel', () => {
  const store = useWorkspaceStore.getState(), scope = { sessionId: 's', refs: [] }
  const current = store.openFile({ scope, target: 'report.pdf' }, 's')
  const snapshot = store.openFile({ scope, target: 'report.pdf', outputTarget: { sessionId: 's', turnId: 't', outputId: 'o', revision: 1, version: 'delivery' } }, 's')
  expect(useWorkspaceStore.getState().scopes.s.tabs.find(tab => tab.id === current)?.kind).toBe('mcp-app')
  expect(useWorkspaceStore.getState().scopes.s.tabs.find(tab => tab.id === snapshot)?.kind).toBe('file')
})
