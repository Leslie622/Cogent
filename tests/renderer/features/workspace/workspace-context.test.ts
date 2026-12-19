/** 用真实标签仓核对工作区投影、筛选、分页和会话切换。 */
import { afterEach, expect, it, vi } from 'vitest'
import { WORKSPACE_PAGE_LIMIT, WORKSPACE_SUMMARY_LIMIT, workspaceJsonBytes } from '@shared/workspace-context'
import { forgetWorkspaceSharing, freezeWorkspaceSharing, migrateWorkspaceSharing, observeWorkspace, setWorkspaceSharing } from '@/lib/workspace-context/status'
import { useUiStore } from '@/stores/ui'
import { useWorkspaceStore, type WorkspaceTab } from '@/stores/workspace'

const scope = 'session-a'
const fixture = () => {
  const workspace = useWorkspaceStore.getState()
  workspace.setScope(scope)
  workspace.setLayout({ collapsed: false })
  return workspace
}

afterEach(() => {
  for (const id of [scope, 'session-b', 'draft:new']) forgetWorkspaceSharing(id)
  useWorkspaceStore.getState().reset()
  useUiStore.getState().setView('home')
  vi.unstubAllGlobals()
})

it('按实际可见性报告标签，采样不会激活标签或借用另一会话', () => {
  const workspace = fixture()
  const selected = workspace.openBrowser('https://example.test/?secret=HIDDEN')
  workspace.updateBrowser(selected, { title: '供应商 token=PRIVATE', loading: true })
  expect(observeWorkspace(scope, { mode: 'summary' })).toMatchObject({
    status: 'ok', total: 1, panel: 'visible', visibleTabId: selected,
    tabs: [{ title: '供应商 [已隐藏]', loading: true }]
  })
  const privateId = workspace.openBrowser('https://private.test', 'secret-group')
  expect(observeWorkspace(scope, { mode: 'summary' })).toMatchObject({ total: 1, visibleTabId: null, selectedTabId: null })
  expect(useWorkspaceStore.getState().scopes[scope].activeId).toBe(privateId)
  workspace.activate(selected)
  workspace.setAutoCollapsed(true)
  expect(observeWorkspace(scope, { mode: 'summary' })).toMatchObject({ panel: 'collapsed', visibleTabId: null, selectedTabId: selected })
  expect(observeWorkspace(scope, { mode: 'summary' }, false)).toMatchObject({ panel: 'hidden', visibleTabId: null })
  workspace.setScope('session-b')
  workspace.openBrowser('https://only-b.test')
  expect(observeWorkspace(scope, { mode: 'live', offset: 0 })).toMatchObject({
    panel: 'background', visibleTabId: null, total: 1, tabs: [{ id: selected }]
  })
  expect(useWorkspaceStore.getState().activeScopeId).toBe('session-b')
})

it('100 个普通标签可列全，摘要在 UTF-8 预算内保留可见及引用项，异动使游标失效', () => {
  fixture()
  const makeTab = (n: number): Extract<WorkspaceTab, { kind: 'browser' }> => ({ id: 'tab-' + n, scopeId: scope, kind: 'browser',
    title: '同名采购单', url: 'https://example.test?token=PRIVATE', createdAt: n })
  const tabs = Array.from({ length: 100 }, (_, i) => makeTab(i))
  const setTabs = (items: WorkspaceTab[]) => useWorkspaceStore.setState(state => ({
    scopes: { ...state.scopes, [scope]: { ...state.scopes[scope], tabs: items, activeId: 'tab-99' } }
  }))
  setTabs([...tabs, { ...makeTab(100), kind: 'browser', privateGroupId: 'private', title: 'PRIVATE TITLE' }])
  const summary = observeWorkspace(scope, { mode: 'summary', preferred: ['tab-83'] })
  expect(summary).toMatchObject({ total: 100, visibleTabId: 'tab-99', omitted: 92 })
  expect(workspaceJsonBytes(summary)).toBeLessThanOrEqual(WORKSPACE_SUMMARY_LIMIT.bytes)
  expect(JSON.stringify(summary)).not.toMatch(/PRIVATE|secret|https:\/\//)
  expect(summary).toHaveProperty('tabs', expect.arrayContaining([expect.objectContaining({ id: 'tab-83' }), expect.objectContaining({ id: 'tab-99' })]))
  const ids: string[] = []
  let revision: number | undefined
  while (ids.length < tabs.length) {
    const page = observeWorkspace(scope, { mode: 'live', offset: ids.length, revision })
    if (page.status !== 'ok' || page.tabs.length === 0) throw new Error('静态列表未完整分页')
    expect(page.tabs.length).toBeLessThanOrEqual(WORKSPACE_PAGE_LIMIT.items)
    expect(workspaceJsonBytes(page)).toBeLessThanOrEqual(WORKSPACE_PAGE_LIMIT.bytes)
    revision = page.revision
    ids.push(...page.tabs.map(tab => tab.id))
  }
  expect(ids).toEqual(tabs.map(tab => tab.id))
  setTabs(tabs.slice(1))
  expect(observeWorkspace(scope, { mode: 'live', offset: 32, revision })).toEqual({ status: 'changed' })
})

it('草稿关闭共享会使按下发送时的许可失效，晋升后保持设置', () => {
  const revoke = vi.fn(() => Promise.resolve())
  vi.stubGlobal('cogent', { workspaceContext: { revoke } })
  const draftId = 'draft:new'
  const shares = freezeWorkspaceSharing(draftId)
  expect(shares()).toBe(true)
  setWorkspaceSharing(draftId, false)
  expect(shares()).toBe(false)
  migrateWorkspaceSharing(draftId, scope)
  expect(observeWorkspace(scope, { mode: 'summary' })).toEqual({ status: 'disabled' })
  expect(revoke).toHaveBeenCalledExactlyOnceWith(scope)
})
