import { expect, it, vi } from 'vitest'
import type { AgentMessage } from '@earendil-works/pi-agent-core'
import { WORKSPACE_QUERY_TIMEOUT, type WorkspaceStatusPage, type WorkspaceStatusRequest } from '../../../../src/protocol'
import { WorkspaceStatusBridge } from '../../../../src/host/runtime/workspace-context/status'

function page(title: string, omitted = 0, revision = 8, offset = 0): WorkspaceStatusPage {
  return { status: 'ok', observedAt: 1, revision, panel: 'visible', total: offset + 1 + omitted, omitted,
    visibleTabId: 'original-tab', selectedTabId: 'original-tab', tabs: [{ id: `tab-${offset}`, title, kind: 'browser' }] }
}

function toolResult(toolCallId: string): AgentMessage {
  return { role: 'toolResult', toolCallId, toolName: 'workspace_status', timestamp: 0, isError: false,
    content: [{ type: 'text', text: 'private result' }], details: { observationId: toolCallId } }
}

it('同页并发只采一次，按调用回填同一游标，取消其中一个查询不会影响另一个', async () => {
  const notify = vi.fn()
  const bridge = new WorkspaceStatusBridge(notify)
  const run = bridge.bind('session-a', { bindingId: 'run-a', snapshot: page('初始') })
  const controller = new AbortController()
  const discarded = run.query('cancelled', undefined, controller.signal)
  const first = run.query('first')
  const duplicate = run.query('duplicate')
  expect(notify).toHaveBeenCalledOnce()
  const request = notify.mock.calls[0][1] as WorkspaceStatusRequest
  expect(request).toMatchObject({ sessionId: 'session-a', offset: 0 })
  controller.abort()
  expect(await discarded).toBe('cancelled')
  bridge.accept({ requestId: request.requestId, value: page('当前 A', 1) })
  expect(await Promise.all([first, duplicate])).toEqual(['ok', 'ok'])
  const replies = run.project([toolResult('first'), toolResult('duplicate'), toolResult('cancelled')])
  expect(replies[0]).toEqual({ ...replies[1], toolCallId: 'first', details: { observationId: 'first' } })
  expect(replies[2]).toEqual(toolResult('cancelled'))
  const cursor = /"nextCursor":"([^"]+)"/.exec(JSON.stringify((replies[0] as Extract<AgentMessage, { role: 'toolResult' }>).content[0]).replaceAll('\\"', '"'))?.[1]
  expect(cursor).toBeTypeOf('string')

  const next = run.query('second', cursor)
  expect(notify.mock.calls[1][1]).toMatchObject({ offset: 1, revision: 8 })
  const secondRequest = notify.mock.calls[1][1] as WorkspaceStatusRequest
  bridge.accept({ requestId: secondRequest.requestId, value: page('变化后的标签', 0, 9, 1) })
  expect(await next).toBe('changed')
  expect(await run.query('old-cursor', cursor)).toBe('changed')
  expect(JSON.stringify(run.project([toolResult('second')]))).not.toContain('变化后的标签')
  bridge.dispose()
})

it('跨运行回填和超时后的迟到答复隔离，撤回时清除摘要和在途查询', async () => {
  vi.useFakeTimers()
  const notify = vi.fn()
  const bridge = new WorkspaceStatusBridge(notify)
  try {
    const a = bridge.bind('session-a', { bindingId: 'run-a', snapshot: page('发送 A') })
    const b = bridge.bind('session-b', { bindingId: 'run-b', snapshot: page('发送 B') })
    const first = a.query('same-call')
    const second = b.query('same-call')
    const aRequest = notify.mock.calls[0][1] as WorkspaceStatusRequest
    const bRequest = notify.mock.calls[1][1] as WorkspaceStatusRequest
    bridge.accept({ requestId: bRequest.requestId, value: page('公开给 B') })
    expect(await second).toBe('ok')
    expect(JSON.stringify(a.project([toolResult('same-call')]))).not.toContain('公开给 B')
    await vi.advanceTimersByTimeAsync(WORKSPACE_QUERY_TIMEOUT)
    expect(await first).toBe('timeout')
    bridge.accept({ requestId: aRequest.requestId, value: page('迟到 A') })
    expect(JSON.stringify(a.project([toolResult('same-call')]))).not.toContain('迟到 A')
    const blocked = a.query('query-in-progress')
    bridge.revoke({ bindingId: 'run-a' })
    expect(await blocked).toBe('cancelled')
    expect(a.project([toolResult('same-call')])).toEqual([toolResult('same-call')])
    expect(notify).toHaveBeenCalledWith('workspace.status.closed', { bindingId: 'run-a' })
    expect(vi.getTimerCount()).toBe(0)
  } finally { bridge.dispose(); vi.useRealTimers() }
})
