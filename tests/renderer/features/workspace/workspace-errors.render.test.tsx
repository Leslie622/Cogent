/** 使用真实 Frame/Surface/文件工作面层级，叶子实例记录装卸，防止局部故障销毁其他保活内容。 */
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { useEffect, useRef, useState, type ReactNode } from 'react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { WorkspaceFrame } from '@/features/workspace/WorkspaceFrame'
import { useWorkspaceStore, type WorkspaceTab } from '@/stores/workspace'
import { useHomeStore } from '@/stores/home'
import { useWorkspaceRuntime } from '@/lib/workspace-runtime'
import { releaseFileNavigatorScope } from '@/lib/files/navigator-owner'
import type { BrowserPaneProps } from '@/features/workspace/BrowserPane'

const mocks = vi.hoisted(() => ({ failures: new Set<string>(), mounts: new Map<string, number>(), cleanups: new Map<string, number>() }))

function OwnedInstance({ id }: { id: string }) {
  useEffect(() => {
    mocks.mounts.set(id, (mocks.mounts.get(id) ?? 0) + 1)
    return () => { mocks.cleanups.set(id, (mocks.cleanups.get(id) ?? 0) + 1) }
  }, [id])
  if (mocks.failures.has(id)) throw new Error('该实例显示失败')
  return <input data-testid={'instance-' + id} aria-label={id} defaultValue="尚未提交的内容" />
}

vi.mock('@/features/workspace/legacy-cache', () => ({ clearLegacyWorkspaceCache: () => Promise.resolve() }))
vi.mock('@/features/workspace/BrowserPane', () => ({ BrowserPane: ({ tabId }: BrowserPaneProps) => <OwnedInstance id={tabId} /> }))
vi.mock('@/features/workspace/McpAppTab', () => ({ McpAppTab: ({ tab }: { tab: WorkspaceTab }) => <OwnedInstance id={tab.id} /> }))
vi.mock('@/features/files/DiffPreview', () => ({ default: ({ tab }: { tab: WorkspaceTab }) => <OwnedInstance id={tab.id} /> }))
vi.mock('@/features/files/FilePanel', () => ({
  FilePanel: ({ tabId }: { tabId: string }) => <OwnedInstance id={tabId} />,
  FileToolbar: ({ leading, label }: { leading: ReactNode; label: ReactNode }) => <div>{leading}{label}</div>
}))
vi.mock('@/features/workspace/FileNavigator', () => ({ FileNavigator: () => {
  if (mocks.failures.has('directory')) throw new Error('目录显示失败')
  return <div>文件目录</div>
} }))
// 附件页引用 PDF/Office 查看器（模块期依赖 pdf.js）；本件只验局部故障边界
vi.mock('@/features/workspace/AttachmentPane', () => ({ AttachmentPane: () => null }))

const primary = 'error-scope-a', other = 'error-scope-b'

function Subject({ visible = true }: { visible?: boolean }) {
  const [host, setHost] = useState<HTMLElement | null>(null)
  const tabsHeader = useRef<HTMLDivElement>(null)
  return <><div ref={tabsHeader} /><main ref={setHost}>
    <WorkspaceFrame visible={visible} tabsHeader={tabsHeader} workspaceHost={host}>
      <textarea aria-label="对话草稿" defaultValue="保留对话草稿" />
    </WorkspaceFrame>
  </main></>
}

function select(id: string, scopeId = primary): void {
  act(() => {
    useHomeStore.getState().openChat(scopeId)
    useWorkspaceStore.getState().activate(id)
  })
}

beforeEach(() => {
  mocks.failures.clear(); mocks.mounts.clear(); mocks.cleanups.clear()
  vi.spyOn(console, 'error').mockImplementation(() => {})
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} })
  vi.stubGlobal('matchMedia', vi.fn(() => ({ matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn() })))
  vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(1000)
  vi.stubGlobal('cogent', {
    engineRequest: vi.fn(() => Promise.resolve({ plugins: [] })),
    onEngineEvent: () => () => {}, onBrowserEvent: () => () => {}
  })
  useWorkspaceStore.getState().reset()
  useWorkspaceRuntime.setState({ held: {} })
  useHomeStore.getState().openChat(primary)
  useWorkspaceStore.getState().setScope(primary)
})

afterEach(async () => {
  cleanup()
  useWorkspaceStore.getState().reset()
  useWorkspaceRuntime.setState({ held: {} })
  await Promise.all([releaseFileNavigatorScope(primary), releaseFileNavigatorScope(other)])
  vi.restoreAllMocks(); vi.unstubAllGlobals()
})

it.each(['file', 'diff', 'browser', 'mcp-app', 'directory'] as const)('%s 局部故障和重试不卸载健康网页、文件或另一会话MCP实例', (kind) => {
  const workspace = useWorkspaceStore.getState()
  const healthyBrowser = workspace.openBrowser('https://healthy.example', undefined, primary)
  const healthyFile = workspace.openFile({ scope: { contextId: 'test-context', refs: [] }, target: '/healthy.txt' }, primary)
  const healthyMcp = workspace.openMcpApp({ sessionId: other, serverName: 'healthy', resourceUri: 'ui://healthy', launchMode: 'tool-result', title: '另一会话面板' }, other)
  const broken = kind === 'file' ? workspace.openFile({ scope: { contextId: 'test-context', refs: [] }, target: '/broken.txt' }, primary)
    : kind === 'diff' ? workspace.openDiff({ sessionId: primary, turnId: 'turn', changeId: 'change', path: 'broken.txt', absolutePath: '/broken.txt', revision: 1 }, primary)
      : kind === 'browser' ? workspace.openBrowser('https://broken.example', undefined, primary)
        : kind === 'mcp-app' ? workspace.openMcpApp({ sessionId: primary, serverName: 'broken', resourceUri: 'ui://broken', launchMode: 'tool-result', title: '故障面板' }, primary)
          : healthyFile
  select(healthyMcp, other)
  const view = render(<Subject />)
  select(healthyBrowser)
  const browser = screen.getByTestId('instance-' + healthyBrowser)
  const mcp = screen.getByTestId('instance-' + healthyMcp)
  const file = screen.getByTestId('instance-' + healthyFile)
  const draft = screen.getByRole('textbox', { name: '对话草稿' })
  fireEvent.change(browser, { target: { value: '浏览器未提交表单' } })
  fireEvent.change(mcp, { target: { value: '另一会话未提交状态' } })
  select(broken)
  mocks.failures.add(kind === 'directory' ? 'directory' : broken)
  act(() => useWorkspaceStore.getState().setLayout({ expanded: true }))
  expect(screen.getByRole('alert')).toHaveTextContent(kind === 'directory' ? '文件目录暂时无法显示' : kind === 'file' ? '文件预览暂时无法显示' : '标签内容暂时无法显示')
  expect(document.querySelector('[data-workspace]')).not.toBeNull()

  const expectHealthy = (): void => {
    expect(screen.getByTestId('instance-' + healthyBrowser)).toBe(browser)
    expect(screen.getByTestId('instance-' + healthyMcp)).toBe(mcp)
    expect(screen.getByTestId('instance-' + healthyFile)).toBe(file)
    expect(screen.getByRole('textbox', { name: '对话草稿', hidden: true })).toBe(draft)
    expect(browser).toHaveValue('浏览器未提交表单')
    expect(mcp).toHaveValue('另一会话未提交状态')
    for (const id of [healthyBrowser, healthyMcp, healthyFile]) {
      expect(mocks.mounts.get(id)).toBe(1)
      expect(mocks.cleanups.get(id) ?? 0).toBe(0)
    }
  }
  expectHealthy()
  fireEvent.click(screen.getByRole('button', { name: '重试显示' }))
  expect(screen.getByRole('alert')).toBeInTheDocument()
  expectHealthy()
  mocks.failures.clear()
  fireEvent.click(screen.getByRole('button', { name: '重试显示' }))
  expect(screen.queryByRole('alert')).toBeNull()
  expectHealthy()
  select(healthyMcp, other)
  view.rerender(<Subject visible={false} />)
  view.rerender(<Subject />)
  select(healthyBrowser)
  expectHealthy()

  view.unmount()
  for (const id of [healthyBrowser, healthyMcp, healthyFile]) expect(mocks.cleanups.get(id)).toBe(1)
})
