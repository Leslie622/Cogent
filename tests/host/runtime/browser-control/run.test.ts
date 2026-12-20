/** 网页能力不从参数或旧调用号取得。写记录和真实执行之间注入中断。 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { isBrowserCommand, METHOD_ACCESS, type BrowserOperation, type BrowserReply } from '../../../../src/protocol'
import { BrowserRun } from '../../../../src/host/runtime/browser-control/run'
import { ActionLedger } from '../../../../src/host/runtime/browser-control/ledger'
import { BrowserBridge } from '../../../../src/host/runtime/browser-control/bridge'
import { omitWorkspaceObservation } from '../../../../src/host/runtime/workspace-context/status'
import { compareStyle, safeLabel } from '../../../../src/electron/main/browser/control/observe'
import { sameSite } from '../../../../src/electron/main/browser/control/navigation'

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
  it('拒绝额外字段、混合批、越界和同一字段重复写入', () => {
    const step = { control: 1, op: 'fill', value: '00128' }
    const batch = { kind: 'act', target: 'ref:1', observation: 'seen', action: 'batch' }
    expect(isBrowserCommand({ ...batch, steps: [step] })).toBe(true)
    for (const steps of [[], [step, step], [{ ...step, control: 81 }], [{ ...step, op: 'click' }],
      Array.from({ length: 9 }, (_, i) => ({ ...step, control: i + 1 }))]) expect(isBrowserCommand({ ...batch, steps })).toBe(false)
    expect(isBrowserCommand({ kind: 'act', ...click, sessionId: 'other' })).toBe(false)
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

  it('人工核对将待确认记录标为已核对并结束本轮，新回合可重新检查', async () => {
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
    expect((await second.authorize('r2', 'browser_observe', 'o2', { target: 'visible' }, policy, undefined, allow)).block).toBe(true)

    const third = new BrowserRun(() => Promise.resolve(prepared), vi.fn(), new ActionLedger(dir, 's'))
    expect((await invoke(third)).block).toBe(false)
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

  it('样式比较、脱敏标签与同站判断拦截常见泄露与越站形式', () => {
    expect(compareStyle('rgb(37, 99, 235)', '#2563EB')).toBe(true)
    expect(compareStyle('rgb(26, 175, 71)', '#2563eb')).toBe(false)
    expect(safeLabel('password: secret123')).not.toContain('secret123')
    expect(safeLabel('Bearer abcdef12345')).not.toContain('abcdef12345')
    expect(safeLabel('https://example.test/a?token=xyz')).not.toContain('xyz')
    expect(safeLabel('C:\\Users\\alice\\key.pem')).not.toContain('alice')
    expect(sameSite('http://127.0.0.1:8080/a', 'http://127.0.0.1:8080/b')).toBe(true)
    expect(sameSite('http://127.0.0.1:8080/a', 'http://localhost:8080/a')).toBe(false)
    expect(sameSite('http://127.0.0.1:8080/a', 'http://user@127.0.0.1:8080/a')).toBe(false)
  })
})
