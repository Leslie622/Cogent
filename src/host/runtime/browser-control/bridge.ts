/** 本进程唯一的桌面请求表。取消直接发给 Main，不排在待取消的命令后。 */
import { randomUUID } from 'node:crypto'
import { browserBlocked, isBrowserReply, isWorkspaceId, type BrowserControlEvents, type BrowserFeature, type BrowserOperation, type BrowserReply } from '../../../protocol'
import { ActionLedger } from './ledger'
import { BrowserRun } from './run'

type Notify = <K extends keyof BrowserControlEvents>(method: K, value: BrowserControlEvents[K]) => void
type SecretConsumer = (refs: readonly string[], sessionId: string, validate?: (values: readonly string[]) => string | null) => string[]
export class BrowserBridge {
  private readonly runs = new Map<string, { sessionId: string; run: BrowserRun }>()
  private readonly pending = new Map<string, { resolve: (value: BrowserReply) => void; maxDataBytes?: number }>()
  private readonly evaluatePermits = new Map<string, string>()
  private secretConsumer?: SecretConsumer
  constructor(private readonly notify: Notify, private readonly root: string) {}

  /** 由 Host 装配层注入会话域凭据消费口（浏览器域不反向依赖会话管理器）。 */
  setSecretConsumer(consume: SecretConsumer): void {
    this.secretConsumer = consume
  }

  bind(bindingId: string, sessionId: string, features?: readonly BrowserFeature[]) {
    if (this.runs.has(bindingId)) throw new Error('网页操作已绑定')
    const run = new BrowserRun((runId, operation, signal, timeout) =>
      this.request(bindingId, sessionId, runId, operation, signal, timeout),
    () => this.runs.delete(bindingId), new ActionLedger(this.root, sessionId), features, (refs, validate) => {
      const consume = this.secretConsumer
      if (consume === undefined) throw new Error('安全凭据不可用，请重新调用 request_secret 或改用 value')
      return consume(refs, sessionId, validate)
    })
    this.runs.set(bindingId, { sessionId, run })
    return run
  }

  private clearBindingEvaluatePermits(bindingId: string): void {
    for (const [permit, owner] of this.evaluatePermits) {
      if (owner === bindingId) this.evaluatePermits.delete(permit)
    }
  }

  private request(bindingId: string, sessionId: string, runId: string, operation: BrowserOperation, signal: AbortSignal, timeout: number) {
    const requestId = randomUUID()
    if (signal.aborted) return Promise.resolve(browserBlocked('网页操作已取消'))
    return new Promise<BrowserReply>(resolve => {
      const finish = (reply: BrowserReply) => {
        if (!this.pending.delete(requestId)) return
        if (operation.type === 'execute') this.evaluatePermits.delete(operation.permit)
        clearTimeout(timer)
        signal.removeEventListener('abort', stop)
        resolve(reply)
      }
      const stop = () => {
        finish(browserBlocked(signal.aborted ? '网页操作已取消' : '网页响应超时，请先核对当前状态'))
        this.notify('browser.control.cancel', { bindingId, requestId })
      }
      const timer = setTimeout(stop, timeout)
      const isEvaluate = operation.type === 'execute' && this.evaluatePermits.has(operation.permit)
      this.pending.set(requestId, {
        resolve: (reply) => {
          if (operation.type === 'prepare') {
            this.clearBindingEvaluatePermits(bindingId)
            if (operation.command.kind === 'evaluate' && reply.state === 'prepared') {
              this.evaluatePermits.set(reply.permit, bindingId)
            }
          }
          finish(reply)
        },
        ...(isEvaluate && { maxDataBytes: 64 * 1024 })
      })
      signal.addEventListener('abort', stop, { once: true })
      try {
        this.notify('browser.control.request', { bindingId, sessionId, runId, requestId, operation, deadline: Date.now() + timeout })
      } catch { finish(browserBlocked('桌面连接不可用')) }
    })
  }

  accept(raw: unknown) {
    if (raw !== null && typeof raw === 'object' && 'requestId' in raw && isWorkspaceId(raw.requestId)) {
      const entry = this.pending.get(raw.requestId)
      if (entry) {
        entry.resolve('value' in raw && isBrowserReply(raw.value, entry.maxDataBytes ? { maxDataBytes: entry.maxDataBytes } : undefined)
          ? raw.value : browserBlocked('网页回执无效'))
      }
    }
    return { ok: true }
  }

  interrupt(raw: unknown) {
    if (raw !== null && typeof raw === 'object' && 'bindingId' in raw && isWorkspaceId(raw.bindingId) && 'action' in raw) {
      const action = raw.action
      const entry = this.runs.get(raw.bindingId)
      if (action === 'settle' && 'record' in raw && isWorkspaceId(raw.record)) entry?.run.settle(raw.record)
      if (action === 'cancel' || action === 'stop' || action === 'take' || action === 'resume' || action === 'restrict') {
        if (action === 'stop' || action === 'restrict') this.clearBindingEvaluatePermits(raw.bindingId)
        entry?.run.interrupt(action)
      }
    }
    return { ok: true }
  }

  pendingOf(raw: unknown) {
    if (raw === null || typeof raw !== 'object' || !('sessionId' in raw) || !('object' in raw) ||
        !isWorkspaceId(raw.sessionId) || !isWorkspaceId(raw.object)) return { pending: null }
    const record = new ActionLedger(this.root, raw.sessionId).pending(raw.object)
    return { pending: record ? { action: record.action, timestamp: record.timestamp } : null }
  }

  settleRecord(raw: unknown) {
    if (raw === null || typeof raw !== 'object' || !('sessionId' in raw) || !('object' in raw) || !('action' in raw) ||
        !isWorkspaceId(raw.sessionId) || !isWorkspaceId(raw.object) || !isWorkspaceId(raw.action)) return { settled: false }
    const settled = new ActionLedger(this.root, raw.sessionId).settle(raw.object, raw.action)
    if (settled) {
      for (const entry of [...this.runs.values()]) {
        if (entry.sessionId === raw.sessionId) entry.run.settle(raw.action)
      }
    }
    return { settled }
  }
}
