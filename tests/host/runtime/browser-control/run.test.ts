/** 网页能力不从参数或旧调用号取得。写记录和真实执行之间注入中断。 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { explainBrowserCommandError, isBrowserCommand, isBrowserReadOnlyCommand, isBrowserReply, METHOD_ACCESS, resolveDevServerUrl, resolveViewportPreset, type BrowserOperation, type BrowserReply, type BrowserRequest } from '../../../../src/protocol'
import { BrowserRun } from '../../../../src/host/runtime/browser-control/run'
import { ActionLedger } from '../../../../src/host/runtime/browser-control/ledger'
import { BrowserBridge } from '../../../../src/host/runtime/browser-control/bridge'
import { omitWorkspaceObservation } from '../../../../src/host/runtime/workspace-context/status'

const clean: string[] = []
const root = () => {
  const dir = mkdtempSync(join(tmpdir(), 'cogent-p4-'))
  clean.push(dir)
  return dir
}
afterEach(() => {
  vi.useRealTimers()
  for (const dir of clean.splice(0)) rmSync(dir, { recursive: true, force: true })
})
const click = { target: 'visible', action: 'click', observation: 'seen', control: 1 }
const prepared = { state: 'prepared', permit: 'once', summary: '网页', object: 'record', scope: 'scope' } as const
const policy = () => 'ask:normal'
const allow = () => Promise.resolve({ block: false })
const invoke = (run: BrowserRun) => run.authorize('run', 'browser_act', 'call', click, policy, undefined, allow)
describe('桌面网页操作', () => {
  it('拒绝额外字段、嵌套批、越界和无目标 visible 等待；允许混合批与同控件连续操作', () => {
    const step = { control: 1, op: 'fill', value: '00128' }
    const batch = { kind: 'act', target: 'ref:1', observation: 'seen', action: 'batch' }
    expect(isBrowserCommand({ ...batch, steps: [step] })).toBe(true)
    expect(isBrowserCommand({
      ...batch,
      returnObservation: 'summary',
      steps: [
        step,
        { op: 'press', control: 1, key: 'Enter' },
        { op: 'click', control: 2 },
        { op: 'wait', control: 3, state: 'changed', timeoutMs: 3000 }
      ]
    })).toBe(true)
    expect(isBrowserCommand({
      ...batch,
      steps: [{ op: 'wait', state: 'visible', role: 'button', name: '应用' }]
    })).toBe(true)
    for (const steps of [
      [],
      [{ ...step, control: 121 }],
      [{ op: 'batch', steps: [step] }],
      [{ op: 'wait', state: 'visible' }],
      Array.from({ length: 25 }, (_, i) => ({ ...step, control: i + 1 }))
    ]) expect(isBrowserCommand({ ...batch, steps })).toBe(false)
    expect(isBrowserCommand({ ...batch, steps: Array.from({ length: 24 }, (_, i) => ({ ...step, control: i + 1 })) })).toBe(true)
    expect(isBrowserCommand({ kind: 'act', ...click, sessionId: 'other' })).toBe(false)
    expect(isBrowserCommand({ kind: 'observe', target: 'visible', textOffset: 500 })).toBe(true)
    expect(isBrowserCommand({ kind: 'observe', target: 'file:///etc' })).toBe(false)
  })

  it('计划拦截，审批后变更参数及重复消费均零派发', async () => {
    const send = vi.fn(() => Promise.resolve(prepared))
    const run = new BrowserRun(send, vi.fn(), new ActionLedger(root(), 's'))
    expect((await run.authorize('r', 'browser_act', 'c', click, () => 'auto:plan', undefined, allow)).block).toBe(true)
    expect(send).not.toHaveBeenCalled()
    expect((await invoke(run)).block).toBe(false)
    await run.execute('browser_act', 'call', { ...click, control: 2 }, policy())
    await run.execute('browser_act', 'call', click, policy())
    expect(send).toHaveBeenCalledTimes(1)
  })

  it('扁平动作、坐标兜底、open(url) 与清晰中文参数报错', () => {
    expect(isBrowserCommand({ kind: 'act', target: 'new', action: 'open', url: 'www.bing.com' })).toBe(true)
    expect(isBrowserCommand({ kind: 'act', target: 'visible', action: 'navigate', url: 'localhost:5173' })).toBe(true)
    expect(isBrowserCommand({ kind: 'act', target: 'visible', action: 'fill', observation: 'seen', control: 1, value: '武汉' })).toBe(true)
    expect(isBrowserCommand({ kind: 'act', target: 'visible', action: 'select', observation: 'seen', control: 2, value: 'A' })).toBe(true)
    expect(isBrowserCommand({ kind: 'act', target: 'visible', action: 'check', observation: 'seen', control: 3, checked: true })).toBe(true)
    expect(isBrowserCommand({ kind: 'act', target: 'visible', action: 'click', observation: 'seen', x: 120, y: 240, modifiers: ['Control'] })).toBe(true)
    expect(isBrowserCommand({ kind: 'act', target: 'visible', action: 'press', key: 'Enter' })).toBe(true)
    expect(isBrowserCommand({ kind: 'act', target: 'visible', action: 'hover', observation: 'seen', control: 1 })).toBe(true)
    expect(isBrowserCommand({ kind: 'act', target: 'visible', action: 'drag', observation: 'seen', from: { x: 10, y: 20 }, to: { x: 100, y: 120 } })).toBe(true)
    expect(isBrowserCommand({ kind: 'act', target: 'visible', action: 'scroll', deltaY: 360 })).toBe(true)
    expect(isBrowserCommand({ kind: 'act', target: 'visible', action: 'scroll', observation: 'seen', control: 2, deltaY: 360 })).toBe(true)
    expect(isBrowserCommand({ kind: 'act', target: 'visible', action: 'reload' })).toBe(true)
    expect(isBrowserCommand({ kind: 'act', target: 'visible', action: 'back' })).toBe(true)
    expect(isBrowserCommand({ kind: 'act', target: 'visible', action: 'forward' })).toBe(true)
    expect(explainBrowserCommandError({ kind: 'act', target: 'visible', action: 'scroll', control: 2, deltaY: 360 })).toContain('observation')
    expect(isBrowserCommand({ kind: 'act', target: 'visible', action: 'wait', text: '武汉', timeoutMs: 5000 })).toBe(true)
    expect(isBrowserCommand({ kind: 'act', target: 'visible', action: 'dialog', decision: 'accept', promptText: 'ok' })).toBe(true)
    expect(explainBrowserCommandError({ kind: 'act', target: 'visible', action: 'dialog', decision: 'accept', observation: 'obs1' })).toContain('多余字段')
    expect(isBrowserCommand({ kind: 'act', target: 'visible', action: 'resize', mode: 'viewport', width: 390, height: 844 })).toBe(true)
    expect(isBrowserCommand({ kind: 'act', target: 'visible', action: 'resize', mode: 'fill' })).toBe(true)
    expect(isBrowserCommand({ kind: 'act', target: 'visible', action: 'colorScheme', scheme: 'dark' })).toBe(true)
    expect(explainBrowserCommandError({ kind: 'act', target: 'visible', action: 'fill', control: 1, value: '武汉' })).toContain('observation')
    expect(explainBrowserCommandError({ kind: 'act', target: 'visible', action: 'open' })).toContain('url')
  })

  it('cancel 与旧端 take 均只中止在途请求，不进入暂停锁死态', async () => {
    const request = (_: string, op: BrowserOperation): Promise<BrowserReply> => Promise.resolve(
      op.type === 'prepare' ? { state: 'prepared', permit: 'p', summary: '操作', scope: 's' } : { state: 'done', data: '{}' }
    )
    const run = new BrowserRun(request, vi.fn(), new ActionLedger(root(), 's'))
    run.interrupt('take')
    expect((await run.authorize('r', 'browser_act', 'c1', click, policy, undefined, allow)).block).toBe(false)
    expect((await run.authorize('r', 'browser_observe', 'c2', { target: 'visible' }, policy, undefined, allow)).block).toBe(false)
    run.interrupt('cancel')
    expect((await run.authorize('r', 'browser_act', 'c3', click, policy, undefined, allow)).block).toBe(false)
  })

  it('普通操作无 object 时不写入 ActionLedger，不锁整站', async () => {
    const dir = root()
    const ledger = new ActionLedger(dir, 'normal')
    const beginSpy = vi.spyOn(ledger, 'begin')
    const run = new BrowserRun((_, op): Promise<BrowserReply> => Promise.resolve(
      op.type === 'prepare'
        ? { state: 'prepared', permit: 'once', summary: '点击', scope: 's' }
        : { state: 'done', data: '{"clicked":true}' }
    ), vi.fn(), ledger)
    expect((await invoke(run)).block).toBe(false)
    await run.execute('browser_act', 'call', click, policy())
    expect(beginSpy).not.toHaveBeenCalled()
  })

  it('接管、交还不会复活审批中的请求', async () => {
    const run = new BrowserRun(() => Promise.resolve(prepared), vi.fn(), new ActionLedger(root(), 's'))
    const verdict = await run.authorize('run', 'browser_act', 'call', click, policy, undefined, async (_, signal) => {
      run.interrupt('take')
      run.interrupt('resume')
      expect(signal.aborted).toBe(true)
      return allow()
    })
    expect(verdict.block).toBe(true)
  })

  it('派发前已有记录，不确定时重启仍拦截，终态不回退', async () => {
    const dir = root()
    const ledger = new ActionLedger(dir, 'a')
    const run = new BrowserRun((_, op): Promise<BrowserReply> => {
      if (op.type === 'prepare') return Promise.resolve(prepared)
      expect(new ActionLedger(dir, 'a').pending('record')).toBeDefined()
      return Promise.resolve({ state: 'pending', data: '丢失回执' })
    }, vi.fn(), ledger)
    await invoke(run)
    await run.execute('browser_act', 'call', click, policy())
    const after = new ActionLedger(dir, 'a')
    const action = after.pending('record')!.action
    expect(after.begin('new', 'record')).toBeUndefined()
    expect(new ActionLedger(dir, 'b').pending('record')).toBeUndefined()
    after.finish(action, 'confirmed')
    after.finish(action, 'unexecuted')
    const file = join(dir, 'browser-control', 'v1')
    const path = join(file, readdirSync(file)[0])
    expect(readFileSync(path, 'utf8')).toContain('confirmed')
    writeFileSync(path, 'invalid')
    expect(() => after.begin('new', 'record')).toThrow()
  })

  it('写盘失败不派发', async () => {
    const ledger = new ActionLedger(root(), 'a')
    vi.spyOn(ledger, 'begin').mockImplementation(() => { throw new Error('disk') })
    const send = vi.fn(() => Promise.resolve(prepared))
    const run = new BrowserRun(send, vi.fn(), ledger)
    await invoke(run)
    expect((await run.execute('browser_act', 'call', click, policy())).content[0].text).toContain('写入失败')
    expect(send).toHaveBeenCalledTimes(1)
  })

  it('观察内容只进入本轮模型副本，诊断剔除图文，结束后不再展开', async () => {
    const request = (_: string, op: BrowserOperation): Promise<BrowserReply> => Promise.resolve(op.type === 'prepare'
      ? { ...prepared, object: undefined } : { state: 'done', data: 'PRIVATE_TEXT', image: 'PRIVATE_IMAGE' })
    const run = new BrowserRun(request, vi.fn(), new ActionLedger(root(), 's'))
    run.setImageSupport(true)
    const args = { target: 'visible' }
    await run.authorize('r', 'browser_observe', 'call', args, policy, undefined, allow)
    const reply = await run.execute('browser_observe', 'call', args, policy())
    const message = { ...reply, role: 'toolResult' as const, toolName: 'browser_observe', toolCallId: 'call', isError: false, timestamp: 0 }
    const projected = run.project([message])
    expect(JSON.stringify(projected)).toContain('PRIVATE_TEXT')
    expect(JSON.stringify(projected)).toContain('PRIVATE_IMAGE')
    expect(JSON.stringify(omitWorkspaceObservation(projected, run))).not.toContain('PRIVATE')
    run.interrupt('stop')
    expect(JSON.stringify(run.project([message]))).not.toContain('PRIVATE')
  })

  it('超时撤销一次，迟到回执不再生效', async () => {
    vi.useFakeTimers()
    const events: string[] = []
    const bridge = new BrowserBridge(name => events.push(name), root())
    const run = bridge.bind('b', 's')
    const result = invoke(run)
    await vi.advanceTimersByTimeAsync(5000)
    expect((await result).block).toBe(true)
    run.interrupt('stop')
    expect(events).toEqual(['browser.control.request', 'browser.control.cancel'])
    expect(vi.getTimerCount()).toBe(0)
  })

  it('回执按本次请求结算，取消在途输入后历史证据仍可读，撤权后两者均丢弃', async () => {
    const requests: BrowserRequest[] = []
    const bridge = new BrowserBridge((method, value) => {
      if (method === 'browser.control.request') requests.push(value as BrowserRequest)
    }, root())
    const run = bridge.bind('b', 's', ['page-results'])
    const authorize = async () => {
      const pending = invoke(run)
      bridge.accept({ requestId: requests.at(-1)!.requestId, value: { ...prepared, object: undefined } })
      expect((await pending).block).toBe(false)
    }
    const execute = () => run.execute('browser_act', 'call', click, policy())
    const receipt = { state: 'pending', data: JSON.stringify({ dispatch: 'sent', sourcePage: 'page:aaaaaaaaaaaa',
      effects: [{ kind: 'tab', disposition: 'foreground', target: 'tab:opened' }], readback: 'pending', presentation: { state: 'unknown' } }) }
    await authorize()
    const first = execute()
    const firstId = requests.at(-1)!.requestId
    bridge.accept({ requestId: firstId, value: receipt })
    const reply = await first
    expect(reply).toMatchObject({ isError: true })
    expect(reply.content[0].text).toContain('网页操作结果待确认')
    const message = { ...reply, role: 'toolResult' as const, toolName: 'browser_act', toolCallId: 'call', timestamp: 0 }
    const projectedFirst = run.project([message])
    expect(projectedFirst[0]).toBe(message)
    expect(projectedFirst[1]).toMatchObject({
      role: 'custom',
      customType: 'cogent-workspace-observation',
      content: [{ type: 'text', text: '<cogent-workspace-observation>' + receipt.data + '</cogent-workspace-observation>' }]
    })

    await authorize()
    const second = execute()
    bridge.accept({ requestId: firstId, value: receipt })
    bridge.interrupt({ bindingId: 'b', action: 'cancel' })
    expect((await second).details).toBeNull()
    expect(JSON.stringify(run.project([message]))).toContain('tab:opened')

    await authorize()
    const third = execute()
    bridge.interrupt({ bindingId: 'b', action: 'restrict' })
    bridge.accept({ requestId: requests.at(-1)!.requestId, value: receipt })
    expect((await third).details).toBeNull()
    expect(JSON.stringify(run.project([message]))).not.toContain('tab:opened')
    // 2) pending 回执应把安全步骤原因直接写进不可变短回执，不泄露动态标签；带 observation 句柄时一并透出。
    const stepFail = { state: 'pending' as const, data: JSON.stringify({ observation: 'obs123abcdef', stoppedAt: 5, reason: '控件为只读或已禁用' }) }
    await authorize()
    const fourth = execute()
    bridge.accept({ requestId: requests.at(-1)!.requestId, value: stepFail })
    expect((await fourth).content[0].text).toBe('网页操作未完成（第 5 步：控件为只读或已禁用）（observation: obs123abcdef）')
    const doneObs = { state: 'done' as const, data: JSON.stringify({ observation: 'deadbeef1234' }) }
    await authorize()
    const fifth = execute()
    bridge.accept({ requestId: requests.at(-1)!.requestId, value: doneObs })
    expect((await fifth).content[0].text).toBe('已完成（observation: deadbeef1234），最新页面观察见下方紧随消息')
    run.interrupt('stop')
  })

  it('超过 12 次调用且多次截图时，历史消息前缀严格 append-only 不变（保护 Prefix Cache）', async () => {
    let seq = 0
    const request = (_: string, op: BrowserOperation): Promise<BrowserReply> => {
      if (op.type === 'prepare') return Promise.resolve({ ...prepared, object: undefined })
      seq++
      return Promise.resolve({
        state: 'done',
        data: JSON.stringify({ seq }),
        ...(seq % 4 === 0 && { image: `IMG_${seq}` })
      })
    }
    const run = new BrowserRun(request, vi.fn(), new ActionLedger(root(), 's'))
    run.setImageSupport(true)
    const history: Array<Record<string, unknown>> = [{ role: 'user', content: '填完长表单', timestamp: 1 }]
    let prevStable: unknown[] = []
    for (let i = 1; i <= 16; i++) {
      const callId = `call-${i}`
      const args = { target: 'visible' }
      await run.authorize('r', 'browser_observe', callId, args, policy, undefined, allow)
      const reply = await run.execute('browser_observe', callId, args, policy())
      history.push({ role: 'assistant', content: [{ type: 'toolCall', id: callId, name: 'browser_observe', arguments: args }], timestamp: i * 2 })
      history.push({ ...reply, role: 'toolResult', toolName: 'browser_observe', toolCallId: callId, timestamp: i * 2 + 1 })
      const projected = run.project(history as never[])
      // 除了末尾那条临时 custom 观察消息，前面所有历史消息必须逐字节保持不变。
      const tail = projected.at(-1) as { role: string; customType: string; content: Array<{ type: string; text?: string; data?: string }> }
      expect(tail).toMatchObject({ role: 'custom', customType: 'cogent-workspace-observation' })
      expect(tail.content[0].text).toContain(`"seq":${i}`)
      if (i % 4 === 0) expect(tail.content[1]).toMatchObject({ type: 'image', data: `IMG_${i}` })
      const stable = projected.slice(0, -1)
      if (prevStable.length > 0) {
        expect(stable.slice(0, prevStable.length)).toEqual(prevStable)
      }
      prevStable = stable
    }
    run.interrupt('stop')
  })

  it('人工核对将待确认记录标为已核对但不强杀本轮，同回合可继续观察与操作', async () => {
    const dir = root()
    const ledger = new ActionLedger(dir, 's')
    const first = new BrowserRun((_, op): Promise<BrowserReply> => Promise.resolve(op.type === 'prepare'
      ? prepared : { state: 'pending', data: '回执丢失' }), vi.fn(), ledger)
    await invoke(first)
    await first.execute('browser_act', 'call', click, policy())
    const pending = ledger.pending('record')
    expect(pending?.state).toBe('pending')

    const seen: BrowserOperation[] = []
    const second = new BrowserRun((_, op): Promise<BrowserReply> => {
      seen.push(op)
      return Promise.resolve(op.type === 'prepare'
        ? { state: 'prepared', permit: 'obs', summary: '读取', site: 'record', scope: 'obs' }
        : { state: 'done', data: '{}' })
    }, vi.fn(), new ActionLedger(dir, 's'))
    await second.authorize('r2', 'browser_observe', 'o1', { target: 'visible' }, policy, undefined, allow)
    await second.execute('browser_observe', 'o1', { target: 'visible' }, policy())
    expect(seen.find(op => op.type === 'execute')).toMatchObject({ pending: { action: pending!.action } })
    second.settle(pending!.action)
    expect(ledger.pending('record')).toBeUndefined()
    expect((await second.authorize('r2', 'browser_observe', 'o2', { target: 'visible' }, policy, undefined, allow)).block).toBe(false)
  })

  it('回合外 pendingOf 与 settleRecord 绑定站点哈希并停止同会话活跃运行', () => {
    const dir = root()
    const bridge = new BrowserBridge(() => {}, dir)
    const run = bridge.bind('b1', 's1')
    const ledger = new ActionLedger(dir, 's1')
    const action = ledger.begin('r1', 'site-a')!
    expect(bridge.pendingOf({ sessionId: 's1', object: 'site-a' }).pending?.action).toBe(action)
    expect(bridge.pendingOf({ sessionId: 's1', object: 'site-b' }).pending).toBeNull()
    expect(bridge.pendingOf({ sessionId: 'other', object: 'site-a' }).pending).toBeNull()
    // 站点不匹配或会话不匹配时拒绝核销
    expect(bridge.settleRecord({ sessionId: 's1', object: 'site-b', action }).settled).toBe(false)
    expect(bridge.settleRecord({ sessionId: 'other', object: 'site-a', action }).settled).toBe(false)
    expect(bridge.pendingOf({ sessionId: 's1', object: 'site-a' }).pending?.action).toBe(action)
    // 匹配时核销并幂等
    expect(bridge.settleRecord({ sessionId: 's1', object: 'site-a', action }).settled).toBe(true)
    expect(bridge.settleRecord({ sessionId: 's1', object: 'site-a', action }).settled).toBe(false)
    expect(bridge.pendingOf({ sessionId: 's1', object: 'site-a' }).pending).toBeNull()
    expect(ledger.finish(action, 'unexecuted')).toBeUndefined()
    // 核销后仍处于原会话时不再影响后续无未决记录
    run.interrupt('stop')
  })

  it('全部浏览器控制 RPC 对渲染层通用代理与 HTTP/WS 均不可访问', () => {
    for (const key of ['browser.control.result', 'browser.control.interrupt', 'browser.control.pending', 'browser.control.settle'] as const) {
      const spec = METHOD_ACCESS[key] as { rendererAllowed: boolean; httpScope?: string }
      expect(spec.rendererAllowed).toBe(false)
      expect(spec.httpScope).toBeUndefined()
    }
  })

  it('secretRef 仅在批准后消费并二次准备；首轮准备/摘要不含明文，拒绝不烧句柄', async () => {
    const ref = 'secret-ref:' + 'a'.repeat(32)
    const operations: BrowserOperation[] = []
    let n = 0
    const request = (_: string, op: BrowserOperation): Promise<BrowserReply> => {
      operations.push(op)
      if (op.type === 'prepare') {
        n++
        return Promise.resolve({ state: 'prepared', permit: 'p' + n, summary: '输入文字 · 脱敏', scope: 's' })
      }
      return Promise.resolve({ state: 'done', data: '{}' })
    }
    const consume = vi.fn((refs: readonly string[]) => refs.map(() => 'hunter2'))
    const run = new BrowserRun(request, vi.fn(), new ActionLedger(root(), 's'), [], consume)
    const args = { target: 'visible', action: 'fill', observation: 'seen', control: 1, secretRef: ref }
    const deny = vi.fn(() => Promise.resolve({ block: true, reason: '拒绝本次' }))
    expect((await run.authorize('r', 'browser_act', 'c1', args, policy, undefined, deny)).block).toBe(true)
    expect(consume).not.toHaveBeenCalled()
    expect(operations).toHaveLength(1)
    expect(JSON.stringify(operations[0])).not.toContain('hunter2')

    operations.length = 0
    const allow = vi.fn(() => Promise.resolve({ block: false }))
    expect((await run.authorize('r', 'browser_act', 'c2', args, policy, undefined, allow)).block).toBe(false)
    expect(consume).toHaveBeenCalledTimes(1)
    expect(operations).toHaveLength(2)
    const first = operations[0]
    const second = operations[1]
    if (first.type !== 'prepare' || second.type !== 'prepare' || first.command.kind !== 'act' || second.command.kind !== 'act' ||
        first.command.action !== 'fill' || second.command.action !== 'fill') throw new Error('expected fill prepare')
    expect(first.command).toMatchObject({ value: '', secret: true })
    expect(second.command).toMatchObject({ value: 'hunter2', secret: true })
    expect(JSON.stringify(first.command)).not.toContain('hunter2')
    const result = await run.execute('browser_act', 'c2', args, policy())
    expect(result.isError).toBe(false)
    const execute = operations[2]
    expect(execute).toEqual({ type: 'execute', permit: 'p3', actionId: undefined, pending: undefined })
  })

  it('secretRef 格式/组合不合法或消费失败时拒绝，不进入准备', async () => {
    const request = vi.fn(() => Promise.resolve(prepared))
    const run = new BrowserRun(request, vi.fn(), new ActionLedger(root(), 's'), [], () => { throw new Error('secretRef 不可用或已使用，请重新调用 request_secret') })
    expect((await run.authorize('r', 'browser_act', 'c1', { target: 'visible', action: 'fill', observation: 'seen', control: 1, secretRef: 'bad' }, policy, undefined, allow)).block).toBe(true)
    expect((await run.authorize('r', 'browser_act', 'c2', { target: 'visible', action: 'fill', observation: 'seen', control: 1, value: 'x', secretRef: 'secret-ref:' + 'b'.repeat(32) }, policy, undefined, allow)).block).toBe(true)
    expect(request).not.toHaveBeenCalled()
    const ref = 'secret-ref:' + 'c'.repeat(32)
    const blocked = await run.authorize('r', 'browser_act', 'c3', { target: 'visible', action: 'fill', observation: 'seen', control: 1, secretRef: ref }, policy, undefined, allow)
    expect(blocked).toMatchObject({ block: true })
    expect(blocked.reason).toContain('secretRef')
    expect(request).toHaveBeenCalledTimes(1)
  })

  it('secretRef 支持 4096 字符凭据、原子批量校验不误烧句柄，并在 abort/提前退出时覆盖 Main 许可', async () => {
    const dir = root()
    const longToken = 't'.repeat(600)
    const r1 = 'secret-ref:' + '1'.repeat(32)
    const r2 = 'secret-ref:' + '2'.repeat(32)
    const store = new Map<string, string>([[r1, longToken], [r2, 'pw-second']])
    const consume = (refs: readonly string[], validate?: (values: readonly string[]) => string | null): string[] => {
      const seen = new Set<string>()
      const values: string[] = []
      for (const ref of refs) {
        if (seen.has(ref)) throw new Error('同一批操作不能重复使用同一个 secretRef')
        seen.add(ref)
        const v = store.get(ref)
        if (v === undefined) throw new Error('secretRef 不可用或已使用')
        values.push(v)
      }
      const err = validate?.(values) ?? null
      if (err !== null) throw new Error(err)
      for (const ref of seen) store.delete(ref)
      return values
    }
    const calls: Array<{ op: BrowserOperation; aborted: boolean }> = []
    let n = 0
    const request = (_: string, op: BrowserOperation, signal: AbortSignal): Promise<BrowserReply> => {
      calls.push({ op, aborted: signal.aborted })
      if (op.type === 'prepare') {
        n++
        return Promise.resolve({ state: 'prepared', permit: 'p' + n, summary: '输入文字', scope: 's' })
      }
      return Promise.resolve({ state: 'done', data: '{}' })
    }
    const run = new BrowserRun(request, vi.fn(), new ActionLedger(dir, 's'), [], consume)
    // 1) 超 512 但 <= 4096 的长凭据允许直注；600 字符通过校验并消费。
    const longArgs = { target: 'visible', action: 'fill', observation: 'seen', control: 1, secretRef: r1 }
    expect((await run.authorize('r', 'browser_act', 'c1', longArgs, policy, undefined, allow)).block).toBe(false)
    expect(store.has(r1)).toBe(false)
    const execOk = await run.execute('browser_act', 'c1', longArgs, policy())
    expect(execOk.isError).toBe(false)
    const secondPrepare = calls[1].op
    expect(secondPrepare.type === 'prepare' && secondPrepare.command.kind === 'act' && secondPrepare.command.action === 'fill' && secondPrepare.command.value === longToken).toBe(true)

    // 2) 超 4096 或含控制字符时 validate 拦截且不得误烧 r2。
    store.set(r1, 'x'.repeat(4097))
    const batchArgs = {
      target: 'visible', action: 'batch', observation: 'seen',
      steps: [{ op: 'fill', control: 1, secretRef: r2 }, { op: 'fill', control: 2, secretRef: r1 }]
    }
    const tooLong = await run.authorize('r', 'browser_act', 'c2', batchArgs, policy, undefined, allow)
    expect(tooLong.block).toBe(true)
    expect(store.has(r2)).toBe(true)
    expect(store.has(r1)).toBe(true)

    // 3) 重复 ref 不得误烧 r2。
    const dupArgs = {
      target: 'visible', action: 'batch', observation: 'seen',
      steps: [{ op: 'fill', control: 1, secretRef: r2 }, { op: 'fill', control: 2, secretRef: r2 }]
    }
    expect((await run.authorize('r', 'browser_act', 'c3', dupArgs, policy, undefined, allow)).block).toBe(true)
    expect(store.has(r2)).toBe(true)

    // 4) execute 提前中止时用未中止信号向 Main 发送脱敏 prepare 清掉许可位。
    calls.length = 0
    const singleArgs = { target: 'visible', action: 'fill', observation: 'seen', control: 1, secretRef: r2 }
    expect((await run.authorize('r', 'browser_act', 'c4', singleArgs, policy, undefined, allow)).block).toBe(false)
    const aborted = new AbortController()
    aborted.abort()
    const cancelled = await run.execute('browser_act', 'c4', singleArgs, policy(), aborted.signal)
    expect(cancelled.isError).toBe(true)
    const last = calls.at(-1)!
    expect(last.aborted).toBe(false)
    expect(last.op.type === 'prepare' && last.op.command.kind === 'act' && last.op.command.action === 'fill' && last.op.command.value === '').toBe(true)
  })

  it('B2 browser_evaluate 校验、只读分类、64 KiB 回执、工具协商与许可清理', async () => {
    expect(isBrowserReadOnlyCommand({ kind: 'observe', target: 'visible' })).toBe(true)
    expect(isBrowserReadOnlyCommand({ kind: 'verify', target: 'visible', observation: 'o', control: 1, property: 'value', expected: '1' })).toBe(true)
    expect(isBrowserReadOnlyCommand({ kind: 'evaluate', target: 'visible', expression: '1+1' })).toBe(false)
    expect(isBrowserCommand({ kind: 'evaluate', target: 'visible', expression: 'document.title', awaitPromise: false, isolated: true, timeoutMs: 15000 })).toBe(true)
    expect(isBrowserCommand({ kind: 'evaluate', target: 'visible', expression: '' })).toBe(false)
    expect(isBrowserCommand({ kind: 'evaluate', target: 'visible', expression: 'x'.repeat(32 * 1024 + 1) })).toBe(false)
    expect(isBrowserCommand({ kind: 'evaluate', target: 'visible', expression: '1', timeoutMs: 30001 })).toBe(false)
    expect(isBrowserCommand({ kind: 'evaluate', target: 'visible', expression: '1', secretRef: 'secret-ref:' + 'a'.repeat(32) })).toBe(false)

    // 多字节 UTF-8 边界：默认 32 KiB 拦截，协商 evaluate 时放行至 64 KiB。
    const bigEval = { state: 'done' as const, data: JSON.stringify({ value: '中'.repeat(16000), world: 'main' }) }
    expect(Buffer.byteLength(bigEval.data, 'utf8')).toBeGreaterThan(32768)
    expect(Buffer.byteLength(bigEval.data, 'utf8')).toBeLessThanOrEqual(65536)
    expect(isBrowserReply(bigEval)).toBe(false)
    expect(isBrowserReply(bigEval, { maxDataBytes: 65536 })).toBe(true)

    const tooBigEval = { state: 'done' as const, data: JSON.stringify({ value: 'a'.repeat(66000), world: 'main' }) }
    expect(isBrowserReply(tooBigEval, { maxDataBytes: 65536 })).toBe(false)

    // 工具集按 negotiate 暴露 3 或 4 个工具。
    const noopRun = new BrowserRun(() => Promise.resolve(prepared), vi.fn(), new ActionLedger(root(), 's'))
    expect(noopRun.availableToolNames).toEqual(['browser_observe', 'browser_act', 'browser_verify'])
    const evalRun = new BrowserRun(() => Promise.resolve(prepared), vi.fn(), new ActionLedger(root(), 's'), ['evaluate'])
    expect(evalRun.availableToolNames).toEqual(['browser_observe', 'browser_act', 'browser_verify', 'browser_evaluate'])
    expect((await evalRun.authorize('r', 'browser_evaluate', 'e1', { target: 'visible', expression: '1' }, () => 'auto:plan', undefined, allow)).block).toBe(true)
    evalRun.interrupt('stop')
    expect(evalRun.availableToolNames).toEqual([])

    // Bridge 对 evaluate execute 放宽至 64 KiB，并在 stop/finish 后回收许可映射。
    const requests: BrowserRequest[] = []
    const bridge = new BrowserBridge((method, value) => {
      if (method === 'browser.control.request') requests.push(value as BrowserRequest)
    }, root())
    const run = bridge.bind('b-eval', 's', ['evaluate'])
    const evalArgs = { target: 'visible', expression: 'returnBig()', timeoutMs: 25000 }
    const pendingAuth = run.authorize('r', 'browser_evaluate', 'c-eval', evalArgs, policy, undefined, allow)
    const prepReq = requests.at(-1)!
    bridge.accept({ requestId: prepReq.requestId, value: { state: 'prepared', permit: 'p-eval-1', summary: '执行脚本', scope: 'sc-eval' } })
    expect((await pendingAuth).block).toBe(false)

    const pendingExec = run.execute('browser_evaluate', 'c-eval', evalArgs, policy())
    const execReq = requests.at(-1)!
    expect(execReq.deadline - Date.now()).toBeGreaterThan(25000)
    bridge.accept({ requestId: execReq.requestId, value: bigEval })
    const reply = await pendingExec
    expect(reply.isError).toBe(false)

    // 同一 permit 结束后不能再以 64 KiB 放行。
    const pendingClick = run.authorize('r', 'browser_act', 'c-click', click, policy, undefined, allow)
    bridge.accept({ requestId: requests.at(-1)!.requestId, value: { state: 'prepared', permit: 'p-eval-1', summary: '点击', scope: 'sc-click' } })
    expect((await pendingClick).block).toBe(false)
    const pendingClickExec = run.execute('browser_act', 'c-click', click, policy())
    bridge.accept({ requestId: requests.at(-1)!.requestId, value: bigEval })
    const blockedReply = await pendingClickExec
    expect(blockedReply.isError).toBe(true)
    expect(blockedReply.content[0].text).toContain('回执无效')
    run.interrupt('stop')
  })

  it('B3 视口预设/方向、devServerPort 与显式路径多文件上传校验', () => {
    expect(resolveViewportPreset('desktop')).toEqual({ width: 1280, height: 800 })
    expect(resolveViewportPreset('desktop', 'portrait')).toEqual({ width: 800, height: 1280 })
    expect(resolveViewportPreset('tablet', 'landscape')).toEqual({ width: 1024, height: 768 })
    expect(resolveViewportPreset('mobile')).toEqual({ width: 390, height: 844 })
    expect(resolveViewportPreset('mobile', 'landscape')).toEqual({ width: 844, height: 390 })

    expect(isBrowserCommand({ kind: 'act', target: 'visible', action: 'resize', preset: 'tablet', orientation: 'landscape' })).toBe(true)
    expect(isBrowserCommand({ kind: 'act', target: 'visible', action: 'resize', preset: 'mobile', width: 400, height: 800 })).toBe(false)
    expect(isBrowserCommand({ kind: 'act', target: 'visible', action: 'resize', mode: 'fill', preset: 'desktop' })).toBe(false)
    expect(isBrowserCommand({ kind: 'act', target: 'visible', action: 'resize', orientation: 'portrait', width: 400, height: 800 })).toBe(false)

    expect(resolveDevServerUrl(5173)).toBe('http://127.0.0.1:5173/')
    expect(resolveDevServerUrl(3000, '/app?tab=1')).toBe('http://127.0.0.1:3000/app?tab=1')
    expect(() => resolveDevServerUrl(0)).toThrow()
    expect(() => resolveDevServerUrl(3000, 'https://evil.example/')).toThrow()
    expect(() => resolveDevServerUrl(3000, '//evil.example/')).toThrow()
    expect(isBrowserCommand({ kind: 'act', target: 'new', action: 'open', devServerPort: 5173 })).toBe(true)
    expect(isBrowserCommand({ kind: 'act', target: 'visible', action: 'navigate', devServerPort: 5173, url: '/docs' })).toBe(true)
    expect(isBrowserCommand({ kind: 'act', target: 'visible', action: 'navigate', devServerPort: 5173, url: 'https://example.com' })).toBe(false)
    expect(isBrowserCommand({ kind: 'act', target: 'link:1', action: 'open', devServerPort: 5173 })).toBe(false)

    expect(isBrowserCommand({ kind: 'act', target: 'visible', action: 'upload', observation: 'o', control: 1, paths: ['D:\\data\\a.txt', 'D:\\data\\b.png'] })).toBe(true)
    expect(isBrowserCommand({ kind: 'act', target: 'visible', action: 'upload', observation: 'o', control: 1, paths: ['/tmp/a.txt'] })).toBe(true)
    expect(isBrowserCommand({ kind: 'act', target: 'visible', action: 'upload', observation: 'o', control: 1, paths: [] })).toBe(false)
    expect(isBrowserCommand({ kind: 'act', target: 'visible', action: 'upload', observation: 'o', control: 1, paths: ['relative/a.txt'] })).toBe(false)
    expect(isBrowserCommand({ kind: 'act', target: 'visible', action: 'upload', observation: 'o', control: 1, paths: Array.from({ length: 11 }, (_, i) => `/tmp/f${i}.txt`) })).toBe(false)
  })

  it('browser_evaluate 与 browser_observe 交替调用时不丢失脚本返回值、保留最近页面观察，且前缀严格 append-only', async () => {
    let seq = 0
    const request = (_: string, op: BrowserOperation): Promise<BrowserReply> => {
      if (op.type === 'prepare') return Promise.resolve({ state: 'prepared', permit: `p-${++seq}`, summary: '网页', scope: 's' })
      return Promise.resolve({
        state: 'done',
        data: seq === 1 ? JSON.stringify({ page: 'page:aaaaaaaaaaaa', observation: 'obs1', items: [{ control: 1 }] })
          : seq === 2 ? JSON.stringify({ page: 'page:aaaaaaaaaaaa', value: 'EVAL_CHUNK_ONE' })
            : seq === 3 ? JSON.stringify({ page: 'page:aaaaaaaaaaaa', value: 'EVAL_CHUNK_TWO' })
              : JSON.stringify({ page: 'page:aaaaaaaaaaaa', observation: 'obs2', items: [{ control: 1 }] }),
        ...(seq === 1 && { image: 'IMG_OBS1' })
      })
    }
    const run = new BrowserRun(request, vi.fn(), new ActionLedger(root(), 's'), ['evaluate'])
    run.setImageSupport(true)
    const history: Array<Record<string, unknown>> = [{ role: 'user', content: '搜索联系人', timestamp: 1 }]

    const step = async (name: 'browser_observe' | 'browser_evaluate', callId: string, args: Record<string, unknown>) => {
      await run.authorize('r', name, callId, args, policy, undefined, allow)
      const reply = await run.execute(name, callId, args, policy())
      history.push({ role: 'assistant', content: [{ type: 'toolCall', id: callId, name, arguments: args }], timestamp: seq * 2 })
      history.push({ ...reply, role: 'toolResult', toolName: name, toolCallId: callId, timestamp: seq * 2 + 1 })
      return { reply, projected: run.project(history as never[]) }
    }

    // Turn 1: observe -> 尾部含 obs1 和截图
    const t1 = await step('browser_observe', 'c1', { target: 'visible' })
    expect(JSON.stringify(t1.projected)).toContain('obs1')
    expect(JSON.stringify(t1.projected)).toContain('IMG_OBS1')

    // Turn 2: evaluate #1 -> 独立回执提示脚本返回值；eval #1 内联在 c2 后，且尾部仍保留 obs1（不重发历史截图）
    const t2 = await step('browser_evaluate', 'c2', { target: 'visible', expression: 'chunk1()' })
    expect(t2.reply.content[0].text).toContain('脚本已执行')
    const s2 = JSON.stringify(t2.projected)
    expect(s2).toContain('EVAL_CHUNK_ONE')
    expect(s2).toContain('obs1')
    expect(s2).not.toContain('IMG_OBS1')
    const stable2 = t2.projected.slice(0, -1)

    // Turn 3: evaluate #2 -> eval #1 与 eval #2 均保留，且 stable2 为 stable3 严格前缀
    const t3 = await step('browser_evaluate', 'c3', { target: 'visible', expression: 'chunk2()' })
    const s3 = JSON.stringify(t3.projected)
    expect(s3).toContain('EVAL_CHUNK_ONE')
    expect(s3).toContain('EVAL_CHUNK_TWO')
    expect(s3).toContain('obs1')
    const stable3 = t3.projected.slice(0, -1)
    expect(stable3.slice(0, stable2.length)).toEqual(stable2)

    // Turn 4: observe #2 -> 尾部替换为 obs2，eval #1/#2 仍在原位不丢失，stable3 为 stable4 严格前缀
    const t4 = await step('browser_observe', 'c4', { target: 'visible' })
    const s4 = JSON.stringify(t4.projected)
    expect(s4).toContain('EVAL_CHUNK_ONE')
    expect(s4).toContain('EVAL_CHUNK_TWO')
    const tail4 = JSON.stringify(t4.projected.at(-1))
    expect(tail4).toContain('obs2')
    expect(tail4).not.toContain('obs1')
    const stable4 = t4.projected.slice(0, -1)
    expect(stable4.slice(0, stable3.length)).toEqual(stable3)

    // 诊断脱敏与 stop 后均不泄露脚本输出
    expect(JSON.stringify(omitWorkspaceObservation(t4.projected, run))).not.toContain('EVAL_CHUNK')
    run.interrupt('stop')
    expect(JSON.stringify(run.project(history as never[]))).not.toContain('EVAL_CHUNK')
  })

})
