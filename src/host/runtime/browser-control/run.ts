/** 每次输入独占许可与临时证据。审批、执行和请求投影都核对当前运行。 */
import { randomUUID } from 'node:crypto'
import type { ActionLedger } from './ledger'
import type { AgentMessage } from '@earendil-works/pi-agent-core'
import { isBrowserTool, isBrowserCommand, type BrowserInterruption, type BrowserOperation, type BrowserReply, type BrowserTool } from '../../../protocol'

type Verdict = { block: boolean; reason?: string }
type Request = (runId: string, op: BrowserOperation, signal: AbortSignal, timeout: number) => Promise<BrowserReply>
type Ticket = { site?: string; object?: string; name: BrowserTool; callId: string; args: string; permit: string; policy: string; runId: string; timeout: number }
const blocked = (reason: string) => ({ block: true, reason })
const result = (text: string, observationId?: string) => ({
  content: [{ type: 'text' as const, text }], details: observationId ? { observationId } : null
})
export const unavailable = '本轮无法控制网页，请从桌面聊天明确选择原网页。'
export class BrowserRun {
  private controller = new AbortController()
  private ticket?: Ticket
  private paused = false
  private review?: string
  private reviewed = false
  private closed = false
  private reads = new Set<string>()
  private readonly evidence = new Map<string, { name: BrowserTool; data: string; image?: string }>()
  constructor(private readonly request: Request, private readonly release: () => void, private readonly ledger: ActionLedger) {}

  get available() { return !this.closed }

  settle(action: string) {
    if (this.closed || action !== this.review) return
    this.ledger.finish(action, 'reviewed')
    this.reviewed = true
    this.interrupt('stop')
  }

  interrupt(action: BrowserInterruption['action']) {
    if (this.closed) return
    this.ticket = undefined
    this.reads.clear()
    this.evidence.clear()
    this.controller.abort()
    if (action === 'stop') {
      this.closed = true
      this.release()
    } else {
      if (action !== 'restrict') this.paused = action === 'take'
      this.controller = new AbortController()
    }
  }

  async authorize(runId: string, name: BrowserTool, callId: string, args: Record<string, unknown>,
    policy: () => string, abort: AbortSignal | undefined, decide: (summary: string, signal: AbortSignal) => Promise<Verdict>): Promise<Verdict> {
    this.ticket = undefined
    if (this.reviewed) return blocked('用户已核对上次结果，本轮不再执行，请等用户重新发起')
    if (this.closed || this.paused) return blocked(this.paused ? '用户已接管网页，等待明确交还' : unavailable)
    const command = { ...args, kind: name.slice(8) }
    if ('kind' in args || !isBrowserCommand(command)) return blocked('网页操作参数无效，请使用当前观察中的编号')
    const version = policy()
    if (command.kind === 'act' && version.endsWith(':plan')) return blocked('计划模式仅允许静态观察')
    const signal = abort ? AbortSignal.any([abort, this.controller.signal]) : this.controller.signal
    const prepared = await this.request(runId, { type: 'prepare', command }, signal, 5000)
    if (prepared.state !== 'prepared') return blocked(prepared.state === 'blocked' ? prepared.reason : unavailable)
    if (command.kind === 'act' && (command.action === 'batch' || command.action === 'click' || command.action === 'upload' || command.action === 'download') && !prepared.object)
      return blocked('缺少网页记录身份，无法执行')
    if (prepared.object) {
      try {
        if (this.ledger.pending(prepared.object)) return blocked('该站点仍有未核实的操作，请用 browser_observe 查看后由用户核对，禁止重发')
      } catch { return blocked('无法读取网页操作记录，请先检查本机资料') }
    }
    const read = command.kind !== 'act'
    const scope = version + ':' + prepared.scope
    if (!read || !this.reads.has(scope)) {
      const verdict = await decide(prepared.summary, signal)
      if (verdict.block) return verdict
    }
    if (signal.aborted || policy() !== version) return blocked('权限或控制权已变化，请重新观察')
    if (read) this.reads.add(scope)
    this.ticket = { site: prepared.site, object: prepared.object, name, callId, args: JSON.stringify(args), permit: prepared.permit, policy: version, runId,
      timeout: read ? 5000 : command.action === 'upload' ? 120000 : ['reload', 'batch', 'open', 'follow', 'back', 'forward'].includes(command.action) ? 30000 : 10000 }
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
      if (!action) return result('上次操作结果待确认，禁止重发')
    }
    let pending
    if (ticket.site && name === 'browser_observe') {
      try {
        const record = this.ledger.pending(ticket.site)
        if (record) pending = { action: record.action, timestamp: record.timestamp }
      } catch { return result('无法核对网页操作记录') }
    }
    this.review = pending?.action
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
      reply.state === 'conflict' ? '网页核对不一致' : '网页操作结果待确认，请勿重试', observationId)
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
        (item.image && !images ? '当前模型不支持图片，已省略局部图。' : '')
      return { ...message, content: [{ type: 'text' as const, text },
        ...(item.image && images ? [{ type: 'image' as const, data: item.image, mimeType: 'image/png' }] : [])] }
    })
  }

  redact(value: string) {
    for (const item of this.evidence.values()) if (item.image && value.includes(item.image)) return '[网页局部图]'
    return value
  }
}
