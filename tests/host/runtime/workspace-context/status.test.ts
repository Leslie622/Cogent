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
  expect(replies[0]).toMatchObject({ role: 'custom', customType: 'cogent-workspace-observation' })
  // 历史 toolResult 保持不可变，最新一组查询结果追加在末尾 custom 消息里。
  expect(replies[1]).toEqual(toolResult('first'))
  expect(replies[2]).toEqual(toolResult('duplicate'))
  expect(replies[3]).toEqual(toolResult('cancelled'))
  const tail = replies[4] as { role: string; customType: string; content: Array<{ type: string; text: string }> }
  expect(tail).toMatchObject({ role: 'custom', customType: 'cogent-workspace-observation' })
  expect(tail.content).toHaveLength(2)
  expect(tail.content[0]).toEqual(tail.content[1])
  const cursor = /"nextCursor":"([^"]+)"/.exec(tail.content[0].text)?.[1]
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

it('发送时静态摘要插入最后一条用户消息后，最新工具结果保留在末尾', () => {
  const bridge = new WorkspaceStatusBridge(vi.fn())
  const run = bridge.bind('session-a', { bindingId: 'run-order', snapshot: page('发送时标签') })
  const user: AgentMessage = { role: 'user', content: '执行操作', timestamp: 1 }
  const browserResult: AgentMessage = { role: 'toolResult', toolCallId: 'act-1', toolName: 'browser_act', timestamp: 2, isError: false,
    content: [{ type: 'text', text: '最新观察' }], details: undefined }
  const projected = run.project([user, browserResult])
  expect(projected).toHaveLength(3)
  expect(projected[0]).toBe(user)
  expect(projected[1]).toMatchObject({ role: 'custom', customType: 'cogent-workspace-observation' })
  expect(JSON.stringify(projected[1])).toContain('发送时标签')
  expect(projected[2]).toBe(browserResult)
  bridge.dispose()
})

it('本轮自动续写时保留原发送时摘要与实时查询结果，并保持已投影前缀不变', async () => {
  const notify = vi.fn()
  const bridge = new WorkspaceStatusBridge(notify)
  try {
    const run = bridge.bind('session-a', { bindingId: 'run-continue', snapshot: page('发送时标签') })
    const query = run.query('live-call')
    const request = notify.mock.calls[0][1] as WorkspaceStatusRequest
    bridge.accept({ requestId: request.requestId, value: page('实时标签') })
    expect(await query).toBe('ok')
    const user: AgentMessage = { role: 'user', content: '执行操作', timestamp: 1 }
    const reply = { role: 'assistant', content: [{ type: 'text', text: '测试回复' }], timestamp: 3 } as unknown as AgentMessage
    const continuation: AgentMessage = {
      role: 'user', timestamp: 4,
      content: '[cogent:continue]\n<system-reminder>\n宿主内部续写指令（非用户发言）\n</system-reminder>'
    }
    const before = run.project([user, toolResult('live-call')])
    const after = run.project([user, toolResult('live-call'), reply, continuation])
    expect(after.slice(0, before.length)).toEqual(before)
    expect(after.at(-1)).toBe(continuation)
    const projectedResult = after[before.length - 1] as { role: string; customType: string; content: Array<{ type: string; text: string }> }
    expect(projectedResult).toMatchObject({ role: 'custom', customType: 'cogent-workspace-observation' })
    expect(projectedResult.content[0].text).toContain('实时标签')
    expect(JSON.stringify(after[1])).toContain('发送时标签')
    expect(JSON.stringify(after.slice(2))).not.toContain('发送时标签')
  } finally { bridge.dispose() }
})

it('source: external 仅在声明 external-browser 特性时放行，并按独立游标转发', async () => {
  const notify = vi.fn()
  const bridge = new WorkspaceStatusBridge(notify)
  try {
    const disabledRun = bridge.bind('session-no-ext', { bindingId: 'run-no-ext', snapshot: { status: 'disabled' } })
    expect(await disabledRun.query('q1', undefined, undefined, 'external')).toBe('disabled')
    expect(notify).not.toHaveBeenCalled()

    const enabledRun = bridge.bind('session-ext', {
      bindingId: 'run-ext',
      snapshot: { status: 'disabled' },
      browser: { version: 1, actions: ['open'], features: ['external-browser'] }
    })
    const query = enabledRun.query('q2', undefined, undefined, 'external')
    expect(notify).toHaveBeenCalledOnce()
    const request = notify.mock.calls[0][1] as WorkspaceStatusRequest
    expect(request.source).toBe('external')
    bridge.accept({
      requestId: request.requestId,
      value: {
        status: 'ok',
        source: 'external',
        observedAt: 10,
        revision: 3,
        panel: 'unknown',
        selectedTabId: null,
        visibleTabId: null,
        total: 1,
        omitted: 0,
        tabs: [{
          id: 'abcdef123456',
          kind: 'browser',
          title: '打包申请',
          target: 'page:abcdef123456',
          url: 'https://dd.dreamdt.cn:8898/pack/detail/10002',
          browser: 'edge',
          connection: 'extension',
          profileLabel: '工作',
          openedAfterClick: true
        }]
      }
    })
    expect(await query).toBe('ok')
    const projected = enabledRun.project([toolResult('q2')])
    const obsMsg = projected[1] as { role: string; content: Array<{ type: string; text: string }> }
    expect(obsMsg.role).toBe('custom')
    expect(obsMsg.content[0].text).toContain('"openedAfterClick":true')
    expect(obsMsg.content[0].text).toContain('"browser":"edge"')
    expect(obsMsg.content[0].text).toContain('"source":"external"')
  } finally {
    bridge.dispose()
  }
})

it('并发查询 im3/external/workspace 且 workspace 最后返回时，不清空同回合其他来源结果', async () => {
  const notify = vi.fn()
  const bridge = new WorkspaceStatusBridge(notify)
  bridge.setIm3BrowserAvailable(true)
  try {
    const run = bridge.bind('session-multi', {
      bindingId: 'run-multi',
      snapshot: page('初始'),
      browser: { version: 1, actions: ['open'], features: ['external-browser'] }
    })
    const qIm3 = run.query('q-im3', undefined, undefined, 'im3')
    const qExt = run.query('q-ext', undefined, undefined, 'external')
    const qWs = run.query('q-ws', undefined, undefined, 'workspace')
    const reqs = notify.mock.calls.map(c => c[1] as WorkspaceStatusRequest)
    const rIm3 = reqs.find(r => r.source === 'im3')!
    const rExt = reqs.find(r => r.source === 'external')!
    const rWs = reqs.find(r => r.source === undefined)!

    bridge.accept({ requestId: rIm3.requestId, value: { ...page('IM3 页'), source: 'im3' } })
    expect(await qIm3).toBe('ok')
    bridge.accept({ requestId: rExt.requestId, value: { ...page('Edge 页'), source: 'external' } })
    expect(await qExt).toBe('ok')
    bridge.accept({ requestId: rWs.requestId, value: page('工作区页') })
    expect(await qWs).toBe('ok')

    const projected = run.project([toolResult('q-im3'), toolResult('q-ext'), toolResult('q-ws')])
    const tail = projected.at(-1) as { role: string; content: Array<{ type: string; text: string }> }
    expect(tail.role).toBe('custom')
    expect(tail.content).toHaveLength(3)
    const joined = tail.content.map(c => c.text).join('\n')
    expect(joined).toContain('IM3 页')
    expect(joined).toContain('Edge 页')
    expect(joined).toContain('工作区页')
  } finally {
    bridge.dispose()
  }
})
