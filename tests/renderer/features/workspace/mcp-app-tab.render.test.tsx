/** MCP Apps 的实际外层 iframe 不增加权限委托，准备/握手和卸载仍走原 owner。 */
import { cleanup, render, screen, waitFor } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { McpAppTab } from '@/features/workspace/McpAppTab'
import { useWorkspaceStore, type WorkspaceTab } from '@/stores/workspace'
import { useChatStore } from '@/stores/chat'
import { useAttachmentStore } from '@/stores/attachments'
import { useHomeStore } from '@/stores/home'

const bridge = vi.hoisted(() => ({ connect: vi.fn(() => Promise.resolve()), close: vi.fn(() => Promise.resolve()), setNotificationHandler: vi.fn(), getAppCapabilities: vi.fn(() => undefined),
  onmessage: undefined as undefined | ((params: { content: Array<{ type: string; text: string }> }) => Promise<unknown>) }))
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

it.each([false, true])('面板消息按绑定会话或草稿提交，不借用活动聊天：草稿=%s', async (isDraft) => {
  const original = useChatStore.getState()
  const originalHome = useHomeStore.getState()
  const draft = { kind: 'new' as const, draftId: 'panel-draft', projectId: 'panel-project', permissionMode: 'ask' as const, planEnabled: true }
  useHomeStore.setState({ session: { kind: 'chat', chatId: 'different-session' }, newDraft: draft })
  const submitInput = vi.fn<typeof original.submitInput>().mockResolvedValue('bound-session')
  useChatStore.setState({ submitInput, activeSessionId: 'different-session' })
  vi.stubGlobal('cogent', { mcpApps: {
    prepare: () => Promise.resolve({ instanceId: 'bound-instance', sandboxUrl: 'cogent-sandbox://shell-def/index.html', hostCapabilities: {} }),
    onEvent: () => () => {}, close: () => Promise.resolve()
  } })
  try {
    const scopeId = isDraft ? 'draft:panel-draft' : 'bound-session'
    const tabId = useWorkspaceStore.getState().openMcpApp({ sessionId: 'bound-session', launchMode: 'surface',
      serverName: 'office', resourceUri: 'ui://office/panel.html', title: '发送面板' }, scopeId)
    const tab = useWorkspaceStore.getState().scopes[scopeId].tabs.find((tab): tab is Extract<WorkspaceTab, { kind: 'mcp-app' }> => tab.id === tabId && tab.kind === 'mcp-app')!
    render(<McpAppTab tab={tab} active />)
    await screen.findByTitle('发送面板')
    await waitFor(() => expect(bridge.onmessage).toBeTypeOf('function'))
    await bridge.onmessage!({ content: [{ type: 'text', text: '面板输入' }] })
    expect(submitInput).toHaveBeenCalledWith(isDraft
      ? { text: '面板输入', target: draft, draftId: 'new-panel-draft' }
      : { text: '面板输入', target: { kind: 'chat', chatId: 'bound-session' } })
    if (isDraft) {
      expect(useAttachmentStore.getState().chatDrafts['bound-session']).toBe('new-panel-draft')
      expect(useHomeStore.getState().newDraft.draftId).not.toBe('panel-draft')
      expect(useWorkspaceStore.getState().scopes['bound-session']).toBeDefined()
    }
    expect(useChatStore.getState().activeSessionId).toBe('different-session')
  } finally { useChatStore.setState(original, true); useHomeStore.setState(originalHome, true) }
})
