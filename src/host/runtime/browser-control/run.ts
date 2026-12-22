/** 每次输入独占许可与临时证据。取消立即中断在途操作，不进入等待人工交还状态。 */
import { randomUUID } from 'node:crypto'
import type { ActionLedger } from './ledger'
import type { AgentMessage } from '@earendil-works/pi-agent-core'
import {
  explainBrowserCommandError, isBrowserTool,
  type BrowserCommand, type BrowserFeature, type BrowserInterruption, type BrowserOperation, type BrowserReply, type BrowserTool
} from '../../../protocol'

type Verdict = { block: boolean; reason?: string }
type Request = (runId: string, op: BrowserOperation, signal: AbortSignal, timeout: number) => Promise<BrowserReply>
type Ticket = { site?: string; object?: string; name: BrowserTool; callId: string; args: string; permit: string; policy: string; runId: string; timeout: number }
const blocked = (reason: string) => ({ block: true, reason })
const result = (text: string, observationId?: string, isError = observationId === undefined) => ({
  content: [{ type: 'text' as const, text }], details: observationId ? { observationId } : null, isError
})
export const unavailable = '本轮无法控制网页，请从桌面聊天明确选择原网页。'

function commandTimeout(command: BrowserCommand): number {
  if (command.kind !== 'act') return 8000
  if (command.action === 'upload') return 120000
  if (command.action === 'wait') return Math.min(35000, (command.timeoutMs ?? 5000) + 5000)
  if (command.action === 'batch') return 35000
  if (['reload', 'open', 'navigate', 'follow', 'back', 'forward', 'drag'].includes(command.action)) return 30000
  return 10000
}

export class BrowserRun {
  private controller = new AbortController()
  private ticket?: Ticket
  private closed = false
  private reads = new Set<string>()
  private readonly evidence = new Map<string, { name: BrowserTool; data: string; image?: string }>()
  constructor(private readonly request: Request, private readonly release: () => void, private readonly ledger: ActionLedger, private readonly features: readonly BrowserFeature[] = []) {}

  get available() { return !this.closed }

  /** 人工核对只解除指定记录的未决状态，不强杀本轮会话。 */
  settle(action: string) {
    if (this.closed) return
    this.ledger.finish(action, 'reviewed')
    this.reads.clear()
  }

  interrupt(action: BrowserInterruption['action']) {
    if (this.closed) return
    this.ticket = undefined
    this.reads.clear()
    if (action === 'stop' || action === 'restrict') this.evidence.clear()
    this.controller.abort()
    if (action === 'stop') {
      this.closed = true
      this.release()
    } else {
      // cancel / restrict / 兼容旧端 take / resume：仅中止当前在途请求并重建控制器，不进入暂停锁死状态。
      this.controller = new AbortController()
    }
  }

  async authorize(runId: string, name: BrowserTool, callId: string, args: Record<string, unknown>,
    policy: () => string, abort: AbortSignal | undefined, decide: (summary: string, signal: AbortSignal) => Promise<Verdict>): Promise<Verdict> {
    this.ticket = undefined
    if (this.closed) return blocked(unavailable)
    const command = { ...args, kind: name.slice(8) }
    if ('kind' in args) return blocked('参数中不要包含保留字段 kind')
    const invalid = explainBrowserCommandError(command)
    if (invalid !== null) return blocked(invalid)
    const typed = command as BrowserCommand
    if (typed.kind === 'act' && typed.action === 'display' && !this.features.includes('page-results')) delete typed.returnObservation
    const read = typed.kind !== 'act'
    const version = policy()
    if (!read && version.endsWith(':plan')) return blocked('计划模式仅允许只读观察')
    const signal = abort ? AbortSignal.any([abort, this.controller.signal]) : this.controller.signal
    const prepared = await this.request(runId, { type: 'prepare', command: typed }, signal, 5000)
    if (prepared.state !== 'prepared') return blocked(prepared.state === 'blocked' ? prepared.reason : unavailable)
    // 仅在桌面显式返回业务对象身份（如 P5/显式提交）时走 ActionLedger 防重提。
    if (prepared.object) {
      try {
        if (this.ledger.pending(prepared.object)) return blocked('该业务对象仍有未核实的提交，请先核对后再继续')
      } catch { return blocked('无法读取网页操作记录，请先检查本机资料') }
    }
    const scope = version + ':' + prepared.scope
    if (!read || !this.reads.has(scope)) {
      const verdict = await decide(prepared.summary, signal)
      if (verdict.block) return verdict
    }
    if (signal.aborted || policy() !== version) return blocked('权限或页面已变化，请重新确认')
    if (read) this.reads.add(scope)
    this.ticket = {
      site: prepared.site, object: prepared.object, name, callId, args: JSON.stringify(args),
      permit: prepared.permit, policy: version, runId, timeout: commandTimeout(typed)
    }
    return { block: false }
  }

  async execute(name: BrowserTool, callId: string, args: unknown, policy: string, abort?: AbortSignal) {
    const ticket = this.ticket
    this.ticket = undefined
    if (!ticket || ticket.name !== name || ticket.callId !== callId || ticket.policy !== policy || ticket.args !== JSON.stringify(args))
      return result('网页操作许可失效，请重新核对目标')
    const signal = abort ? AbortSignal.any([abort, this.controller.signal]) : this.controller.signal
    if (abort?.aborted || this.controller.signal.aborted) return result('网页操作已取消')
    let action: string | undefined
    if (ticket.object) {
      try { action = this.ledger.begin(ticket.runId, ticket.object) }
      catch { return result('网页操作记录写入失败，未派发') }
      if (!action) return result('上次提交结果待确认，禁止重发')
    }
    let pending
    if (ticket.site && name === 'browser_observe') {
      try {
        const record = this.ledger.pending(ticket.site)
        if (record) pending = { action: record.action, timestamp: record.timestamp }
      } catch { return result('无法核对网页操作记录') }
    }
    const reply = await this.request(ticket.runId, { type: 'execute', permit: ticket.permit, actionId: action, pending }, signal, ticket.timeout)
    if (action && (reply.state === 'done' || reply.state === 'blocked' && reply.unsent === true)) {
      try { this.ledger.finish(action, reply.state === 'done' ? 'confirmed' : 'unexecuted') }
      catch { return result('执行后未能保存核对结果，禁止重发') }
    }
    if (signal.aborted || reply.state === 'prepared') return result('网页操作已中断，请先核对实际结果')
    if (reply.state === 'blocked') return result(reply.reason)
    const observationId = randomUUID()
    if (this.evidence.size >= 12) this.evidence.delete(this.evidence.keys().next().value!)
    if (reply.image) for (const item of this.evidence.values()) delete item.image
    this.evidence.set(observationId, { name, data: reply.data, image: reply.image })
    return result(reply.state === 'done' ? '网页操作完成，详情仅本轮可见' :
      reply.state === 'conflict' ? '网页核对不一致' : '网页操作结果待确认，请先核对页面', observationId, reply.state !== 'done')
  }

  private images = false
  setImageSupport(supported: boolean) { this.images = supported }

  project(messages: AgentMessage[]): AgentMessage[] {
    const images = this.images
    if (!this.evidence.size) return messages
    return messages.map(message => {
      if (message.role !== 'toolResult' || !isBrowserTool(message.toolName)) return message
      const details: unknown = message.details
      if (!details || typeof details !== 'object' || !('observationId' in details) || typeof details.observationId !== 'string') return message
      const item = this.evidence.get(details.observationId)
      if (!item || item.name !== message.toolName) return message
      const text = '<cogent-workspace-observation>' + item.data.replaceAll('<', '\\u003c') + '</cogent-workspace-observation>' +
        (item.image && !images ? '当前模型不支持图片，已省略截图。' : '')
      return { ...message, content: [{ type: 'text' as const, text },
        ...(item.image && images ? [{ type: 'image' as const, data: item.image, mimeType: 'image/png' }] : [])] }
    })
  }

  redact(value: string) {
    for (const item of this.evidence.values()) if (item.image && value.includes(item.image)) return '[网页截图]'
    return value
  }
}
