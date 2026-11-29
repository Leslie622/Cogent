/** 模型定位从结果到工作区：后台、多视图、会话边界及普通读取不抢焦点。 */
import { beforeEach, expect, it } from 'vitest'
import { useWorkspaceStore } from '@/stores/workspace'
import { revealToolResult } from '@/features/workspace/mcp-apps/reveal'
beforeEach(() => { useWorkspaceStore.getState().reset(); useWorkspaceStore.getState().setScope('s') })
it('show_in_viewer 按 Host instanceId 聚焦唯一后台标签并展开工作区，重复定位递增序号', () => {
  const store = useWorkspaceStore.getState(), base = { sessionId: 's', launchMode: 'surface' as const, serverName: 'office', resourceUri: 'ui://pdf/panel.html', title: 'PDF' }
  const first = store.openMcpApp({ ...base, launchMode: 'file-route', fileSource: { scope: { sessionId: 's', refs: [] }, target: 'first.pdf' } }), second = store.openMcpApp({ ...base, launchMode: 'file-route', fileSource: { scope: { sessionId: 's', refs: [] }, target: 'second.pdf' } })
  store.updateMcpApp(first, { instanceId: 'host-first' }); store.updateMcpApp(second, { instanceId: 'host-second' })
  store.activate(second); store.setLayout({ collapsed: true }); store.setAutoCollapsed(true)
  const result = { structuredContent: { viewId: 'host-first', anchor: 'page:2', reveal: true } }
  expect(revealToolResult('s', result)).toBe(true); expect(revealToolResult('s', result)).toBe(true)
  const state = useWorkspaceStore.getState()
  expect(state.scopes.s.activeId).toBe(first); expect(state.scopes.s.collapsed).toBe(false); expect(state.autoCollapsed).toBe(false)
  expect(state.scopes.s.tabs.find(tab => tab.id === first)).toMatchObject({ revealSeq: 2, lastAnchor: 'page:2' })
  expect(state.scopes.s.tabs.find(tab => tab.id === second)).not.toHaveProperty('revealSeq')
  expect(revealToolResult('other-session', result)).toBe(false)
  expect(revealToolResult('s', { structuredContent: { viewId: 'host-second', reveal: false } })).toBe(false)
  expect(revealToolResult('s', { ...result, isError: true })).toBe(false)
  expect(useWorkspaceStore.getState().scopes.s.activeId).toBe(first)
})
