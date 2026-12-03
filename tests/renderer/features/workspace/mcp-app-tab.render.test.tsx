/** MCP Apps 的实际外层 iframe 不增加权限委托，准备/握手和卸载仍走原 owner。 */
import { cleanup, render, screen, waitFor } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { McpAppTab } from '@/features/workspace/McpAppTab'
import { useWorkspaceStore, type WorkspaceTab } from '@/stores/workspace'

const bridge = vi.hoisted(() => ({ connect: vi.fn(() => Promise.resolve()), close: vi.fn(() => Promise.resolve()), setNotificationHandler: vi.fn(), getAppCapabilities: vi.fn(() => undefined) }))
vi.mock('@modelcontextprotocol/ext-apps/app-bridge', () => ({ AppBridge: class { constructor() { return bridge } }, PostMessageTransport: class {} }))
afterEach(() => { cleanup(); vi.unstubAllGlobals(); useWorkspaceStore.getState().reset() })

it('外层保留官方双 iframe 桥并显式使用空 allow，关闭时撤销实例', async () => {
  const close = vi.fn(() => Promise.resolve())
  vi.stubGlobal('cogent', { mcpApps: {
    prepare: () => Promise.resolve({ instanceId: 'instance', sandboxUrl: 'cogent-sandbox://shell-abc/index.html', hostCapabilities: {} }),
    onEvent: () => () => {}, close
  } })
  const tab: Extract<WorkspaceTab, { kind: 'mcp-app' }> = { kind: 'mcp-app', id: 'mcp-tab', scopeId: 's', sessionId: 's', serverName: 'office', resourceUri: 'ui://office/panel.html', launchMode: 'surface', title: '受限面板', createdAt: 1 }
  const view = render(<McpAppTab tab={tab} active />)
  const frame = await screen.findByTitle('受限面板')
  expect(frame).toHaveAttribute('allow', '')
  expect(frame).toHaveAttribute('sandbox', 'allow-scripts allow-same-origin')
  expect(frame).toHaveAttribute('referrerpolicy', 'no-referrer')
  await waitFor(() => expect(bridge.connect).toHaveBeenCalledOnce())
  view.unmount()
  expect(close).toHaveBeenCalledWith({ instanceId: 'instance', reason: 'tab-close' })
})
